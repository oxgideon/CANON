import { setImmediate as pause } from "node:timers/promises";
import { type ChainContext, CanonError, nextLevel, optionalRead, proofFrom, receiptLeaf, rpc, unixSeconds } from "@canon/core";
import type { FastifyBaseLogger } from "fastify";
import { BaseError, ContractFunctionRevertedError, type Hex, createWalletClient, http, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Config } from "./config.js";
import { registryAbi } from "./contracts.js";
import type { CheckpointRow, LeafRow, Receipt, Store } from "./db/store.js";

const MAX_LEAVES = 5000;

/** What CANON signed last: the correction if there is one, and else the envelope. Whoever has that gets the same leaf. */
const signedPayment = (payment: LeafRow["payment"]) =>
  payment?.status === "signed" || payment?.status === "reversed" ? ((payment.correction ? null : payment.signedTransactionHash) ?? payment.transactionHash) : null;
const leafFields = ({ call, payment }: LeafRow) => ({
  payloadHash: call.payloadHash as Hex,
  nonce: call.nonce as Hex,
  signer: call.signer as Hex,
  issuedAt: unixSeconds(new Date(call.issuedAt).toISOString()),
  paymentTransaction: (signedPayment(payment) as Hex | null) ?? zeroHash,
});
export const leafOf = (row: LeafRow): Hex => receiptLeaf(leafFields(row));

/** Hashes this many at a time and then lets other work run. A full checkpoint takes about a quarter of a second in all. */
const CHUNK = 200;

/** Every level of a checkpoint's tree, from the leaves to the root. */
async function buildTree(rows: LeafRow[]): Promise<Hex[][]> {
  const inParts = async <T>(items: T[], work: (part: T[]) => Hex[]): Promise<Hex[]> => {
    const done: Hex[] = [];
    for (let i = 0; i < items.length; i += CHUNK) {
      done.push(...work(items.slice(i, i + CHUNK)));
      await pause();
    }
    return done;
  };
  const levels = [await inParts(rows, (part) => part.map(leafOf))];
  for (let level = levels[0] as Hex[]; level.length > 1; levels.push(level)) level = await inParts(level, nextLevel);
  return levels;
}

/** Trees kept in memory. A full one takes about 1 MB. */
const KEPT_TREES = 50;

export interface OnchainCheckpoint {
  id: string;
  root: string;
  leafCount: number;
  periodStart: string;
  periodEnd: string;
  committedAt: string;
}

const iso = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();

export class Checkpoints {
  #running: Promise<CheckpointRow | null> | null = null;
  /** Trees of committed checkpoints, which never change. The one used longest ago comes first. */
  readonly #trees = new Map<string, Promise<Hex[][]>>();
  #building: Promise<unknown> = Promise.resolve();
  #latest: { value: OnchainCheckpoint | null; until: number } | null = null;

  constructor(
    readonly config: Config,
    readonly chain: ChainContext,
    readonly store: Store,
    readonly log: FastifyBaseLogger,
  ) {}

  /** Commits a Merkle root of all receipts not yet anchored. Returns null if there are none. */
  commit(): Promise<CheckpointRow | null> {
    this.#running ??= this.#commit().finally(() => (this.#running = null));
    return this.#running;
  }

  async #commit(): Promise<CheckpointRow | null> {
    const { env } = this.config;
    const address = env.REGISTRY_ADDRESS;
    // The registry accepts checkpoints from an oracle signer or the owner.
    const key = env.CHECKPOINT_PRIVATE_KEY ?? env.ORACLE_PRIVATE_KEY;
    if (!address || !key) throw new CanonError("SOURCE_NOT_CONFIGURED", "Checkpoints need REGISTRY_ADDRESS and ORACLE_PRIVATE_KEY");
    await this.chain.assertChain();
    const { client } = this.chain;
    // Finish an interrupted checkpoint before starting another. The wait lets the chain clock catch up with ours.
    const checkpoint =
      (await this.store.pendingCheckpoint()) ??
      (await this.store.createCheckpoint(Date.now() - 5000, MAX_LEAVES, async (rows) => (await buildTree(rows)).at(-1)?.[0] as Hex));
    if (!checkpoint) return null;
    const root = checkpoint.root as Hex;

    // An earlier attempt may have reached the chain after we stopped waiting for it.
    let onchainId = await rpc(client.readContract({ address, abi: registryAbi, functionName: "checkpointIdOfRoot", args: [root] }));
    let transactionHash = checkpoint.transactionHash;
    if (onchainId === 0n) {
      const account = privateKeyToAccount(key);
      const args = [root, BigInt(checkpoint.leafCount), BigInt(checkpoint.periodStart), BigInt(checkpoint.periodEnd)] as const;
      const { request } = await rpc(
        client.simulateContract({ account, address, abi: registryAbi, functionName: "commitCheckpoint", args }).catch((error: unknown) => {
          const revert = error instanceof BaseError ? error.walk((e) => e instanceof ContractFunctionRevertedError) : null;
          if (!(revert instanceof ContractFunctionRevertedError)) throw error;
          throw new CanonError("UPSTREAM_INVALID", `The registry refused the checkpoint: ${revert.data?.errorName ?? "unknown reason"}`);
        }),
      );
      const wallet = createWalletClient({ account, chain: client.chain, transport: http(this.config.chain.rpcUrl) });
      transactionHash = await rpc(wallet.writeContract(request));
      await this.store.markCheckpoint(checkpoint.id, { transactionHash });
      const receipt = await rpc(client.waitForTransactionReceipt({ hash: transactionHash as Hex, timeout: 60_000 }));
      if (receipt.status !== "success") throw new CanonError("UPSTREAM_INVALID", "The checkpoint transaction reverted");
      onchainId = await rpc(client.readContract({ address, abi: registryAbi, functionName: "checkpointIdOfRoot", args: [root] }));
      if (onchainId === 0n) throw new CanonError("UPSTREAM_INVALID", "The registry did not record the checkpoint");
    } else if (!transactionHash) {
      const blockNumber = await rpc(client.getBlockNumber());
      const events = await client
        .getContractEvents({ address, abi: registryAbi, eventName: "CheckpointCommitted", args: { root }, fromBlock: blockNumber > 9_000n ? blockNumber - 9_000n : 0n })
        .catch(() => []);
      transactionHash = events[0]?.transactionHash ?? null;
    }
    const change = { status: "committed" as const, onchainId: onchainId.toString(), transactionHash };
    await this.store.markCheckpoint(checkpoint.id, change);
    this.#latest = null;
    this.log.info({ onchainId: change.onchainId, leafCount: checkpoint.leafCount, transactionHash }, "checkpoint committed");
    return { ...checkpoint, ...change };
  }

  /** The registry's newest checkpoint, read from the chain. Null if there is no registry or no checkpoint. */
  async latest(): Promise<OnchainCheckpoint | null> {
    const address = this.config.env.REGISTRY_ADDRESS;
    if (!address) return null;
    if (this.#latest && this.#latest.until > Date.now()) return this.#latest.value;
    await this.chain.assertChain();
    const read = this.chain.client.readContract;
    const id = await rpc(read({ address, abi: registryAbi, functionName: "checkpointCount" }));
    let value: OnchainCheckpoint | null = null;
    if (id > 0n) {
      const c = await rpc(read({ address, abi: registryAbi, functionName: "getCheckpoint", args: [id] }));
      value = { id: id.toString(), root: c.root, leafCount: Number(c.leafCount), periodStart: iso(c.periodStart), periodEnd: iso(c.periodEnd), committedAt: iso(c.committedAt) };
    }
    this.#latest = { value, until: Date.now() + 15_000 };
    return value;
  }

  #tree(id: string): Promise<Hex[][]> {
    // One at a time, so that asking for many old receipts at once does not add up to a freeze.
    const tree = this.#trees.get(id) ?? (this.#building = this.#building.then(async () => buildTree(await this.store.checkpointCalls(id)))) as Promise<Hex[][]>;
    this.#building = this.#building.catch(() => {});
    this.#trees.delete(id);
    this.#trees.set(id, tree);
    tree.catch(() => this.#trees.delete(id));
    const [oldest] = this.#trees.keys();
    if (this.#trees.size > KEPT_TREES && oldest) this.#trees.delete(oldest);
    return tree;
  }

  /** Builds a receipt's inclusion proof and has the registry contract check it. */
  async prove(receipt: Receipt) {
    const { checkpoint, payment } = receipt;
    if (!checkpoint && payment?.status === "reversed") return { status: "excluded" as const, reason: "The payment that the envelope names was undone by a chain reorganization" };
    if (!checkpoint && payment?.signedTransactionHash && !payment.correction) return { status: "excluded" as const, reason: "A chain reorganization moved the payment to another transaction than the envelope names, and no correction was signed yet" };
    if (!checkpoint || checkpoint.status !== "committed" || !checkpoint.onchainId) return { status: "not_checkpointed" as const };
    const [leaf, proof] = [leafOf(receipt), proofFrom(await this.#tree(checkpoint.id), receipt.call.leafIndex ?? -1)];
    const base = { checkpointId: checkpoint.onchainId, registry: this.config.env.REGISTRY_ADDRESS ?? null, root: checkpoint.root, leaf, proof, transactionHash: checkpoint.transactionHash };
    if (!base.registry) return { status: "unavailable" as const, ...base };
    try {
      await this.chain.assertChain();
      const included = await optionalRead(
        this.chain.client.readContract({ address: base.registry, abi: registryAbi, functionName: "verifyReceipt", args: [BigInt(checkpoint.onchainId), leafFields(receipt), proof] }),
      );
      return { status: included ? ("proven" as const) : ("mismatch" as const), ...base };
    } catch (error) {
      this.log.warn({ err: error }, "could not check inclusion onchain");
      return { status: "unavailable" as const, ...base };
    }
  }
}
