import { type Address, type Hex, hashTypedData, isAddress, recoverTypedDataAddress, sha256, toBytes } from "viem";
import { z } from "zod";
import { canonicalJson } from "./json.js";

/**
 * Who may act for CANON, on what, and how that is proved. An operator approves with a key of their own, and anyone who
 * has the list of operators can check the approval later, without a database and without trusting a server.
 *
 * What this proves: two keys on the list signed exactly this. What it cannot prove: that two different people did.
 */

export const LIST_FORMAT = "CANON operators/1";
export const [HOUR, DAY] = [3_600, 86_400];
/** Both signatures have to be used within this time. */
export const MAX_APPROVAL_SECONDS = HOUR;
/** What a new key has to wait before it counts, so that the others can object. */
export const ENROLMENT_WAIT = DAY;
export const RECOVERY_WAIT = 3 * DAY;
/** Every statement about a person or a provider is made anew this often. */
export const MAX_VALIDITY = 90 * DAY;
/** Clocks may differ by this much. */
const SKEW = 60;
export const ZERO_HASH: Hex = `0x${"0".repeat(64)}`;

/** What two operators can approve, and what is signed only to start or recover their list. The last two are for the keepers. */
export const ACTIONS = ["confirm", "release", "refund", "close", "void", "resume", "import", "disprove", "list", "start", "recover", "record", "reopen"] as const;
export type Action = (typeof ACTIONS)[number];
/** These need the history to be exactly the one that was signed. */
export const EXACT_ACTIONS: readonly string[] = ["resume", "import", "list", "start", "recover"];

const text = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._@:/-]{0,199}$/);
const address = z.string().regex(/^0x[0-9a-f]{40}$/, "an address in small letters").refine((v) => isAddress(v)).transform((v) => v as Address);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/).transform((v) => v as Hex);
const whole = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const units = z.string().regex(/^(0|[1-9]\d{0,30})$/);
/** The one form of a 65-byte signature that is accepted, so that nobody can make a second one out of it. */
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
export const isPlainSignature = (signature: unknown): signature is Hex =>
  typeof signature === "string" && /^0x[0-9a-f]{128}(1b|1c)$/.test(signature) && BigInt(`0x${signature.slice(66, 130)}`) <= HALF_N;

const operator = z.strictObject({
  /** Stands for one human being. The enrolment officer is the one who knows who it is. */
  person: text,
  /** Their login to the witness. */
  login: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
  key: address,
  /** From when this key counts, and until when, in seconds. */
  from: whole,
  until: whole,
  /** Shows that the key was theirs when they enrolled: they signed the officer's random number on their own device. */
  challenge: hash,
  enrolledAt: whole,
  proof: z.string().refine(isPlainSignature).transform((v) => v as Hex),
});
export type Operator = z.infer<typeof operator>;

/** What one operator lost the right to do, and the last entry of the history at which their approvals are trusted. */
const revocation = z.strictObject({ person: text, key: address, seq: whole, head: hash, version: whole });
export type Revocation = z.infer<typeof revocation>;

const list = z.strictObject({
  format: z.literal(LIST_FORMAT),
  deployment: text,
  chainId: whole,
  version: whole.min(1),
  /** Hash of the list before this one. */
  previous: hash.nullable(),
  operators: z.array(operator).min(2).max(20),
  /** Every one there ever was. */
  revoked: z.array(revocation).max(1_000),
  /** Three others, who can replace the operators together, and can do nothing else. */
  recovery: z.strictObject({ officer: address, witnessOwner: address, deployer: address }),
  /** What CANON may be paid with, and what for. */
  terms: z.strictObject({
    vaults: z.array(address).min(1).max(50),
    assets: z.array(address).min(1).max(10),
    refundWallet: address.nullable(),
    checker: address.nullable(),
    /** The key with which the API signs what it adds to the history. From this list on nothing by the API counts without it. */
    historyKey: address.optional(),
    /** The full price of each endpoint in units, and what the holders of each tier are let off, in hundredths of a percent. */
    prices: z.record(z.string().regex(/^\/v1\/[a-z/]+$/), units),
    discountsBps: z.array(whole.max(10_000)).length(4),
    /**
     * Where the outcome of each payment is recorded and made public. From this list on, a response to a paid call counts
     * only with the signatures of `api`, of the checker and of both keepers, and once `publisher` put it into `contract`.
     */
    register: z.strictObject({
      contract: address,
      /** The block in which the contract was made, which is where reading starts. */
      since: whole,
      publisher: address,
      keepers: z.tuple([address, address]),
      api: address,
      /** Signs what nobody paid for. */
      free: address,
    }).optional(),
    /** Hash of the archive: every response and decision from before there was a journal. It is fixed for good. */
    archive: hash.optional(),
  }),
  /**
   * What is known about how independent the providers of the chain are. 0: nothing. 1: by their written answers. 2: one
   * of them is a node of CANON's own, with a source of its own. `record` is the hash of those answers.
   */
  rpc: z.strictObject({
    providers: z.array(z.strictObject({ company: text, hosts: z.array(z.string().regex(/^[a-z0-9.-]+(:\d+)?$/)).min(1).max(20) })).max(20),
    level: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    until: whole,
    record: hash.nullable(),
  }),
});
export type OperatorList = z.infer<typeof list>;

export const listText = (value: OperatorList): string => canonicalJson(value);
/** SHA-256, because the witness computes it as well. */
export const contentHash = (content: string): Hex => sha256(toBytes(content));

/** Reads a list exactly as it was hashed. Throws if there is more in it, or if it is written in another way. */
export function parseList(content: string): OperatorList {
  const parsed = list.safeParse(JSON.parse(content));
  if (!parsed.success) throw new Error(`This is not a list of operators: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  if (listText(parsed.data) !== content) throw new Error("This list is not in the canonical form that its hash is made of");
  return parsed.data;
}

/** Everything that an approval is about. Both operators sign the same one. */
export interface Approval {
  deployment: string;
  chainId: number;
  action: string;
  target: string;
  /** Hash of what else was agreed to: records, a list, or the evidence for a refund. */
  content: Hex;
  /** The history that the operators looked at. */
  seq: number;
  head: Hex;
  listVersion: number;
  listHash: Hex;
  /** Random. It can be used once. */
  requestId: Hex;
  issuedAt: number;
  expiresAt: number;
}

const shape = z.strictObject({
  deployment: z.string(), chainId: whole, action: z.string(), target: z.string(), content: hash, seq: whole, head: hash, listVersion: whole, listHash: hash, requestId: hash, issuedAt: whole, expiresAt: whole,
});

const domain = (chainId: number) => ({ name: "CANON operators", version: "1", chainId }) as const;
export const APPROVAL_TYPES = {
  Approval: [
    { name: "deployment", type: "string" }, { name: "action", type: "string" }, { name: "target", type: "string" }, { name: "content", type: "bytes32" },
    { name: "seq", type: "uint256" }, { name: "head", type: "bytes32" }, { name: "listVersion", type: "uint256" }, { name: "listHash", type: "bytes32" },
    { name: "requestId", type: "bytes32" }, { name: "issuedAt", type: "uint256" }, { name: "expiresAt", type: "uint256" },
  ],
} as const;
export function approvalTypedData({ chainId, seq, listVersion, issuedAt, expiresAt, ...rest }: Approval) {
  return { domain: domain(chainId), types: APPROVAL_TYPES, primaryType: "Approval", message: { ...rest, seq: BigInt(seq), listVersion: BigInt(listVersion), issuedAt: BigInt(issuedAt), expiresAt: BigInt(expiresAt) } } as const;
}
/** What a device shows if it cannot show the fields. Compare it with one computed on another machine. */
export const approvalDigest = (approval: Approval): Hex => hashTypedData(approvalTypedData(approval));

const ENROLMENT_TYPES = {
  Enrolment: [
    { name: "deployment", type: "string" }, { name: "person", type: "string" }, { name: "login", type: "string" },
    { name: "key", type: "address" }, { name: "challenge", type: "bytes32" }, { name: "enrolledAt", type: "uint256" },
  ],
} as const;
export function enrolmentTypedData(deployment: string, chainId: number, { person, login, key, challenge, enrolledAt }: Pick<Operator, "person" | "login" | "key" | "challenge" | "enrolledAt">) {
  return { domain: domain(chainId), types: ENROLMENT_TYPES, primaryType: "Enrolment", message: { deployment, person, login, key, challenge, enrolledAt: BigInt(enrolledAt) } } as const;
}

/** The address that made a signature, or null for anything that is not a plain one. */
export async function signerOf(typed: Parameters<typeof recoverTypedDataAddress>[0] | object, signature: unknown): Promise<Address | null> {
  if (!isPlainSignature(signature)) return null;
  return recoverTypedDataAddress({ ...typed, signature } as never).then((a) => a.toLowerCase() as Address, () => null);
}

const RECOVERY_ROLES = ["deployer", "officer", "witnessOwner"] as const;
/** Persons who count as unable to approve, for as long as the list in question is the newest. */
export type Suspended = ReadonlySet<string>;

export const isActive = ({ person, from, until }: Operator, at: number, suspended: Suspended = new Set()) => at >= from && at < until && !suspended.has(person);

/**
 * Why an approval does not count, or null if it does. `current` is the list that ruled when it was used, at the time
 * `at`. For the first list, `current` is null and `content` is that list.
 */
export async function approvalProblem(approval: Approval, signatures: Record<string, string>, { current, at, suspended = new Set(), first }: { current: OperatorList | null; at: number; suspended?: Suspended; first?: OperatorList }): Promise<string | null> {
  if (!shape.safeParse(approval).success) return "it cannot be read";
  if (!(ACTIONS as readonly string[]).includes(approval.action)) return `nothing is known about the action ${approval.action}`;
  const { issuedAt, expiresAt } = approval;
  if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_APPROVAL_SECONDS) return "it is valid for more than an hour";
  if (at > expiresAt) return "it had expired";
  if (at < issuedAt - SKEW) return "it is from the future";
  if ((approval.action === "start") !== (current === null)) return "only the first list can start the operators";
  const names = Object.keys(signatures).sort();
  const keys = new Map<string, Address>();
  if (current === null) {
    if (!first || contentHash(listText(first)) !== approval.content || first.deployment !== approval.deployment || first.chainId !== approval.chainId) return "it is about another first list";
    if (approval.listVersion !== 0 || approval.listHash !== ZERO_HASH) return "it names a list, and there was none";
    if (names.join() !== first.operators.map(({ person }) => person).sort().join()) return "everyone on the first list has to sign it";
    for (const o of first.operators) keys.set(o.person, o.key);
  } else {
    if (approval.deployment !== current.deployment || approval.chainId !== current.chainId) return "it was made for another deployment or chain";
    if (approval.listVersion !== current.version || approval.listHash !== contentHash(listText(current))) return "it names another list of operators";
    if (approval.action === "recover") {
      if (names.join() !== RECOVERY_ROLES.join()) return "a recovery needs the officer, the witness's owner and the deployer";
      for (const role of RECOVERY_ROLES) keys.set(role, current.recovery[role]);
    } else {
      if (names.length !== 2) return "it takes exactly two persons";
      for (const name of names) {
        const who = current.operators.find(({ person }) => person === name);
        if (!who) return `${name} is not on the list`;
        if (!isActive(who, at, suspended)) return `${name} cannot approve anything at this time`;
        keys.set(name, who.key);
      }
    }
  }
  if (new Set(keys.values()).size !== names.length) return "one key counts for one person";
  const typed = approvalTypedData(approval);
  for (const [name, key] of keys) if ((await signerOf(typed, signatures[name])) !== key) return `the signature of ${name} is not valid`;
  return null;
}

const distinct = (values: string[]) => new Set(values).size === values.length;
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** Why one list cannot follow another, whoever signed it, or null. `issuedAt` is from the approval. */
export async function listProblem(next: OperatorList, previous: OperatorList | null, how: "start" | "list" | "recover", issuedAt: number): Promise<string | null> {
  const { operators, revoked, recovery, terms, rpc } = next;
  if ((how === "start") !== (previous === null)) return "only the first list has none before it";
  for (const field of ["person", "login", "key"] as const) if (!distinct(operators.map((o) => o[field]))) return `two operators have the same ${field}`;
  const others = Object.values(recovery);
  if (!distinct([...others, ...operators.map(({ key }) => key), ...(terms.checker ? [terms.checker] : []), ...(terms.historyKey ? [terms.historyKey] : []), ...(terms.register ? [terms.register.publisher, terms.register.api, terms.register.free, ...terms.register.keepers] : [])])) return "one key has two roles";
  if (operators.some(({ key }) => revoked.some((r) => r.key === key))) return "a key that was revoked cannot come back";
  if (!distinct(revoked.map(({ key }) => key))) return "one key is revoked twice";
  for (const o of operators) {
    if (o.until <= o.from) return `the time of ${o.person} ends before it begins`;
    if (o.until > Math.max(issuedAt, o.from) + MAX_VALIDITY) return `${o.person} would count for more than 90 days`;
    if (o.enrolledAt > issuedAt + SKEW || (await signerOf(enrolmentTypedData(next.deployment, next.chainId, o), o.proof)) !== o.key) return `${o.person} has not shown that the key is theirs`;
  }
  if (rpc.until > issuedAt + MAX_VALIDITY) return "what is known about the providers would count for more than 90 days";
  if (rpc.level > 0 && (rpc.record === null || rpc.providers.length < 2)) return "independence needs a record, and two companies";
  if (!distinct(rpc.providers.map(({ company }) => company)) || !distinct(rpc.providers.flatMap(({ hosts }) => hosts))) return "a company or a host is listed twice";
  if (!previous) {
    if (next.version !== 1 || next.previous !== null || revoked.length) return "the first list has version 1, and nothing before it";
    return operators.length < 3 ? "it takes three operators to start" : null;
  }
  if (next.version !== previous.version + 1 || next.previous !== contentHash(listText(previous))) return "it does not follow the newest list";
  if (next.deployment !== previous.deployment || next.chainId !== previous.chainId) return "it is for another deployment or chain";
  if (previous.terms.historyKey && !terms.historyKey) return "the API has to go on signing its history";
  if (previous.terms.register && (terms.register?.contract !== previous.terms.register.contract || terms.register.since !== previous.terms.register.since)) return "the public register cannot be left or replaced, because it is what shows that something was lost";
  if (previous.terms.register && terms.archive !== previous.terms.archive) return "the archive is fixed since there are keepers";
  if (!same(revoked.slice(0, previous.revoked.length), previous.revoked)) return "a revocation cannot be changed";
  const now = revoked.slice(previous.revoked.length);
  for (const r of now) if (r.version !== next.version || !previous.operators.some((o) => o.key === r.key && o.person === r.person)) return `${r.person} cannot be revoked by this list`;
  const wait = how === "recover" ? RECOVERY_WAIT : ENROLMENT_WAIT;
  for (const before of previous.operators) {
    const after = operators.find(({ key }) => key === before.key);
    if (!after && !now.some(({ key }) => key === before.key)) return `${before.person} is gone, and was not revoked`;
    if (after && !same({ ...after, until: 0 }, { ...before, until: 0 })) return `only the time of ${before.person} can be extended`;
  }
  for (const o of operators) if (!previous.operators.some(({ key }) => key === o.key) && o.from < issuedAt + wait) return `${o.person} is new, and has to wait ${wait / HOUR} hours`;
  // A recovery puts back people who can act. What CANON may do is not theirs to change.
  if (how === "recover" && !(same(terms, previous.terms) && same(rpc, previous.rpc) && same(recovery, previous.recovery))) return "a recovery can change nothing but the operators";
  return null;
}

/** What may be done on the word of the providers. See `rpc` above. */
export const rpcLevel = ({ rpc }: OperatorList, at: number): 0 | 1 | 2 => (at < rpc.until ? rpc.level : 0);
/** The company that serves a host, by the list. */
export const companyOf = ({ rpc }: OperatorList, url: string): string | null => {
  const { host, hostname } = new URL(url);
  return rpc.providers.find(({ hosts }) => hosts.includes(host) || hosts.includes(hostname))?.company ?? null;
};
/** Every price that a payer can be asked for: the full one, and what each tier pays. */
export const allowedPrices = ({ terms }: OperatorList, endpoint: string): bigint[] => {
  const full = Object.hasOwn(terms.prices, endpoint) ? BigInt(terms.prices[endpoint] as string) : null;
  return full === null ? [] : [...new Set([full, ...terms.discountsBps.map((bps) => discounted(full, bps))])];
};
/** Rounded up, so that a discount never makes a payment smaller than was agreed. */
export const discounted = (price: bigint, bps: number): bigint => (price * BigInt(10_000 - bps) + 9_999n) / 10_000n;
