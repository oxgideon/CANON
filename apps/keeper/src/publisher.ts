import { type KeeperClient, MAX_BATCH, type OperatorList, registerAbi, registerCall } from "@canon/core";
import { type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient, isAddressEqual } from "viem";
import type { Keeper, Log } from "./keeper.js";

/** With the first keeper. It puts into the public register what both keepers have signed, and nothing else. */
export class Publisher {
  #running: Promise<number> | null = null;
  #timer: NodeJS.Timeout | null = null;
  #closed = false;
  constructor(readonly options: { keeper: Pick<Keeper, "unpublished" | "journal">; peer: KeeperClient; client: PublicClient; wallet: WalletClient<Transport, Chain, Account>; log: Log; everyMs?: number }) {}

  start(): void {
    const tick = () => void this.publish().catch((error: Error) => this.options.log.warn({ why: error.message.split("\n")[0] }, "nothing could be published")).finally(() => {
      if (!this.#closed) this.#timer = setTimeout(tick, this.options.everyMs ?? 1_000);
    });
    this.#timer = setTimeout(tick, 0);
  }
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#running?.catch(() => {});
  }

  /** One at a time. Returns how many outcomes became public. */
  publish(): Promise<number> {
    this.#running ??= this.#publish().finally(() => (this.#running = null));
    return this.#running;
  }

  async #publish(): Promise<number> {
    const { keeper, peer } = this.options;
    // What was sent before and is on the chain is not in here any more.
    const waiting = await keeper.unpublished();
    const signed: typeof waiting = [];
    for (const outcome of waiting) {
      if (signed.length === MAX_BATCH) break;
      const other = await (outcome.kind === "response" ? peer.recorded(outcome.payment) : peer.refundReceipt(outcome.payment));
      if (other.ok && other.receipt.body === outcome.body) signed.push(outcome);
    }
    if (!signed.length) return 0;
    const { register } = keeper.journal.list.terms as Required<OperatorList["terms"]>;
    const responses = signed.filter(({ kind }) => kind === "response");
    for (const refund of signed.filter(({ kind }) => kind === "refund")) await this.#send(register, "refund", [refund]);
    if (responses.length) await this.#send(register, "response", responses);
    return signed.length;
  }

  async #send({ contract, publisher }: { contract: Address; publisher: Address }, kind: "response" | "refund", outcomes: { tag: Hex; body: Hex }[]): Promise<void> {
    const { client, wallet } = this.options;
    if (!isAddressEqual(wallet.account.address, publisher)) throw new Error("this publisher's key is not the one that the operators approved");
    // The contract refuses a time that its own block has not reached.
    const time = Number((await client.getBlock()).timestamp);
    const { root, data } = registerCall(kind, outcomes, time);
    // Sent before, and only the reply was lost. The next look at the register shows it.
    if ((await client.readContract({ address: contract, abi: registerAbi, functionName: "checkpointIdOfRoot", args: [root] })) !== 0n) return;
    const hash = await wallet.sendTransaction({ to: contract, data, value: 0n });
    const { status } = await client.waitForTransactionReceipt({ hash, timeout: 60_000, pollingInterval: 100 });
    if (status !== "success") throw new Error("the public register refused an entry");
  }
}
