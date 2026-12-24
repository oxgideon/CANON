import { type ChainContext, CanonError, rpc } from "@canon/core";
import type { FastifyBaseLogger } from "fastify";
import { type Address, type Hex, type PrivateKeyAccount, type TransactionReceipt, type TransactionSerializableEIP1559, keccak256, parseEventLogs, parseTransaction } from "viem";
import { usdgAbi } from "./contracts.js";
import type { GasRow, Store } from "./db/store.js";

/** How often open transactions are looked at, sent again, and replaced by the same call at a higher fee. */
const [POLL_MS, RESEND_MS, REPLACE_MS] = [250, 5_000, 15_000];
/** A used nonce whose transaction cannot be found is given this long, because RPC nodes can lag behind each other. */
const LOST_MS = 30_000;
/** Each replacement pays at least a quarter more, so the last pays about 7.5 times the first fee. */
const MAX_ATTEMPTS = 10;

export interface Submission {
  authorization: string;
  payer: string;
  to: Address;
  data: Hex;
  gas: bigint;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends the gas wallet's transactions. Each is signed with its own nonce and saved before it is sent. From then on it
 * is sent again until it is mined, also after a restart: always the same bytes, or the same call and nonce at a higher
 * fee. So payments that arrive together each get a nonce, none is ever sent under two, and a crash leaves no gap.
 */
export class GasSender {
  readonly #wallet: Address;
  #turn: Promise<unknown> = Promise.resolve();
  #watching: Promise<void> | null = null;
  #closed = false;
  readonly #sentAt = new Map<string, number>();

  constructor(
    readonly account: PrivateKeyAccount,
    readonly chain: ChainContext,
    readonly store: Store,
    readonly log: FastifyBaseLogger,
    /** Told about each transaction that cost gas and took no payment. */
    readonly onWasted: (payer: string) => void,
  ) {
    this.#wallet = account.address;
  }

  /** Signs, saves and sends. An authorization that is already under way is not sent under a second nonce. */
  submit(call: Submission): Promise<Hex> {
    const next = this.#turn.then(() => this.#submit(call));
    this.#turn = next.catch(() => {});
    return next;
  }

  async #submit(call: Submission): Promise<Hex> {
    const { client } = this.chain;
    const open = await this.store.openGas(this.#wallet);
    const same = open.findLast((row) => row.authorization === call.authorization);
    if (same) {
      this.watch();
      return same.hash as Hex;
    }
    for (let tries = 0; tries < 20; tries++) {
      const count = (blockTag: "latest" | "pending") => rpc(client.getTransactionCount({ address: this.#wallet, blockTag }));
      const [mined, pooled, balance, fees, last] = await Promise.all([count("latest"), count("pending"), rpc(client.getBalance({ address: this.#wallet })), rpc(client.estimateFeesPerGas()), this.store.lastGasNonce(this.#wallet)]);
      const nonce = Math.max(mined, (last ?? -1) + 1);
      // After its database was restored, CANON may have sent transactions that it no longer knows.
      if (pooled > nonce) throw new CanonError("UPSTREAM_UNAVAILABLE", "The gas wallet has transactions under way that CANON does not know. It sends again once they are mined");
      const waiting = open.filter((row) => row.status === "pending" && row.attempt === 0).length;
      if (balance < BigInt(waiting + 1) * call.gas * fees.maxFeePerGas) throw new CanonError("UPSTREAM_UNAVAILABLE", "The gas wallet does not hold enough ETH");
      const row = await this.#sign({ type: "eip1559", chainId: this.chain.config.chainId, nonce, to: call.to, data: call.data, gas: call.gas, ...fees }, { nonce, attempt: 0, authorization: call.authorization, payer: call.payer });
      // Another instance may have taken this nonce meanwhile.
      if (!(await this.store.saveGas(row))) continue;
      await this.#send(row);
      this.watch();
      return row.hash as Hex;
    }
    throw new CanonError("UPSTREAM_UNAVAILABLE", "The gas wallet could not reserve a transaction nonce");
  }

  async #sign(tx: TransactionSerializableEIP1559, about: Pick<GasRow, "nonce" | "attempt" | "authorization" | "payer">) {
    const raw = await this.account.signTransaction(tx);
    return { ...about, wallet: this.#wallet, raw, hash: keccak256(raw) as string };
  }

  /** Never fails: the transaction is saved, so it is sent again later. */
  async #send({ raw, hash, nonce }: Pick<GasRow, "raw" | "hash" | "nonce">): Promise<void> {
    this.#sentAt.set(hash, Date.now());
    await this.chain.client.sendRawTransaction({ serializedTransaction: raw as Hex }).catch((err: Error) => {
      if (!/already known|already imported|nonce too low|nonce is too low/i.test(`${err.message} ${(err as { details?: string }).details}`)) this.log.warn({ err, nonce }, "a gas transaction was not accepted, and is sent again later");
    });
  }

  /** Follows everything that is saved until it is mined. Also call this at the start, to finish what a crash left. */
  watch(): void {
    this.#watching ??= this.#watch().finally(() => (this.#watching = null));
  }

  async #watch(): Promise<void> {
    while (!this.#closed) {
      const pending = await this.#round().catch((err) => (this.log.warn({ err }, "could not follow the gas transactions"), true));
      if (!pending) return;
      await sleep(POLL_MS);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#watching;
  }

  /** True while something is waiting to be mined. */
  async #round(): Promise<boolean> {
    const nonces = new Map<number, GasRow[]>();
    for (const row of await this.store.openGas(this.#wallet)) if (row.status === "pending") nonces.set(row.nonce, [...(nonces.get(row.nonce) ?? []), row]);
    if (!nonces.size) return false;
    const mined = await rpc(this.chain.client.getTransactionCount({ address: this.#wallet, blockTag: "latest" }));
    for (const [nonce, attempts] of nonces) {
      const newest = attempts.at(-1) as GasRow;
      if (nonce < mined) {
        const receipt = await this.#receipt(attempts);
        if (receipt) {
          await this.store.markGas(this.#wallet, nonce, "mined", receipt.transactionHash);
          if (!paid(receipt, newest)) this.onWasted(newest.payer);
        } else if (Date.now() - newest.updatedAt > LOST_MS) {
          this.log.error({ nonce, authorization: newest.authorization }, "the gas wallet's nonce was used by a transaction that CANON does not know");
          await this.store.markGas(this.#wallet, nonce, "lost", null);
        }
        continue;
      }
      const sentAt = this.#sentAt.get(newest.hash) ?? 0;
      // Only the first in line can be stuck because of its fee. The others wait for it.
      if (nonce === mined && sentAt && Date.now() - newest.createdAt > REPLACE_MS && newest.attempt + 1 < MAX_ATTEMPTS) await this.#replace(newest);
      else if (Date.now() - sentAt > RESEND_MS) await this.#send(newest);
    }
    return true;
  }

  async #replace(old: GasRow): Promise<void> {
    const tx = parseTransaction(old.raw as Hex) as TransactionSerializableEIP1559;
    const fees = await rpc(this.chain.client.estimateFeesPerGas());
    const raise = (before: bigint | undefined, now: bigint) => {
      const more = ((before ?? 0n) * 5n) / 4n + 1n;
      return more > now ? more : now;
    };
    const maxPriorityFeePerGas = raise(tx.maxPriorityFeePerGas, fees.maxPriorityFeePerGas);
    const maxFee = raise(tx.maxFeePerGas, fees.maxFeePerGas);
    const { r: _r, s: _s, v: _v, yParity: _y, ...unsigned } = tx as TransactionSerializableEIP1559 & Record<"r" | "s" | "v" | "yParity", unknown>;
    const row = await this.#sign({ ...unsigned, type: "eip1559", maxPriorityFeePerGas, maxFeePerGas: maxFee > maxPriorityFeePerGas ? maxFee : maxPriorityFeePerGas }, { nonce: old.nonce, attempt: old.attempt + 1, authorization: old.authorization, payer: old.payer });
    if (await this.store.saveGas(row)) {
      this.log.info({ nonce: old.nonce, attempt: row.attempt }, "replacing a gas transaction that is not being mined");
      await this.#send(row);
    }
  }

  async #receipt(attempts: Pick<GasRow, "hash">[]): Promise<TransactionReceipt | null> {
    for (const { hash } of attempts) {
      const receipt = await rpc(this.chain.client.getTransactionReceipt({ hash: hash as Hex }).catch((error: Error) => {
        if (error.name === "TransactionReceiptNotFoundError") return null;
        throw error;
      }));
      if (receipt) return receipt;
    }
    return null;
  }

  /** The receipt of whichever attempt was mined. */
  async wait(hash: Hex, timeoutMs: number): Promise<TransactionReceipt> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const row = (await this.store.gasByHash(hash)) as GasRow | null;
      if (row?.minedHash) return rpc(this.chain.client.getTransactionReceipt({ hash: row.minedHash as Hex }));
      if (row?.status === "lost" || Date.now() > deadline) throw new CanonError("PAYMENT_ERROR", "The settlement has not been mined yet");
      await sleep(POLL_MS);
    }
  }

  /** Looks at mined transactions once their block is finalized. One that a reorganization undid is sent again. */
  async finalize(finalized: bigint): Promise<void> {
    this.watch();
    const mined = (await this.store.openGas(this.#wallet)).filter((row) => row.status === "mined" && row.attempt === 0);
    for (const row of mined) {
      const receipt = await this.#receipt([{ hash: row.minedHash as string }]);
      if (receipt && receipt.blockNumber > finalized) continue;
      await this.store.markGas(this.#wallet, row.nonce, receipt ? "final" : "pending", receipt ? row.minedHash : null);
    }
    this.watch();
  }
}

/**
 * Whether a mined transaction took the payment. Its success alone does not say so: USDG does nothing, and reports
 * success, if the authorization was used or cancelled first. A payer who does that on purpose wastes gas.
 */
function paid(receipt: TransactionReceipt, { authorization }: Pick<GasRow, "authorization">): boolean {
  return parseEventLogs({ abi: usdgAbi, eventName: "AuthorizationUsed", logs: receipt.logs }).some(({ args }) => authorizationKey(args.authorizer, args.nonce) === authorization);
}

export const authorizationKey = (payer: string, nonce: string) => `${payer}:${nonce}`.toLowerCase();
