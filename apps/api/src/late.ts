import { CanonError, type ChainContext, matchPayment, rpc } from "@canon/core";
import { type Address, type Hex, isAddressEqual } from "viem";
import { usdgAbi } from "./contracts.js";
import type { PaymentRow } from "./db/store.js";

/** Where a finalized block has a payment. */
export interface Evidence {
  transactionHash: string;
  logIndex: number;
  blockNumber: string;
  blockHash: string;
}
export type Proof =
  | { status: "proven"; evidence: Evidence }
  /** Both agree that it was not taken so far, as far as finalized blocks go. */
  | { status: "waiting" }
  /** Both agree that the authorization was cancelled or spent on something else. */
  | { status: "elsewhere"; why: string }
  /** Someone is wrong, or did not answer. This is evidence of nothing. */
  | { status: "unclear"; why: string };

type Finding = { is: "taken"; evidence: Evidence } | { is: "elsewhere"; why: string } | { is: "none" };
type Expected = Pick<PaymentRow, "authorizationKey" | "network" | "asset" | "payer" | "authorizationNonce" | "payTo" | "amountUnits" | "validBefore" | "claimedAtBlock">;

const LOG_WINDOW = 9_000n;
/** An authorization lasts at most 900 seconds, so its event is well within this many blocks. */
const MAX_BLOCKS = 40n * LOG_WINDOW;
const disagree = (why: string): never => {
  throw new CanonError("UPSTREAM_INVALID", why);
};

/** What one provider says about blocks up to `last`. Throws if it contradicts itself. */
async function ask({ client }: ChainContext, row: Expected, last: bigint): Promise<Finding & { lastHash: Hex }> {
  const [address, authorizer, nonce] = [row.asset as Address, row.payer as Address, row.authorizationNonce as Hex];
  const block = await rpc(client.getBlock({ blockNumber: last }));
  const at = { lastHash: block.hash };
  for (let from = BigInt(row.claimedAtBlock); from <= last && from - BigInt(row.claimedAtBlock) < MAX_BLOCKS; from += LOG_WINDOW) {
    const to = from + LOG_WINDOW - 1n;
    const range = { address, abi: usdgAbi, args: { authorizer, nonce }, fromBlock: from, toBlock: to < last ? to : last } as const;
    const [used, cancelled] = await rpc(Promise.all([client.getContractEvents({ ...range, eventName: "AuthorizationUsed" }), client.getContractEvents({ ...range, eventName: "AuthorizationCanceled" })]));
    const [event] = used;
    if (!event && !cancelled.length) continue;
    if (used.length + cancelled.length > 1) disagree("an authorization was used or cancelled more than once");
    // Nothing can unset this. So it need not be read as of an old block, which most providers have forgotten.
    if (!(await rpc(client.readContract({ address, abi: usdgAbi, functionName: "authorizationState", args: [authorizer, nonce] })))) disagree("an authorization was used, and its state says that it was not");
    if (!event) return { ...at, is: "elsewhere", why: "the payer cancelled the authorization" };
    const receipt = await rpc(client.getTransactionReceipt({ hash: event.transactionHash }));
    const holder = await rpc(client.getBlock({ blockNumber: event.blockNumber }));
    if (receipt.status !== "success" || receipt.transactionHash !== event.transactionHash) disagree("an event is from a transaction that failed");
    if (receipt.blockNumber !== event.blockNumber || new Set([receipt.blockHash, event.blockHash, holder.hash]).size !== 1) disagree("a receipt is from another block than the chain has there");
    if (!receipt.logs.some((log) => log.logIndex === event.logIndex && isAddressEqual(log.address, address) && log.topics.join() === event.topics.join())) disagree("a receipt does not have the event that was found");
    const match = matchPayment(receipt.logs, { asset: address, payer: authorizer, payTo: row.payTo as Address, amount: BigInt(row.amountUnits), authorizationNonce: nonce });
    if (!match) return { ...at, is: "elsewhere", why: `the authorization was spent on something else, in ${event.transactionHash}` };
    if (holder.timestamp >= BigInt(row.validBefore)) disagree("the authorization had expired before it was used");
    return { ...at, is: "taken", evidence: { transactionHash: receipt.transactionHash, logIndex: match.logIndex, blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash } };
  }
  return { ...at, is: "none" };
}

/**
 * Whether a payment on record was taken, by the word of at least two providers that agree about everything. They look
 * only at blocks that each of them has finalized. Whether they are independent of each other nobody can check here.
 */
export async function proveTaken(chains: ChainContext[], row: Expected): Promise<Proof> {
  if (chains.length < 2) throw new Error("it takes two providers to prove a payment");
  for (const { config } of chains)
    if (`eip155:${config.chainId}` !== row.network || row.asset.toLowerCase() !== config.usdg.toLowerCase() || row.authorizationKey !== `${row.network}:${row.asset}:${row.payer}:${row.authorizationNonce}`.toLowerCase())
      return { status: "unclear", why: "our own record does not add up" };
  try {
    const finalized = await Promise.all(chains.map(async ({ client, config }) => {
      // Asked every time: an address can come to serve something else.
      if ((await rpc(client.getChainId())) !== config.chainId) disagree("a provider serves another chain");
      return (await rpc(client.getBlock({ blockTag: "finalized" }))).number;
    }));
    const last = finalized.reduce((a, b) => (a < b ? a : b));
    const [first, ...others] = (await Promise.all(chains.map((chain) => ask(chain, row, last)))) as [Awaited<ReturnType<typeof ask>>, ...Awaited<ReturnType<typeof ask>>[]];
    if (others.some((other) => JSON.stringify(other) !== JSON.stringify(first))) return { status: "unclear", why: "the providers contradict each other" };
    if (first.is === "taken") return { status: "proven", evidence: first.evidence };
    return first.is === "elsewhere" ? { status: "elsewhere", why: first.why } : { status: "waiting" };
  } catch (error) {
    return { status: "unclear", why: error instanceof CanonError ? error.message : "a provider gave an answer that cannot be read" };
  }
}
