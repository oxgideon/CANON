import { type Address, type Hex, type PublicClient, concat, decodeAbiParameters, encodeAbiParameters, encodeFunctionData, getAddress, isAddressEqual, keccak256, parseAbi, parseAbiParameters, parseEventLogs, slice, stringToHex, toBytes } from "viem";
import { type Approval, HOUR, type OperatorList, ZERO_HASH, allowedPrices, approvalProblem, contentHash, isActive, listProblem, parseList, signerOf } from "./authority.js";
import { refundNonce } from "./chain/evidence.js";
import { authorizedTransfers } from "./chain/payment.js";
import { type PaymentBinding, paymentNonce } from "./chain/x402.js";
import { type CanonicalEnvelope, SCHEMA_VERSION } from "./envelope.js";
import { canonicalJson } from "./json.js";
import { merkleRoot } from "./merkle.js";
import { checkAttestation } from "./verify.js";

/**
 * What makes a response to a paid call count. The API proposes it and the checker confirms it. Two keepers, who each look
 * at the payment themselves, record one outcome for each payment, and that goes into a public register. Whoever paid
 * checks all of this, and the payment, without asking CANON.
 */

// ---------------------------------------------------------------------------------------------- what is signed

const [b32, u64, str] = ["bytes32", "uint64", "string"] as const;
export const JOURNAL_TYPES = {
  /** The API: this text shall be the outcome of this payment. It proves nothing about the payment. */
  Proposal: [
    { name: "request", type: b32 }, { name: "epoch", type: u64 }, { name: "payment", type: b32 }, { name: "endpoint", type: str }, { name: "content", type: b32 }, { name: "cipher", type: b32 },
    { name: "seq", type: u64 }, { name: "head", type: b32 }, { name: "issuedAt", type: u64 }, { name: "expiresAt", type: u64 },
  ],
  /** The checker, which looked at the payment and the text, and saw that the payer can open it. */
  Confirmation: [{ name: "proposal", type: b32 }, { name: "payment", type: b32 }, { name: "content", type: b32 }, { name: "transaction", type: b32 }, { name: "epoch", type: u64 }, { name: "expiresAt", type: u64 }],
  /** A keeper: this is on record, in this place of this history. */
  Receipt: [{ name: "seq", type: u64 }, { name: "head", type: b32 }, { name: "epoch", type: u64 }, { name: "kind", type: str }, { name: "payment", type: b32 }, { name: "body", type: b32 }],
  /** The checker: the witness has the same outcomes as the journal had at this place. */
  Checkpoint: [{ name: "epoch", type: u64 }, { name: "seq", type: u64 }, { name: "head", type: b32 }, { name: "outcomes", type: b32 }, { name: "issuedAt", type: u64 }],
  /** One operator, or the checker. It only stops things. */
  Freeze: [{ name: "request", type: b32 }, { name: "epoch", type: u64 }, { name: "reason", type: str }],
  /** The checker, together with two operators who signed the same statement: the journal may go on. */
  Reopen: [{ name: "statement", type: b32 }, { name: "epoch", type: u64 }, { name: "seq", type: u64 }, { name: "head", type: b32 }, { name: "outcomes", type: b32 }],
} as const;
export type JournalKind = keyof typeof JOURNAL_TYPES;
type Values<K extends JournalKind> = { [F in (typeof JOURNAL_TYPES)[K][number] as F["name"]]: F["type"] extends "bytes32" ? Hex : F["type"] extends "uint64" ? number : string };
export type Proposal = Values<"Proposal">;
export type Confirmation = Values<"Confirmation">;
export type Receipt = Values<"Receipt">;
export type Checkpoint = Values<"Checkpoint">;
export type Freeze = Values<"Freeze">;
export type Reopen = Values<"Reopen">;

export interface JournalPlace {
  deployment: string;
  chainId: number;
}
/** Bound to one chain, one deployment and one kind of message, so that no signature can be used as another. */
export const journalTypedData = <K extends JournalKind>(kind: K, { deployment, chainId }: JournalPlace, message: Values<K>) => ({
  domain: { name: "CANON journal", version: "1", chainId, salt: keccak256(stringToHex(deployment)) }, types: { [kind]: JOURNAL_TYPES[kind] }, primaryType: kind as string,
  message: Object.fromEntries(JOURNAL_TYPES[kind].map(({ name, type }) => { const value = (message as Record<string, unknown>)[name]; return [name, type === "uint64" ? BigInt(value as number) : value]; })),
});
const SHAPE = { bytes32: (v: unknown) => typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v), uint64: (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0, string: (v: unknown) => typeof v === "string" && v.length <= 500 };
/** Exactly these fields, so that nothing unsigned can come along. */
const isMessage = (kind: JournalKind, message: unknown): boolean => {
  const fields = JOURNAL_TYPES[kind];
  return typeof message === "object" && message !== null && Object.keys(message).length === fields.length && fields.every(({ name, type }) => Object.hasOwn(message, name) && SHAPE[type]((message as Record<string, unknown>)[name]));
};
export async function journalSigner<K extends JournalKind>(kind: K, place: JournalPlace, message: Values<K>, signature: unknown): Promise<Address | null> {
  return isMessage(kind, message) ? signerOf(journalTypedData(kind, place, message), signature) : null;
}

/** One id for each payment, wherever CANON's own databases are not. */
export const paymentId = (key: string): Hex => keccak256(stringToHex(key));
export const keyOf = ({ chainId, asset, payer, nonce }: { chainId: number; asset: string; payer: string; nonce: string }) => `eip155:${chainId}:${asset}:${payer}:${nonce}`.toLowerCase();
export function partsOf(key: string): { chainId: number; asset: Address; payer: Address; nonce: Hex } | null {
  const [, chainId, asset, payer, nonce] = /^eip155:([1-9]\d{0,14}):(0x[0-9a-f]{40}):(0x[0-9a-f]{40}):(0x[0-9a-f]{64})$/.exec(key) ?? [];
  return chainId ? { chainId: Number(chainId), asset: asset as Address, payer: payer as Address, nonce: nonce as Hex } : null;
}

/** What the API and the checker signed about one response. */
export interface Bundle {
  key: string;
  proposal: Proposal;
  apiSignature: Hex;
  confirmation: Confirmation;
  checkerSignature: Hex;
}
export const proposalHash = (place: JournalPlace, proposal: Proposal): Hex => contentHash(canonicalJson({ ...place, proposal }));
/** A proposal is good for this long. */
export const MAX_PROPOSAL_SECONDS = 600;
const SKEW = 60;

// ------------------------------------------------------------------------------------------ whose word counts

/** A list of operators, and from when it was in force. */
export interface Rule {
  list: OperatorList;
  since: number;
}
/** A list with what two operators signed about it. The one that somebody was told to trust needs no signatures. */
export interface PublishedList {
  document: string;
  approval: Approval | null;
  signatures: Record<string, string> | null;
}
/** Why a list cannot follow the ones before it, or the rule that it makes. */
export async function nextRule(rules: readonly Rule[], { document, approval, signatures }: PublishedList): Promise<Rule | string> {
  const before = rules.at(-1);
  if (!before || !approval || !signatures) return "nobody signed this list";
  let list: OperatorList;
  try {
    list = parseList(document);
  } catch (error) {
    return (error as Error).message;
  }
  if (approval.action !== "list" && approval.action !== "recover") return "something else was signed than a list";
  if (approval.target !== String(list.version) || approval.content !== contentHash(document)) return "another list was signed";
  const problem = (await listProblem(list, before.list, approval.action, approval.issuedAt)) ?? (await approvalProblem(approval, signatures, { current: before.list, at: approval.issuedAt }));
  return problem ?? { list, since: approval.issuedAt };
}
/**
 * All lists from the one that you were told to trust. Each later one is signed by two operators of the one before, so it
 * does not matter who hands them out. Only that a newer one exists can be kept from you.
 */
export async function followLists(pin: { version: number; hash: Hex }, published: readonly PublishedList[]): Promise<Rule[]> {
  const start = published.findIndex(({ document }) => contentHash(document) === pin.hash);
  const first = published[start];
  if (!first) throw new Error("The list of operators that you trust is not among these");
  const list = parseList(first.document);
  if (list.version !== pin.version) throw new Error("The list of operators that you trust has another version");
  const rules: Rule[] = [{ list, since: 0 }];
  for (const next of published.slice(start + 1)) {
    const rule = await nextRule(rules, next);
    if (typeof rule === "string") throw new Error(`List ${rules.length + 1} of the operators cannot be trusted: ${rule}`);
    rules.push(rule);
  }
  return rules;
}
/** Whoever agreed to terms has this long to use them after they changed. */
export const inForce = (rules: readonly Rule[], time: number): OperatorList[] => rules.filter(({ since }, i) => since <= time + SKEW && (rules[i + 1]?.since ?? Number.POSITIVE_INFINITY) > time - HOUR).map(({ list }) => list);
const vaultsOf = (rules: readonly Rule[]) => rules.flatMap(({ list }) => list.terms.vaults);
const registerOf = ({ terms }: OperatorList) => terms.register;

// ------------------------------------------------------------------------------------------ the payment itself

export type Reader = Pick<PublicClient, "getTransactionReceipt" | "getTransaction" | "getBlock" | "getBlockNumber" | "getChainId" | "readContract" | "getContractEvents">;
export type PaymentFinding = { paid: true; amount: bigint; vault: Address; transaction: Hex; blockNumber: bigint; time: number } | { paid: false; /** Asking again later can lead to something else. */ waits: boolean; why: string };
const usdg = parseAbi(["event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"]);
const LOG_WINDOW = 9_000n;

/**
 * Looks at the chain for one exact transfer: with this authorization, by this payer, to a vault of CANON's, and for a
 * price of this endpoint that two operators had approved at that time. `hint` is where to look first and proves nothing.
 */
export async function findPayment(client: Reader, key: string, rules: readonly Rule[], { endpoint, hint, confirmations = 1, windows = 0, final = false }: { endpoint?: string; hint?: Hex; confirmations?: number; windows?: number; final?: boolean } = {}): Promise<PaymentFinding> {
  const parts = partsOf(key);
  const never = (why: string) => ({ paid: false, waits: false, why }) as const;
  const waits = (why: string) => ({ paid: false, waits: true, why }) as const;
  if (!parts || !rules.some(({ list }) => list.chainId === parts.chainId && list.terms.assets.includes(parts.asset))) return never("this payment is not of this chain, or not in a token that the operators approved");
  if ((await client.getChainId()) !== parts.chainId) return waits("this provider serves another chain");
  const head = final ? (await client.getBlock({ blockTag: "finalized" })).number : await client.getBlockNumber({ cacheTime: 0 });
  const look = async (hash: Hex): Promise<PaymentFinding | null> => {
    const receipt = await client.getTransactionReceipt({ hash }).catch((error: Error) => (error.name === "TransactionReceiptNotFoundError" ? null : Promise.reject(error)));
    if (!receipt || receipt.status !== "success") return null;
    const mine = authorizedTransfers(receipt.logs, parts.asset).filter((t) => t.authorizationNonce === parts.nonce && isAddressEqual(t.authorizer, parts.payer));
    if (!mine.length) return null;
    const transfer = mine[0]?.transfer;
    if (mine.length !== 1 || !transfer || !isAddressEqual(transfer.from, parts.payer)) return never("its authorization moved nothing, or not by itself");
    if (!vaultsOf(rules).some((vault) => isAddressEqual(vault, transfer.to))) return never(`it went to ${transfer.to}, which is not a vault of CANON's`);
    const time = Number((await client.getBlock({ blockNumber: receipt.blockNumber })).timestamp);
    if (endpoint !== undefined && !inForce(rules, time).some((list) => allowedPrices(list, endpoint).includes(transfer.value))) return never(`${transfer.value} units are not a price of ${endpoint} that the operators approved`);
    if (final ? receipt.blockNumber > head : head - receipt.blockNumber + 1n < BigInt(confirmations)) return waits(final ? "no finalized block has it yet" : "it has too few confirmations");
    return { paid: true, amount: transfer.value, vault: getAddress(transfer.to), transaction: receipt.transactionHash, blockNumber: receipt.blockNumber, time };
  };
  const found = hint ? await look(hint) : null;
  if (found) return found;
  // A reorganization can have moved it.
  for (let [to, n] = [head, 0]; to >= 0n && n < windows; to -= LOG_WINDOW, n++) {
    const [used] = await client.getContractEvents({ address: parts.asset, abi: usdg, eventName: "AuthorizationUsed", args: { authorizer: parts.payer, nonce: parts.nonce }, fromBlock: to >= LOG_WINDOW ? to - LOG_WINDOW + 1n : 0n, toBlock: to });
    const moved = used && (await look(used.transactionHash));
    if (moved) return moved;
  }
  return waits("the chain does not show this payment");
}

// ------------------------------------------------------------------------------------------- the text, encrypted

/** Bytes as text and back, everywhere that JavaScript runs. */
const toText = (bytes: Uint8Array) => btoa(Array.from({ length: Math.ceil(bytes.length / 8192) }, (_, i) => String.fromCharCode(...bytes.subarray(i * 8192, (i + 1) * 8192))).join(""));
const fromText = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
/** The payer's secret is what the nonce of the payment was made from. So the payer alone has it, and nobody can pretend to. */
async function textKey(secret: Hex, payment: Hex): Promise<Awaited<ReturnType<typeof crypto.subtle.importKey>>> {
  const material = await crypto.subtle.importKey("raw", toBytes(secret) as Uint8Array<ArrayBuffer>, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: toBytes(payment) as Uint8Array<ArrayBuffer>, info: new TextEncoder().encode("CANON response") }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
export async function sealText(text: string, secret: Hex, payment: Hex): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await textKey(secret, payment), new TextEncoder().encode(text)));
  const all = new Uint8Array(12 + sealed.length);
  all.set(iv);
  all.set(sealed, 12);
  return toText(all);
}
/** Throws if this is not the secret, or if the text was damaged. */
export async function openText(sealed: string, secret: Hex, payment: Hex): Promise<string> {
  const all = fromText(sealed);
  return new TextDecoder("utf-8", { fatal: true }).decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.subarray(0, 12) }, await textKey(secret, payment), all.subarray(12)));
}

/** What a payer shows whose response is on record and cannot be read. It gives the secret away, and proves itself. */
export interface Unreadable {
  key: string;
  binding: Pick<PaymentBinding, "api" | "deployment" | "epoch">;
  secret: Hex;
}
const word = /^0x[0-9a-f]{64}$/;
/** Whether the text on record is one that this payer can never open. Nobody has to be believed. */
export async function provesUnreadable({ key, binding, secret }: Unreadable, content: Hex, sealed: string): Promise<boolean> {
  const nonce = partsOf(key)?.nonce;
  if (!nonce || !word.test(secret) || typeof binding?.api !== "string" || typeof binding.deployment !== "string" || typeof binding.epoch !== "string" || paymentNonce(binding, secret) !== nonce) return false;
  const text = await openText(sealed, secret, paymentId(key)).catch(() => null);
  return text === null || contentHash(text) !== content;
}

// ------------------------------------------------------------------------------------------------- the register

/**
 * Numbers every entry, for good, and takes the same root only once. CANON's `CanonRegistry` is this, unchanged. What each
 * entry is about follows the call, where the contract does not look.
 */
export const registerAbi = parseAbi([
  "struct Checkpoint { bytes32 root; uint64 leafCount; uint64 periodStart; uint64 periodEnd; uint64 committedAt; address committer; }",
  "function checkpointCount() view returns (uint256)", "function checkpointIdOfRoot(bytes32) view returns (uint256)", "function getCheckpoint(uint256 id) view returns (Checkpoint)", "function isSigner(address) view returns (bool)",
  "function commitCheckpoint(bytes32 root, uint64 leafCount, uint64 periodStart, uint64 periodEnd) returns (uint256)",
  "event CheckpointCommitted(uint256 indexed id, bytes32 indexed root, address indexed committer, uint64 leafCount, uint64 periodStart, uint64 periodEnd)",
  "error NotSignerOrOwner(address caller)", "error RootAlreadyCommitted(bytes32 root, uint256 id)", "error EmptyCheckpoint()", "error InvalidPeriod(uint64 periodStart, uint64 periodEnd)",
]);
export interface Outcome {
  /** Names the payment only to whoever knows it. */
  tag: Hex;
  /** Hash of what the keepers have on record. */
  body: Hex;
}
export const tagOf = (deployment: string, payment: Hex): Hex => keccak256(concat([keccak256(stringToHex(deployment)), payment]));
export const refundRoot = (tag: Hex): Hex => keccak256(concat([keccak256(stringToHex("refund")), tag]));
const leafOf = ({ tag, body }: Outcome): Hex => keccak256(keccak256(concat([tag, body])));
const ABOUT = parseAbiParameters("uint8 kind, (bytes32 tag, bytes32 body)[] outcomes");
/** Responses go in together. A refund goes in alone, under a root that there can be only once. */
export const MAX_BATCH = 200;
export function registerCall(kind: "response" | "refund", outcomes: readonly Outcome[], time: number): { root: Hex; data: Hex } {
  if (!outcomes.length || outcomes.length > (kind === "refund" ? 1 : MAX_BATCH)) throw new Error("this many outcomes do not go into one entry");
  const root = kind === "refund" ? refundRoot((outcomes[0] as Outcome).tag) : merkleRoot(outcomes.map(leafOf));
  const call = encodeFunctionData({ abi: registerAbi, functionName: "commitCheckpoint", args: [root, BigInt(outcomes.length), BigInt(time), BigInt(time)] });
  return { root, data: concat([call, encodeAbiParameters(ABOUT, [kind === "refund" ? 2 : 1, outcomes])]) };
}
const CALL_BYTES = 4 + 4 * 32;
/** What an entry is about, or null if its call does not explain its root in full. */
export function readRegisterCall(input: Hex, root: Hex, count: number): { kind: "response" | "refund"; outcomes: Outcome[] } | null {
  try {
    const [code, outcomes] = decodeAbiParameters(ABOUT, slice(input, CALL_BYTES));
    const kind = code === 1 ? "response" : code === 2 ? "refund" : null;
    if (!kind) return null;
    const again = registerCall(kind, outcomes, 0);
    // The whole input has to be what CANON's publisher would send, except for the time.
    return again.root === root && outcomes.length === count && slice(again.data, 0, 68) === slice(input, 0, 68) && slice(again.data, CALL_BYTES) === slice(input, CALL_BYTES) ? { kind, outcomes: outcomes.map(({ tag, body }) => ({ tag, body })) } : null;
  } catch {
    return null;
  }
}
export interface RegisterEntry {
  id: number;
  transaction: Hex;
  blockNumber: string;
  /** Null if nobody can tell what it is about. Then it may hide something. */
  kind: "response" | "refund" | null;
  outcomes: Outcome[];
}
/**
 * Every entry after `after` that the publisher of its time made, up to a block, from one provider. Throws if the provider
 * leaves out any of them. Entries by anyone else say nothing.
 */
export async function readRegister(client: Reader, rules: readonly Rule[], part: { after?: number; fromBlock?: bigint; toBlock: bigint }): Promise<{ entries: RegisterEntry[]; last: number }> {
  for (let tries = 1; ; tries++)
    try {
      return await readRegisterOnce(client, rules, part);
    } catch (error) {
      // A provider can know a new block a moment before it can show what is in it.
      if (!(error instanceof LeftOut) || tries >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * tries));
    }
}
class LeftOut extends Error {}
async function readRegisterOnce(client: Reader, rules: readonly Rule[], { after = 0, fromBlock, toBlock }: Parameters<typeof readRegister>[2]): Promise<{ entries: RegisterEntry[]; last: number }> {
  const register = rules.map(({ list }) => registerOf(list)).findLast((r) => r !== undefined);
  if (!register) throw new Error("the operators have named no public register");
  if ((await client.getChainId()) !== rules.at(-1)?.list.chainId) throw new Error("this provider serves another chain");
  const address = register.contract;
  const last = Number(await client.readContract({ address, abi: registerAbi, functionName: "checkpointCount", blockNumber: toBlock }));
  const entries: RegisterEntry[] = [];
  let next = after + 1;
  for (let from = fromBlock ?? BigInt(register.since); from <= toBlock && next <= last; from += LOG_WINDOW) {
    const to = from + LOG_WINDOW - 1n;
    const events = await client.getContractEvents({ address, abi: registerAbi, eventName: "CheckpointCommitted", fromBlock: from, toBlock: to < toBlock ? to : toBlock, strict: true });
    for (const { args, transactionHash, blockNumber } of [...events].sort((a, b) => Number(a.args.id - b.args.id))) {
      if (args.id < next) continue;
      if (Number(args.id) !== next) throw new LeftOut(`this provider does not show entry ${next} of the register`);
      next++;
      const time = Number((await client.getBlock({ blockNumber })).timestamp);
      if (!inForce(rules, time).some((list) => registerOf(list) && isAddressEqual(registerOf(list)!.publisher, args.committer))) continue;
      const { to: called, input } = await client.getTransaction({ hash: transactionHash });
      const about = called && isAddressEqual(called, address) ? readRegisterCall(input, args.root, Number(args.leafCount)) : null;
      entries.push({ id: Number(args.id), transaction: transactionHash, blockNumber: blockNumber.toString(), kind: about?.kind ?? null, outcomes: about?.outcomes ?? [] });
    }
  }
  if (next !== last + 1) throw new LeftOut(`this provider shows ${next - 1} of ${last} entries of the register`);
  return { entries, last };
}

// -------------------------------------------------------------------------------------------------- the journal

/** What the witness decided before there was a journal, and every response that was signed before. Two operators approve its hash. */
export interface Archive {
  format: "CANON archive/1";
  deployment: string;
  chainId: number;
  /** SHA-256 of each signature, in order. */
  responses: Hex[];
  /** Whose signatures those are. */
  signers: string[];
  /** The key of each payment, and what became of it, in order. */
  decisions: [string, "response" | "refund" | "void"][];
}
const inOrder = (values: string[]) => values.every((value, i) => i === 0 || (values[i - 1] as string) < value);
/** Reads an archive exactly as it was hashed. One that says two things about one payment is refused. */
export function parseArchive(text: string): Archive {
  const archive = JSON.parse(text) as Archive;
  const { format, deployment, chainId, responses, signers, decisions, ...more } = archive;
  if (format !== "CANON archive/1" || typeof deployment !== "string" || !Number.isSafeInteger(chainId) || Object.keys(more).length || !Array.isArray(responses) || !Array.isArray(signers) || !Array.isArray(decisions)) throw new Error("this is not an archive");
  if (!responses.every((r) => word.test(r)) || !signers.every((s) => /^0x[0-9a-f]{40}$/.test(s)) || !decisions.every((d) => Array.isArray(d) && d.length === 2 && partsOf(d[0])?.chainId === chainId && ["response", "refund", "void"].includes(d[1]))) throw new Error("this archive cannot be read");
  if (!inOrder(responses) || !inOrder(signers) || !inOrder(decisions.map(([key]) => key))) throw new Error("this archive is not in order, or says something twice");
  if (canonicalJson(archive) !== text) throw new Error("this archive is not in the form that its hash is made of");
  return archive;
}

export const JOURNAL_KINDS = ["list", "archive", "response", "refund", "unreadable", "freeze", "reopen"] as const;
export interface JournalEntry {
  seq: number;
  head: Hex;
  epoch: number;
  kind: (typeof JOURNAL_KINDS)[number];
  /** The id of the payment, or nothing. */
  payment: string;
  /** Each request counts once. */
  request: string;
  body: string;
}
export const journalHead = (head: Hex, { seq, epoch, kind, payment, request, body }: Omit<JournalEntry, "head">): Hex => contentHash([head, seq, epoch, kind, payment, request, body].join("\n"));
export const receiptFor = ({ seq, head, epoch, kind, payment, body }: JournalEntry): Receipt => ({ seq, head, epoch, kind, payment: payment as Hex, body: contentHash(body) });

/** What two operators sign so that a refund goes on record. `original` is the payment as they found it on the chain. */
export interface RefundRecord {
  key: string;
  payer: string;
  asset: string;
  vault: string;
  amountUnits: string;
  transactionHash: Hex;
  logIndex: number;
  wallet: string;
  nonce: Hex;
  epoch: number;
}
/** What two operators and the checker sign so that a journal goes on after it was stopped. */
export interface Statement {
  /** The hash of all outcomes that are on record. The witness has the same. */
  outcomes: Hex;
  epoch: number;
  /** Outcomes that the public register has and the journal lost. They count, and only the very same can be recorded again. */
  lost: { id: number; kind: "response" | "refund"; tag: Hex; body: Hex }[];
  /** Entries of the register that nobody can explain, and that people looked into. */
  ignored: number[];
}
export interface Agreed<T> {
  approval: Approval;
  signatures: Record<string, string>;
  statement: T;
}

interface Known {
  response?: { entry: JournalEntry; bundle: Bundle };
  refund?: JournalEntry;
  unreadable?: true;
}
/** What an entry has to be checked against, and is not in it. */
export interface Aside {
  /** The encrypted text of a recorded response. */
  sealed(payment: string): Promise<string | null>;
  archive(hash: Hex): Promise<string | null>;
  /** Whether this was the operators' list of that number, for whoever has them all from the witness. */
  wasList?(version: number, hash: Hex): boolean;
}

/**
 * Follows a journal from its first entry, and believes nothing in it that is not signed by whoever it takes. The keepers,
 * the checker and the owners of the refund wallet all use this. It does not look at the chain.
 */
export class Journal {
  seq = 0;
  head: Hex = ZERO_HASH;
  epoch = 1;
  frozen: string | null = null;
  readonly rules: Rule[] = [];
  readonly known = new Map<string, Known>();
  readonly #heads: Hex[] = [ZERO_HASH];
  readonly #requests = new Set<string>();
  /** One hash over all outcomes, in order. */
  outcomes: Hex = ZERO_HASH;
  /** Every outcome that has to become public, in order, and what the register would say about it. */
  readonly recorded: ({ kind: "response" | "refund"; payment: Hex } & Outcome)[] = [];
  /** How many of these there were when two operators last let it go on. They agreed to all of them. */
  agreed = 0;
  readonly #mine = new Set<string>();
  readonly lost = new Map<Hex, Statement["lost"][number]>();
  readonly ignored = new Set<number>();
  /** By the payment's id. */
  readonly archived = new Map<string, "response" | "refund" | "void">();
  #hasArchive = false;

  /**
   * `pin` is the list to trust. A journal can have begun with an earlier one: each list names the one before it by its hash,
   * so the one to trust vouches for all of them, once it is here too. Until then, nothing in it can be relied on.
   */
  constructor(readonly pin: { version: number; hash: Hex }, readonly aside: Aside) {}
  #vouched = false;
  get untrusted(): string | null {
    return this.#vouched ? null : `the keepers do not have list ${this.pin.version} of the operators, which is the one to trust, so it has to be published first`;
  }

  get list(): OperatorList {
    const rule = this.rules.at(-1);
    if (!rule) throw new Error("this journal has no list of operators yet");
    return rule.list;
  }
  get place(): JournalPlace {
    return { deployment: this.list.deployment, chainId: this.list.chainId };
  }
  has = (request: string) => this.#requests.has(request);
  knows = (seq: number, head: Hex) => this.#heads[seq] === head;
  /** The register's name for a payment. */
  tag = (payment: string): Hex => tagOf(this.list.deployment, payment as Hex);
  get #operators() {
    return this.list.operators;
  }

  /** Why nothing can be recorded about this payment, or null. There is one outcome for each, and it is the first. */
  refusal(kind: "response" | "refund" | "unreadable", payment: string, body: string): string | null {
    const known = this.known.get(payment) ?? {};
    const lost = this.lost.get(this.tag(payment));
    const archived = this.archived.get(payment);
    if (kind === "unreadable") return !known.response ? "there is no response on record" : known.unreadable || known.refund ? "it was shown before" : null;
    if (known[kind]) return `there is another ${kind} on record`;
    if (known.refund) return "a refund is on record";
    if (known.response && !known.unreadable) return "a response is on record";
    // Only what is public already can be put back, and that is exact.
    if (lost && (lost.kind !== kind || lost.body !== contentHash(body)) && !(lost.kind === "response" && known.response)) return `the public register has another outcome, in entry ${lost.id}`;
    if (kind === "response" && archived) return "it was decided before there was a journal";
    if (kind === "refund" && archived && archived !== "refund") return `it was decided before there was a journal: ${archived}`;
    return null;
  }

  /** Why a bundle is not a response that the API proposed and the checker confirmed, in this journal, or null. */
  async bundleProblem(bundle: Bundle): Promise<string | null> {
    const problem = await bundleProblem(bundle, [this.list]);
    if (problem) return problem;
    const { proposal } = bundle;
    const lost = this.lost.get(this.tag(proposal.payment));
    if (lost?.kind === "response" && lost.body === contentHash(canonicalJson(bundle))) return null;
    if (proposal.epoch !== this.epoch) return "it was proposed before the journal was stopped, or for another one";
    return this.knows(proposal.seq, proposal.head) ? null : "it was proposed for another history";
  }

  async refundProblem({ approval, signatures, statement }: Agreed<RefundRecord>, at: number): Promise<string | null> {
    const parts = partsOf(statement?.key);
    const { terms } = this.list;
    if (approval?.action !== "record" || approval.target !== statement.key || approval.content !== contentHash(canonicalJson(statement))) return "something else was signed";
    const problem = await approvalProblem(approval, signatures, { current: this.list, at });
    if (problem) return problem;
    if (statement.epoch !== this.epoch || !this.knows(approval.seq, approval.head)) return "it was signed for another history";
    if (!parts || parts.payer !== statement.payer || parts.asset !== statement.asset || !vaultsOf(this.rules).includes(statement.vault as Address) || !/^[1-9]\d{0,77}$/.test(statement.amountUnits)) return "it does not return one payment to whoever made it";
    if (statement.wallet !== terms.refundWallet || statement.nonce !== refundNonce(this.list.deployment, statement.key)) return "it is for another wallet, or another authorization";
    return null;
  }

  async #reopenProblem({ approval, signatures, statement, checkerSignature }: Agreed<Statement> & { checkerSignature: Hex }, at: number): Promise<string | null> {
    if (!this.frozen) return "the journal was not stopped";
    if (approval?.action !== "reopen" || approval.target !== String(this.epoch) || approval.content !== contentHash(canonicalJson(statement))) return "something else was signed";
    const problem = await approvalProblem(approval, signatures, { current: this.list, at });
    if (problem) return problem;
    if (approval.seq !== this.seq || approval.head !== this.head || statement.epoch !== this.epoch || statement.outcomes !== this.outcomes) return "the journal is not what was signed";
    const message = { statement: approval.content, epoch: this.epoch, seq: this.seq, head: this.head, outcomes: this.outcomes };
    if (!this.list.terms.checker || (await journalSigner("Reopen", this.place, message, checkerSignature)) !== this.list.terms.checker) return "the checker did not sign it";
    if (!Array.isArray(statement.lost) || !Array.isArray(statement.ignored) || !statement.lost.every((l) => word.test(l.tag) && word.test(l.body) && Number.isSafeInteger(l.id) && (l.kind === "response" || l.kind === "refund")) || !statement.ignored.every(Number.isSafeInteger)) return "it cannot be read";
    return null;
  }

  async freezeProblem({ message, signature }: { message: Freeze; signature: Hex }): Promise<string | null> {
    const who = await journalSigner("Freeze", this.place, message, signature);
    if (!who || (who !== this.list.terms.checker && !this.#operators.some((o) => o.key === who && isActive(o, Date.now() / 1000)))) return "neither an operator nor the checker signed it";
    return message.epoch === this.epoch ? null : "it is about an earlier time";
  }

  /** The entry that would come next. */
  next(kind: JournalEntry["kind"], payment: string, request: string, body: string): JournalEntry {
    const entry = { seq: this.seq + 1, epoch: this.epoch, kind, payment, request, body };
    return { ...entry, head: journalHead(this.head, entry) };
  }

  /** Why the next entry cannot be believed, or null, and then it counts, unless this is only a question. */
  async follow(entry: JournalEntry, counts = true): Promise<string | null> {
    const { seq, kind, payment, request, body } = entry;
    if (seq !== this.seq + 1 || entry.epoch !== this.epoch || entry.head !== journalHead(this.head, entry)) return "it does not follow from the ones before";
    if (this.#requests.has(request)) return "this request was used before";
    let apply = (): void => {};
    try {
      if (!this.rules.length && kind !== "list") return "a journal starts with a list of operators";
      if (this.frozen && !["freeze", "reopen", "list"].includes(kind)) return "the journal was stopped";
      if (kind === "list") {
        const published = JSON.parse(body) as PublishedList;
        if (request !== `list ${contentHash(published.document)}`) return "it is about another list";
        let rule: Rule | string;
        if (this.rules.length) rule = await nextRule(this.rules, published);
        else {
          const list = parseList(published.document);
          const known = this.aside.wasList?.(list.version, contentHash(published.document));
          rule = known || (known === undefined && list.version <= this.pin.version) ? { list, since: 0 } : "it starts with another list than the one to trust";
          if (known) this.#vouched = true;
          if (typeof rule !== "string" && !list.terms.register) rule = "its first list names no keepers";
        }
        if (typeof rule === "string") return rule;
        const made = rule;
        const isPinned = made.list.version === this.pin.version;
        if (isPinned && contentHash(published.document) !== this.pin.hash) return "it has another list than the one to trust";
        apply = () => {
          this.rules.push(made);
          this.#vouched ||= isPinned;
        };
      } else if (kind === "archive") {
        const text = await this.aside.archive(body as Hex);
        if (this.#hasArchive || this.list.terms.archive !== body || text === null || contentHash(text) !== body) return "it is not the archive that the operators approved";
        const archive = parseArchive(text);
        if (archive.deployment !== this.list.deployment || archive.chainId !== this.list.chainId) return "it is the archive of another deployment";
        if (archive.decisions.some(([key]) => this.known.has(paymentId(key)))) return "the archive contradicts what is on record";
        apply = () => {
          this.#hasArchive = true;
          for (const [key, what] of archive.decisions) this.archived.set(paymentId(key), what);
        };
      } else if (kind === "response") {
        const bundle = JSON.parse(body) as Bundle;
        if (this.#needsArchive) return "the archive has to come first";
        if (canonicalJson(bundle) !== body || bundle.proposal.payment !== payment || bundle.proposal.request !== request) return "it is about something else";
        const problem = (await this.bundleProblem(bundle)) ?? this.refusal(kind, payment, body);
        if (problem) return problem;
        apply = () => void this.known.set(payment, { response: { entry, bundle } });
      } else if (kind === "refund") {
        const agreed = JSON.parse(body) as Agreed<RefundRecord>;
        if (this.#needsArchive) return "the archive has to come first";
        if (canonicalJson(agreed) !== body || paymentId(agreed.statement.key) !== payment || agreed.approval.requestId !== request) return "it is about something else";
        const problem = this.refusal(kind, payment, body) ?? (this.lost.get(this.tag(payment))?.body === contentHash(body) ? null : await this.refundProblem(agreed, agreed.approval.issuedAt));
        if (problem) return problem;
        apply = () => void this.known.set(payment, { ...this.known.get(payment), refund: entry });
      } else if (kind === "unreadable") {
        const shown = JSON.parse(body) as Unreadable;
        const response = this.known.get(payment)?.response;
        const sealed = await this.aside.sealed(payment);
        const problem = this.refusal(kind, payment, body);
        if (problem) return problem;
        if (canonicalJson(shown) !== body || paymentId(shown.key) !== payment || request !== `unreadable ${payment}` || !response || sealed === null || contentHash(sealed) !== response.bundle.proposal.cipher || !(await provesUnreadable(shown, response.bundle.proposal.content, sealed))) return "the text on record can be read, or this does not show that it cannot";
        apply = () => void this.known.set(payment, { ...this.known.get(payment), unreadable: true });
      } else if (kind === "freeze") {
        const why = JSON.parse(body) as { reason: string; message?: Freeze; signature?: Hex };
        // A keeper stops by itself as well. Stopping can never make anything count.
        apply = () => void (this.frozen = String(why.reason ?? why.message?.reason));
      } else if (kind === "reopen") {
        const agreed = JSON.parse(body) as Agreed<Statement> & { checkerSignature: Hex };
        if (canonicalJson(agreed) !== body || agreed.approval.requestId !== request) return "it is about something else";
        const problem = await this.#reopenProblem(agreed, agreed.approval.issuedAt);
        if (problem) return problem;
        apply = () => {
          this.frozen = null;
          this.epoch++;
          this.agreed = this.recorded.length;
          for (const lost of agreed.statement.lost) this.lost.set(lost.tag, lost);
          for (const id of agreed.statement.ignored) this.ignored.add(id);
        };
      } else return `nothing is known about ${String(kind)}`;
    } catch (error) {
      return `it cannot be read: ${(error as Error).message}`;
    }
    if (!counts) return null;
    apply();
    [this.seq, this.head] = [seq, entry.head];
    this.#heads.push(entry.head);
    this.#requests.add(request);
    if (kind === "response" || kind === "refund" || kind === "unreadable") {
      const hash = contentHash(body);
      this.outcomes = contentHash([this.outcomes, seq, payment, kind, hash].join(" "));
      if (kind !== "unreadable") {
        this.recorded.push({ kind, payment: payment as Hex, tag: this.tag(payment), body: hash });
        this.#mine.add(`${kind} ${this.tag(payment)} ${hash}`);
      }
    }
    return null;
  }

  get #needsArchive(): boolean {
    return this.list.terms.archive !== undefined && !this.#hasArchive;
  }

  /** What the register has and this journal has not, and what nobody can explain. The first entry about a payment counts. */
  compare(entries: readonly RegisterEntry[]): { lost: Statement["lost"]; unexplained: number[] } {
    const lost: Statement["lost"] = [];
    const unexplained: number[] = [];
    for (const { id, kind, outcomes } of entries) {
      if (!kind) {
        if (!this.ignored.has(id)) unexplained.push(id);
        continue;
      }
      for (const { tag, body } of outcomes) {
        const known = this.lost.get(tag);
        if (this.#mine.has(`${kind} ${tag} ${body}`) || (known && (known.id < id || (known.kind === kind && known.body === body)))) continue;
        if (!lost.some((l) => l.tag === tag)) lost.push({ id, kind, tag, body });
      }
    }
    return { lost, unexplained };
  }
}

/** Why the API and the checker did not both sign this, with keys that one of these lists names, or null. */
export async function bundleProblem({ key, proposal, apiSignature, confirmation, checkerSignature }: Bundle, lists: readonly OperatorList[]): Promise<string | null> {
  let problem = "the operators have named no keepers";
  if (!isMessage("Proposal", proposal) || !isMessage("Confirmation", confirmation) || !partsOf(key)) return "it cannot be read";
  if (paymentId(key) !== proposal.payment || proposal.expiresAt <= proposal.issuedAt || proposal.expiresAt - proposal.issuedAt > MAX_PROPOSAL_SECONDS) return "the proposal is not in order";
  for (const list of lists) {
    const { register, checker } = list.terms;
    if (!register || !checker) continue;
    const { payment, content, epoch, expiresAt } = proposal;
    if (confirmation.proposal !== proposalHash({ deployment: list.deployment, chainId: list.chainId }, proposal) || confirmation.payment !== payment || confirmation.content !== content || confirmation.epoch !== epoch || confirmation.expiresAt !== expiresAt) problem = "the checker confirmed something else than the API proposed";
    else if ((await journalSigner("Proposal", list, proposal, apiSignature)) !== register.api) problem = "the API did not propose it";
    else if ((await journalSigner("Confirmation", list, confirmation, checkerSignature)) !== checker) problem = "the checker did not confirm it";
    else return null;
  }
  return problem;
}
/** Whether it can still be recorded for the first time. */
export const isTimely = ({ issuedAt, expiresAt }: Proposal, now = Date.now() / 1000) => issuedAt <= now + SKEW && expiresAt > now;

// ------------------------------------------------------------------------------------------ what the payer checks

/** What comes with a response to a paid call, and shows that it counts. */
export interface Release {
  bundle: Bundle;
  receipt: Receipt;
  /** Of both keepers, in the order of the operators' list. */
  signatures: [Hex, Hex];
  /** The transaction that put it into the public register. */
  register: { id: number; transaction: Hex };
}
export type ReleasedEnvelope = CanonicalEnvelope & { release?: Release };
export type PaidCheck =
  /** `expired`: genuine and paid for, and too old to act on. */
  | { status: "valid"; expired: boolean; payment: { payer: Address; amount: bigint; vault: Address; transaction: Hex; blockNumber: bigint }; registerEntry: number }
  /** Everything is signed as it should be. That it was paid for, and is public, could not be looked up. So do not rely on it. */
  | { status: "payment not verified"; reason: string }
  | { status: "invalid"; reason: string };

/**
 * Whether this answers a call that was paid for. `rules` come from `followLists` and a list that you were told to trust,
 * and `client` is your own provider of the chain. Nothing that the response says about itself decides what is checked.
 */
export async function verifyPaidResponse(response: unknown, { rules, client, payer, endpoint, transaction, now = new Date() }: {
  rules: readonly Rule[];
  client?: Reader | null;
  /** If set, it has to be the payment of this wallet, or the answer of this endpoint. */
  payer?: string;
  endpoint?: string;
  /** Where the payment is, if a reorganization moved it. This is where to look, and proves nothing. */
  transaction?: string | null;
  now?: Date;
}): Promise<PaidCheck> {
  const invalid = (reason: string) => ({ status: "invalid", reason }) as const;
  if (typeof response !== "object" || response === null) return invalid("this is not a response");
  const { release, ...envelope } = response as ReleasedEnvelope;
  const { schemaVersion, attestation } = envelope as Partial<CanonicalEnvelope>;
  if (schemaVersion !== SCHEMA_VERSION) return invalid("this is not a response of the kind that paid calls get");
  if (!attestation?.paymentAuthorizationNonce || !attestation.paymentTransactionHash) return invalid("this response says that nobody paid for it");
  if (!release) return invalid("the keepers have not recorded this response");
  try {
    const { bundle, receipt, signatures, register } = release;
    // Keys change. Which ones count follows from when it became public, and the chain says when that was.
    const all = rules.map(({ list }) => list).filter((list) => list.terms.register);
    let lists = all;
    let problem: string | null = "the operators have named no keepers";
    let expired = false;
    const signed = async (list: OperatorList) => {
      const { register: named } = list.terms;
      const checked = await checkAttestation(envelope, named!.api, { now, expectedChainId: list.chainId });
      if (!checked.valid) return checked.reason;
      expired = checked.expired;
      const { proposal, key } = bundle;
      if (proposal.content !== contentHash(canonicalJson(envelope)) || proposal.endpoint !== (envelope as CanonicalEnvelope).endpoint) return "another text was recorded";
      if (partsOf(key)?.nonce !== attestation.paymentAuthorizationNonce) return "it names another payment than was recorded";
      const wrong = await bundleProblem(bundle, [list]);
      if (wrong) return wrong;
      if (receipt.kind !== "response" || receipt.payment !== proposal.payment || receipt.body !== contentHash(canonicalJson(bundle)) || receipt.epoch < proposal.epoch) return "the keepers recorded something else";
      if (signatures.length !== 2) return "both keepers have to sign";
      for (const [i, keeper] of named!.keepers.entries()) if ((await journalSigner("Receipt", list, receipt, signatures[i])) !== keeper) return `keeper ${i + 1} did not sign it`;
      return null;
    };
    const check = async () => {
      const good: OperatorList[] = [];
      for (const list of lists) (problem = await signed(list)) === null && good.push(list);
      lists = good;
      return good.length ? null : (problem ?? "nobody signed it");
    };
    const wrong = await check();
    if (wrong) return invalid(wrong);
    const { key, proposal } = bundle;
    const from = partsOf(key)!.payer;
    if (payer !== undefined && !isAddressEqual(from, payer as Address)) return invalid("somebody else paid for it");
    if (endpoint !== undefined && endpoint !== proposal.endpoint) return invalid(`it is an answer of ${proposal.endpoint}`);
    if (!client) return { status: "payment not verified", reason: "there is no connection to the chain" };
    let found: PaymentFinding;
    try {
      found = await findPayment(client, key, rules, { endpoint: proposal.endpoint, hint: (transaction ?? attestation.paymentTransactionHash) as Hex });
      if (!found.paid) return found.waits ? { status: "payment not verified", reason: found.why } : invalid(found.why);
      const contract = lists[0]!.terms.register!.contract;
      const [receiptOf, call] = await Promise.all([client.getTransactionReceipt({ hash: register.transaction }), client.getTransaction({ hash: register.transaction })]);
      const event = parseEventLogs({ abi: registerAbi, eventName: "CheckpointCommitted", logs: receiptOf.logs }).find((log) => isAddressEqual(log.address, contract) && Number(log.args.id) === register.id);
      if (receiptOf.status !== "success" || !event || !call.to || !isAddressEqual(call.to, contract)) return invalid("the public register does not have it");
      const time = Number((await client.getBlock({ blockNumber: receiptOf.blockNumber })).timestamp);
      if (!inForce(rules, time).some((list) => lists.includes(list) && isAddressEqual(list.terms.register!.publisher, event.args.committer))) return invalid("nobody with a key that counted then put it into the public register");
      const tag = tagOf(lists[0]!.deployment, proposal.payment);
      const about = readRegisterCall(call.input, event.args.root, Number(event.args.leafCount));
      if (about?.kind !== "response" || !about.outcomes.some((o) => o.tag === tag && o.body === receipt.body)) return invalid("the public register has something else");
      const refunded = await client.readContract({ address: contract, abi: registerAbi, functionName: "checkpointIdOfRoot", args: [refundRoot(tag)] });
      if (refunded !== 0n && refunded < BigInt(register.id)) return invalid("the payment was refunded before this response became public");
    } catch (error) {
      return { status: "payment not verified", reason: `the chain could not be asked: ${(error as Error).name}` };
    }
    return { status: "valid", expired, payment: { payer: getAddress(from), amount: found.amount, vault: found.vault, transaction: found.transaction, blockNumber: found.blockNumber }, registerEntry: register.id };
  } catch {
    return invalid("what came with it cannot be read");
  }
}

// ---------------------------------------------------------------------------------------------- asking a keeper

export interface KeeperState extends JournalPlace {
  /** Why it signs nothing yet, although nobody stopped it. */
  waits: string | null;
  /** 1 or 2. */
  number: number;
  seq: number;
  head: Hex;
  epoch: number;
  frozen: string | null;
  outcomes: Hex;
  listHash: Hex;
}
export type KeeperAnswer<T> = { ok: true } & T | { ok: false; waits: boolean; why: string };
export interface Recorded {
  bundle: Bundle;
  receipt: Receipt;
  signature: Hex;
  register: { id: number; transaction: Hex } | null;
}
export interface KeeperClient {
  state(): Promise<KeeperState>;
  /** Everything after an entry, at most 500 at a time. */
  entries(after: number): Promise<JournalEntry[]>;
  /** The encrypted text of a response, for the payer. */
  text(payment: Hex): Promise<string | null>;
  archive(hash: Hex): Promise<string | null>;
  /** The response on record, with this keeper's signature. The second keeper first takes over what the first one has. */
  recorded(payment: Hex): Promise<KeeperAnswer<Recorded>>;
  respond(bundle: Bundle, sealed: string): Promise<KeeperAnswer<Recorded>>;
  lists(): Promise<PublishedList[]>;
  list(list: PublishedList): Promise<KeeperAnswer<object>>;
  refund(agreed: Agreed<RefundRecord>): Promise<KeeperAnswer<object>>;
  unreadable(shown: Unreadable): Promise<KeeperAnswer<object>>;
  freeze(freeze: { message: Freeze; signature: Hex }): Promise<KeeperAnswer<object>>;
  checkpoint(checkpoint: { message: Checkpoint; signature: Hex }): Promise<KeeperAnswer<object>>;
  reopen(agreed: Agreed<Statement> & { checkerSignature: Hex }): Promise<KeeperAnswer<object>>;
  refundReceipt(payment: Hex): Promise<KeeperAnswer<{ receipt: Receipt; signature: Hex; register: { id: number; transaction: Hex } | null }>>;
}
/** Asks over HTTP. Nothing that comes back is believed because of where it came from. */
export function keeperClient(url: string, { timeoutMs = 20_000 }: { timeoutMs?: number } = {}): KeeperClient {
  const ask = async (path: string, body?: unknown): Promise<any> => {
    const answer = await fetch(`${url.replace(/\/$/, "")}${path}`, { redirect: "error", signal: AbortSignal.timeout(timeoutMs), ...(body !== undefined && { method: "POST", body: canonicalJson(body), headers: { "content-type": "application/json" } }) });
    if (!answer.ok) throw new Error(`the keeper answered ${answer.status}`);
    return answer.json();
  };
  const change = (path: string) => async (body: unknown) => {
    try {
      return await ask(path, body);
    } catch (error) {
      return { ok: false, waits: true, why: `a keeper cannot be reached: ${(error as Error).message}` };
    }
  };
  return {
    state: () => ask("/state"), entries: (after) => ask(`/entries?after=${after}`), text: async (payment) => (await ask(`/text/${payment}`)).sealed, archive: async (hash) => (await ask(`/archive/${hash}`)).text,
    lists: () => ask("/lists"), recorded: (payment) => change("/recorded")({ payment }), respond: (bundle, sealed) => change("/response")({ bundle, sealed }), list: change("/list"), refund: change("/refund"), unreadable: change("/unreadable"),
    freeze: change("/freeze"), checkpoint: change("/checkpoint"), reopen: change("/reopen"), refundReceipt: (payment) => change("/refund-receipt")({ payment }),
  } as KeeperClient;
}
/** Reads and checks a whole journal, with nothing but the list to trust. */
export async function readJournal(keeper: KeeperClient, pin: { version: number; hash: Hex }): Promise<{ journal: Journal; state: KeeperState }> {
  const journal = new Journal(pin, { sealed: (payment) => keeper.text(payment as Hex), archive: (hash) => keeper.archive(hash) });
  const state = await keeper.state();
  while (journal.seq < state.seq) {
    const entries = await keeper.entries(journal.seq);
    if (!entries.length) throw new Error("the keeper does not show its whole journal");
    for (const entry of entries) {
      if (journal.seq === state.seq) break;
      const problem = await journal.follow(entry);
      if (problem) throw new Error(`entry ${entry.seq} of the journal cannot be believed: ${problem}`);
    }
  }
  if (journal.untrusted) throw new Error(journal.untrusted);
  if (journal.head !== state.head || !!journal.frozen !== !!state.frozen) throw new Error("the keeper says something else than its journal");
  return { journal, state };
}
/** The payer's own way to the text of a paid response, without the API. Either keeper has it. */
export async function recoverResponse(keeper: KeeperClient, { key, secret }: { key: string; secret: Hex }, other: KeeperClient): Promise<ReleasedEnvelope> {
  const payment = paymentId(key);
  const [first, second, sealed] = [await keeper.recorded(payment), await other.recorded(payment), await keeper.text(payment)];
  if (!first.ok || !second.ok || !sealed) throw new Error(`the keepers have no response for this payment${!first.ok ? `: ${first.why}` : !second.ok ? `: ${second.why}` : ""}`);
  const register = first.register ?? second.register;
  if (!register) throw new Error("the response is not in the public register yet. Ask again in a moment");
  const envelope = JSON.parse(await openText(sealed, secret, payment)) as CanonicalEnvelope;
  // The first keeper's signature comes first, whichever of them was asked first.
  const signatures: Release["signatures"] = (await keeper.state()).number === 1 ? [first.signature, second.signature] : [second.signature, first.signature];
  return { ...envelope, release: { bundle: first.bundle, receipt: first.receipt, signatures, register } };
}
