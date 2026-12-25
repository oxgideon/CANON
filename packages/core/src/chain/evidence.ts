import { type Address, type Hex, concat, encodeAbiParameters, getAddress, isAddressEqual, keccak256, parseAbi, parseAbiParameters, slice } from "viem";
import { CanonError } from "../errors.js";
import { type ChainContext, rpc } from "./config.js";
import { authorizedTransfers, matchPayment } from "./payment.js";

/**
 * What the chain says about one EIP-3009 authorization, by the word of two providers that agree about everything. The
 * payment checker decides by this, and so does whoever wants to check it. That two providers are independent of each
 * other nobody can check here, and two that are wrong in the same way are not noticed.
 */

const abi = parseAbi([
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);

/** Where USDG keeps the address of its implementation, and that of a second contract, which holds the rules for authorizations. */
const CODE_SLOTS = ["0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", "0x2fd2aaa45bbe436fda05d4bfa9527cf171065653c03726b9b3188b6240718865"] as const;
/** The code of both whose rules CANON relies on, read on 2026-12-24. */
export const REVIEWED_USDG_CODE: Hex = keccak256(concat(["0x3a551ac5c744af57e68a1d1431ac403c0f516ffd7d224a75746aee11fc4f3baf", "0x2512bf74f82939b5f4ac8f48057e4903fc53c894c7415228c3f4d5c8685a9f06"]));

/** One hash over all the code that USDG runs for a payment. */
export async function usdgCode(client: ChainContext["client"], usdg: Address): Promise<Hex> {
  const hashes = await Promise.all(CODE_SLOTS.map(async (slot) => {
    const value = await rpc(client.getStorageAt({ address: usdg, slot }));
    const code = await rpc(client.getCode({ address: value && BigInt(value) !== 0n ? getAddress(slice(value, 12)) : usdg }));
    return keccak256(code ?? "0x");
  }));
  return keccak256(concat(hashes));
}

/** One for each payment, for ever: whatever is forgotten or done twice, USDG makes at most one transfer with it. */
export const refundNonce = (deployment: string, paymentKey: string): Hex =>
  keccak256(encodeAbiParameters(parseAbiParameters("string, string, string"), ["CANON refund/1", deployment, paymentKey]));

/** One authorization, and the transfer that it should have made. */
export interface Claim {
  asset: string;
  payer: string;
  nonce: string;
  payTo: string;
  amountUnits: string;
  /** In seconds. Null if it is not known, and then nothing is said about an expiry. */
  validBefore: number | null;
  /** Its event cannot be older than this, in seconds. */
  since: number;
}
/** A payment to CANON was agreed at most 900 seconds before it expired, and can have been made 3.5 hours before that. */
const LOOKBACK_SECONDS = 900 + 12_600;

/** What a payment's key and the terms on record at the witness say about it, or null if they do not fit together. */
export function claimOf(key: string, terms: string, validBefore: number): (Claim & { chainId: number }) | null {
  const [, chainId, asset, payer, nonce] = /^eip155:(\d+):(0x[0-9a-f]{40}):(0x[0-9a-f]{40}):(0x[0-9a-f]{64})$/.exec(key) ?? [];
  const [from, token, payTo, amountUnits, ...more] = terms.split(",");
  if (!chainId || !asset || !payer || !nonce || more.length || from !== payer || token !== asset || !/^0x[0-9a-f]{40}$/.test(payTo ?? "") || !/^[1-9]\d{0,77}$/.test(amountUnits ?? "")) return null;
  return { chainId: Number(chainId), asset, payer, nonce, payTo: payTo as string, amountUnits: amountUnits as string, validBefore, since: validBefore - LOOKBACK_SECONDS };
}

/** Where the chain has something. */
export interface Place {
  transactionHash: Hex;
  logIndex: number;
  blockNumber: string;
  blockHash: Hex;
}
export type Verdict =
  /** The agreed transfer was made. `final` if a finalized block has it. `late`: after `validBefore`, so that one is false. */
  | { is: "paid"; final: boolean; late: boolean; place: Place }
  /**
   * A finalized block shows that it can never be made. `place` has the expiry, the cancellation or the other use, and
   * `at` is the time of the last finalized block, in seconds.
   */
  | { is: "never"; reason: "expired" | "cancelled" | "elsewhere"; at: number; place: Omit<Place, "transactionHash" | "logIndex"> & Partial<Place> }
  /** A finalized block has another amount, or another vault of CANON's. So it was not paid as agreed, and money came in. */
  | { is: "other"; payTo: Address; units: string; place: Place }
  /** Nothing final can be said yet. */
  | { is: "waiting"; why: string }
  /** Someone is wrong, or did not answer. This is evidence of nothing. */
  | { is: "unclear"; why: string };

type Finding = { is: "unused" } | { is: "paid" | "cancelled" | "elsewhere" | "other"; units?: string; payTo?: Address; late?: boolean; place: Place };
const LOG_WINDOW = 9_000n;
/** 12 hours, at 0.12 seconds a block. */
const MAX_WINDOWS = 40;

/** The first block, up to `last`, that is not from before `time`, or the one after `last`. Block times never go back. */
async function firstBlockAt({ client }: ChainContext, time: bigint, last: bigint): Promise<bigint> {
  let [low, high] = [0n, last + 1n];
  while (low < high) {
    const middle = (low + high) / 2n;
    if ((await rpc(client.getBlock({ blockNumber: middle }))).timestamp >= time) high = middle;
    else low = middle + 1n;
  }
  return low;
}
const disagree = (why: string): never => {
  throw new CanonError("UPSTREAM_INVALID", why);
};

/** What one provider says, as of block `last`. Throws if it contradicts itself. */
async function look(chain: ChainContext, claim: Claim, last: bigint, { hint, vaults = [], windows = MAX_WINDOWS }: Options): Promise<Finding> {
  const { client } = chain;
  const [address, authorizer, nonce] = [getAddress(claim.asset), getAddress(claim.payer), claim.nonce.toLowerCase() as Hex];
  // As of a block near the head, because most providers have forgotten the state of old ones. Nothing can unset it.
  if (!(await rpc(client.readContract({ address, abi, functionName: "authorizationState", args: [authorizer, nonce], blockNumber: last })))) return { is: "unused" };
  const events = async (fromBlock: bigint, toBlock: bigint) => {
    const range = { address, abi, args: { authorizer, nonce }, fromBlock, toBlock } as const;
    const [used, cancelled] = await rpc(Promise.all([client.getContractEvents({ ...range, eventName: "AuthorizationUsed" }), client.getContractEvents({ ...range, eventName: "AuthorizationCanceled" })]));
    if (used.length + cancelled.length > 1) disagree("an authorization was used or cancelled more than once");
    return used[0] ? { used: true, log: used[0] } : cancelled[0] ? { used: false, log: cancelled[0] } : null;
  };
  let found: Awaited<ReturnType<typeof events>> = null;
  if (hint) {
    const receipt = await rpc(client.getTransactionReceipt({ hash: hint }).catch((error: Error) => (error.name === "TransactionReceiptNotFoundError" ? null : Promise.reject(error))));
    if (receipt && receipt.blockNumber <= last) found = await events(receipt.blockNumber, receipt.blockNumber);
  }
  const search = async (from: bigint) => {
    for (let [to, n] = [from, 0]; !found && to >= 0n && n < windows; to -= LOG_WINDOW, n++) {
      if ((await rpc(client.getBlock({ blockNumber: to }))).timestamp < BigInt(claim.since)) break;
      found = await events(to >= LOG_WINDOW ? to - LOG_WINDOW + 1n : 0n, to);
    }
  };
  // It has to be from before its expiry, however long ago that was. Only a cancellation can be later, or the expiry is false.
  if (!found && claim.validBefore !== null) {
    const expiry = await firstBlockAt(chain, BigInt(claim.validBefore), last);
    if (expiry <= last && expiry > 0n) await search(expiry - 1n);
  }
  if (!found) await search(last);
  if (!found) return disagree("an authorization was used, and no event of it was found");
  const { log: event, used } = found as NonNullable<Awaited<ReturnType<typeof events>>>;
  const [receipt, holder] = await Promise.all([rpc(client.getTransactionReceipt({ hash: event.transactionHash })), rpc(client.getBlock({ blockNumber: event.blockNumber }))]);
  if (receipt.status !== "success" || receipt.transactionHash !== event.transactionHash) disagree("an event is from a transaction that failed");
  if (receipt.blockNumber !== event.blockNumber || new Set([receipt.blockHash, event.blockHash, holder.hash]).size !== 1) disagree("a receipt is from another block than the chain has there");
  if (!receipt.logs.some((log) => log.logIndex === event.logIndex && isAddressEqual(log.address, address) && log.topics.join() === event.topics.join())) disagree("a receipt does not have the event that was found");
  const at = (logIndex: number): Place => ({ transactionHash: receipt.transactionHash, logIndex, blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash });
  if (!used) return { is: "cancelled", place: at(event.logIndex) };
  const match = matchPayment(receipt.logs, { asset: address, payer: authorizer, payTo: getAddress(claim.payTo), amount: BigInt(claim.amountUnits), authorizationNonce: nonce });
  if (match) return { is: "paid", late: claim.validBefore !== null && holder.timestamp >= BigInt(claim.validBefore), place: at(match.logIndex) };
  const moved = authorizedTransfers(receipt.logs, address).find((t) => t.authorizationNonce === nonce && isAddressEqual(t.authorizer, authorizer))?.transfer;
  if (moved && moved.value > 0n && [claim.payTo, ...vaults].some((vault) => isAddressEqual(moved.to, getAddress(vault)))) return { is: "other", payTo: moved.to, units: moved.value.toString(), place: at(moved.logIndex) };
  return { is: "elsewhere", place: at(event.logIndex) };
}

/** All of them have to give the same answer. */
async function agreed<T>(chains: ChainContext[], ask: (chain: ChainContext) => Promise<T>): Promise<T> {
  const [first, ...others] = await Promise.all(chains.map(ask));
  const text = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  if (others.some((other) => text(other) !== text(first))) disagree("the providers contradict each other");
  return first as T;
}

export interface Options {
  /** Counts for a payment that is not final yet. */
  confirmations?: number;
  /** What USDG's code has to be, because other code could have other rules. */
  code?: Hex | undefined;
  /** A transaction to look at first. It proves nothing. */
  hint?: Hex | undefined;
  /** Money that came in here is CANON's as well, whatever was claimed. */
  vaults?: readonly string[];
  /** How many times 9,000 blocks to search. */
  windows?: number;
}

/**
 * Whether an authorization made the agreed transfer, or never can. Both providers have to name the same finalized block
 * and the same later block.
 *
 * Block times never go back. So if the authorization is unused now, and a finalized block is past its expiry, every
 * block that could still come is too late for it.
 */
export async function judge(chains: ChainContext[], claim: Claim, options: Options = {}): Promise<Verdict> {
  const { confirmations = 1, code } = options;
  if (chains.length < 2) throw new Error("it takes two providers to say what the chain has");
  try {
    const heights = await Promise.all(chains.map(async ({ client, config }) => {
      // Asked every time: an address can come to serve something else.
      if ((await rpc(client.getChainId())) !== config.chainId) disagree("a provider serves another chain");
      const [final, head] = await Promise.all([rpc(client.getBlock({ blockTag: "finalized" })), rpc(client.getBlockNumber({ cacheTime: 0 }))]);
      if (final.number > head) disagree("a provider's finalized block is later than its last one");
      return { final: final.number, head };
    }));
    const lowest = (numbers: bigint[]) => numbers.reduce((a, b) => (a < b ? a : b));
    const [final, last] = [lowest(heights.map((h) => h.final)), lowest(heights.map((h) => h.head))];
    const block = (blockNumber: bigint) => agreed(chains, async ({ client }) => {
      const { hash, timestamp } = await rpc(client.getBlock({ blockNumber }));
      return { hash, timestamp };
    });
    const [finalBlock] = await Promise.all([block(final), block(last)]);
    if (code && (await agreed(chains, ({ client }) => usdgCode(client, getAddress(claim.asset)))) !== code) return { is: "unclear", why: "the code of USDG changed, and its rules have not been reviewed again" };
    const found = await agreed(chains, (chain) => look(chain, claim, last, options));
    if (found.is === "unused") {
      if (claim.validBefore === null || finalBlock.timestamp < BigInt(claim.validBefore)) return { is: "waiting", why: "it was not used, and no finalized block is past its expiry" };
      return { is: "never", reason: "expired", at: Number(finalBlock.timestamp), place: { blockNumber: final.toString(), blockHash: finalBlock.hash } };
    }
    const { place } = found;
    const isFinal = BigInt(place.blockNumber) <= final;
    if (found.is === "paid") return isFinal || last - BigInt(place.blockNumber) + 1n >= BigInt(confirmations) ? { is: "paid", final: isFinal, late: found.late === true, place } : { is: "waiting", why: "it was made, and has too few confirmations" };
    if (!isFinal) return { is: "waiting", why: "it was cancelled or used for something else, and that is not final" };
    return found.is === "other" ? { is: "other", payTo: found.payTo as Address, units: found.units as string, place } : { is: "never", reason: found.is, at: Number(finalBlock.timestamp), place };
  } catch (error) {
    return { is: "unclear", why: error instanceof CanonError ? error.message : "a provider gave an answer that cannot be read" };
  }
}
