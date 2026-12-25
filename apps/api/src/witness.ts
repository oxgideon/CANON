import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { CanonError, type OperatorList, signerOf } from "@canon/core";
import type { FastifyBaseLogger } from "fastify";
import type { Client } from "pg";
import type { Address, Hex, LocalAccount } from "viem";
import { type Also, OperatorSession, Operators, Past, type Pin, type SignedEntry, checkOperators, isSigned, readLists, readSigned } from "./authority.js";
import type { Store, WitnessEntry } from "./db/store.js";
import type { Evidence } from "./late.js";

export type Decision = "response" | "refund" | "void";
export interface Standing {
  decision: Decision | null;
  /** Hash of the one response, if that was decided. */
  contentHash: string | null;
  /** Why operators have to look at it first. `closed`: they did, and gave up the response, so only a refund is left. */
  held: string | null;
}
export interface Registration {
  key: string;
  validBefore: number;
  payer: string;
  asset: string;
  payTo: string;
  amountUnits: string;
}

/** Decides, once and for good, what became of each payment. */
export interface Decider {
  /** What a payment has to name to be taken now. */
  identity(): Promise<{ id: string; epoch: string }>;
  /** Throws, before anyone is charged, unless decisions can be made. */
  ready(): Promise<void>;
  /**
   * Records a payment before anyone could charge it, and says what is already known about it. Only one that names the
   * current epoch may be new. Null if it is neither new nor known.
   */
  register(payment: Registration, isNew: boolean): Promise<Standing | null>;
  /**
   * Records a payment that was never registered, and that a finalized block has. It is held until operators release it.
   * Refuses evidence that contradicts what is on record.
   */
  registerLate(payment: Registration, evidence: Evidence): Promise<Standing | null>;
  /** The first decision stands. Returns whatever that is, or null if the payment was never registered. */
  decide(payment: Registration, decision: Decision, contentHash: string | null): Promise<Standing | null>;
  correct(key: string, transactionHash: string, hash: string): Promise<{ transactionHash: string; hash: string }>;
  /** Whether anything final may rest on what the providers of the chain say. */
  trustsChain(): boolean;
  start(): void;
  close(): Promise<void>;
}

/** For development: the primary database alone decides, so restoring it can undo a decision. Production refuses this. */
export class PrimaryDecider implements Decider {
  #identity: Promise<{ id: string; epoch: string }> | null = null;
  #used: Promise<boolean> | null = null;
  constructor(readonly store: Store) {}
  identity(): Promise<{ id: string; epoch: string }> {
    this.#identity ??= this.store.deployment();
    this.#identity.catch(() => (this.#identity = null));
    return this.#identity;
  }
  async ready(): Promise<void> {
    this.#used ??= this.store.usedWitness();
    this.#used.catch(() => (this.#used = null));
    if (await this.#used) throw new CanonError("UPSTREAM_UNAVAILABLE", "This database was used with a witness, and WITNESS_DATABASE_URL is not set");
  }
  async register(): Promise<Standing> {
    await this.ready();
    return { decision: null, contentHash: null, held: null };
  }
  /** Never needed: here every payment counts as registered. */
  registerLate = () => this.register();
  async decide(_: Registration, decision: Decision, contentHash: string | null): Promise<Standing> {
    await this.ready();
    return { decision, contentHash, held: null };
  }
  correct = async (_: string, transactionHash: string, hash: string) => ({ transactionHash, hash });
  trustsChain = () => true;
  start(): void {}
  async close(): Promise<void> {}
}

/** The three times that matter, in milliseconds. The lease itself is 10 seconds, and is set by the witness. */
const [BEAT_MS, CALL_MS, QUERY_MS] = [3_000, 5_000, 6_000];
/** A larger step in a clock means that this process, or its whole machine, was stopped or went back to a saved copy. */
const MAX_JUMP_MS = 10_000;
/** How long clients have to use the terms of a 402 response. */
export const PAYMENT_TIMEOUT_SECONDS = 120;
/** The API, the witness and the chain may differ by this much. The 960 seconds in quarantine() allow for it twice. */
export const MAX_SKEW_MS = 30_000;
const PAGE = 5_000;
/** The version of the witness's database that this software was made for: see witness-schema.ts. */
export const WITNESS_VERSION = 6;
const termsOf = ({ payer, asset, payTo, amountUnits }: Registration) => [payer, asset, payTo, amountUnits].join(",").toLowerCase();
export const GENESIS = "0".repeat(64);

export const nextHead = (head: string, { seq, kind, key, data }: Pick<WitnessEntry, "seq" | "kind" | "key" | "data">) =>
  createHash("sha256").update([head, seq, kind, key, data].join("\n")).digest("hex");

/** The witness's side of a comparison, `PAGE` entries at a time. */
type ReadEntries = (after: number) => Promise<WitnessEntry[]>;
export const readEntries = (query: (text: string, values: unknown[]) => Promise<{ rows: unknown[] }>): ReadEntries => async (after) =>
  (await query("SELECT * FROM canon_witness.entries($1, $2)", [after, PAGE])).rows.map((row) => ({ ...(row as WitnessEntry), seq: Number((row as WitnessEntry).seq) }));

/**
 * Every entry of our copy has to be in the witness's history, at the same place. The witness may have more, and `extend`
 * then completes the copy. That includes gaps, which are left if our database was restored while the API was running.
 */
export async function compareHistories(store: Store, read: ReadEntries, extend: boolean): Promise<{ seq: number; head: string; problem: string | null }> {
  const at = { seq: 0, head: GENESIS };
  for (;;) {
    const [ours, theirs] = await Promise.all([store.witnessEntries(at.seq, PAGE), read(at.seq)]);
    const known = new Map(ours.map((entry) => [entry.seq, entry.head]));
    for (const entry of theirs) {
      if (entry.seq !== at.seq + 1 || entry.head !== nextHead(at.head, entry)) return { ...at, problem: "its history does not add up" };
      if ((known.get(entry.seq) ?? entry.head) !== entry.head) return { ...at, problem: "its history differs from our copy" };
      [at.seq, at.head] = [entry.seq, entry.head];
    }
    if (theirs.length < PAGE && (ours.at(-1)?.seq ?? 0) > at.seq) return { ...at, problem: "it has lost decisions that our copy has" };
    if (extend) await store.copyWitness(theirs.filter(({ seq }) => !known.has(seq)));
    if (theirs.length < PAGE) return { ...at, problem: null };
  }
}

const RECORDS = ["register", "late", "decide", "correct"];
/** One that was registered late again, in another epoch, is the same record. */
const meaning = ({ kind, data }: Pick<WitnessEntry, "kind" | "data">) => (kind === "late" ? data.split(" ").filter((_, i) => i !== 1).join(" ") : data);

const isApi = (actor: string) => actor === "api" || actor.startsWith("api ");

/**
 * Signs what the API is about to add to the history. In production the key is with a service of its own, so that whoever
 * copies this server's files or databases does not have it. A signature shows that the API proposed an entry. It is no
 * proof that anyone paid, or that the entry was recorded.
 */
export interface HistorySigner {
  /** Null if only the service knows. */
  address: Address | null;
  sign(typed: EntryTypedData): Promise<string>;
}
const ENTRY_TYPES = {
  Entry: [
    { name: "deployment", type: "string" }, { name: "seq", type: "uint256" }, { name: "previous", type: "bytes32" }, { name: "head", type: "bytes32" },
    { name: "actor", type: "string" }, { name: "at", type: "uint256" }, { name: "key", type: "address" },
  ],
} as const;
const EXPORT_TYPES = {
  Copy: [{ name: "deployment", type: "string" }, { name: "seq", type: "uint256" }, { name: "head", type: "bytes32" }, { name: "digest", type: "bytes32" }, { name: "person", type: "string" }, { name: "at", type: "uint256" }],
} as const;
const domain = (chainId: number) => ({ name: "CANON history", version: "1", chainId }) as const;
interface Proposed {
  deployment: string;
  chainId: number;
  seq: number;
  previous: string;
  head: string;
  /** When, in seconds, by the API's own clock. */
  at: number;
  key: Address;
}
export function entryTypedData({ chainId, seq, previous, head, at, ...rest }: Proposed) {
  return { domain: domain(chainId), types: ENTRY_TYPES, primaryType: "Entry", message: { ...rest, actor: "api", seq: BigInt(seq), previous: `0x${previous}`, head: `0x${head}`, at: BigInt(at) } } as const;
}
export type EntryTypedData = ReturnType<typeof entryTypedData>;
const isProposed = async (entry: Proposed, signature: string) => (await signerOf(entryTypedData(entry), signature)) === entry.key;

/** Only for development. Production refuses it. */
export const localSigner = (account: LocalAccount): HistorySigner => ({ address: account.address.toLowerCase() as Address, sign: (typed) => account.signTypedData(typed) });
/** A service that holds the key. It gets the typed data as JSON, and answers with `{ "signature": "0x…" }`. */
export const remoteSigner = (url: string, token: string | undefined): HistorySigner => ({
  address: null,
  async sign(typed) {
    const body = JSON.stringify({ typedData: typed }, (_, value) => (typeof value === "bigint" ? value.toString() : value));
    const answer = await fetch(url, { method: "POST", body, redirect: "error", signal: AbortSignal.timeout(3_000), headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) } });
    if (!answer.ok) throw new Error(`the signing service answered ${answer.status}`);
    return String(((await answer.json()) as { signature?: unknown }).signature);
  },
});

/** The API's signature of an entry comes with its actor, everywhere: `api <seconds> <signature>`. */
const proofOf = (actor: string): { at: number; signature: string } | null => {
  const [, at, signature] = /^api (\d{1,12}) (0x[0-9a-f]{130})$/.exec(actor) ?? [];
  return at && signature ? { at: Number(at), signature } : null;
};

/**
 * What an import puts back: a copy of the history up to the last entry that the API signed, because that signature covers
 * all of it. So two people with copies of different age, and nothing missing, get the same text and can compare its hash.
 */
export async function signedCopy(read: ReadEntries): Promise<{ text: string; digest: string; records: number }> {
  const lines: string[] = [];
  let [head, signed, size] = [GENESIS, "0", 0];
  for (let seq = 0; ; ) {
    const entries = await read(seq);
    for (const entry of entries) {
      if (entry.seq !== seq + 1 || entry.head !== nextHead(head, entry)) throw new Error(`Refused: this copy does not add up after entry ${seq}. Use one that is complete`);
      [seq, head] = [entry.seq, entry.head];
      // Only records can be read back by the witness. A reason that somebody typed could have a line break in it.
      lines.push([entry.kind, entry.key, RECORDS.includes(entry.kind) ? entry.data : JSON.stringify(entry.data)].join("\t"));
      const proof = proofOf(entry.actor);
      if (proof) [signed, size] = [`${proof.at} ${proof.signature}`, seq];
    }
    if (entries.length < PAGE) break;
  }
  if (size) lines.length = size;
  const text = [`copy\t${size}\t${signed}`, ...lines].join("\n");
  return { text, digest: createHash("sha256").update(text).digest("hex"), records: lines.filter((line) => RECORDS.includes(line.split("\t")[0] as string)).length };
}

/** Why what was put back cannot be believed, or null. `keys` are those that operators approved, and the last entry of each. */
async function copyProblem(text: string, about: { deployment: string; chainId: number }, keys: Map<Address, number>, put: WitnessEntry[]): Promise<string | null> {
  const [first = "", ...lines] = text.split("\n");
  const [word, size, signed = ""] = first.split("\t");
  if (word !== "copy" || Number(size) !== lines.length || !lines.length) return "records were put back that the API never signed";
  let [head, previous] = [GENESIS, GENESIS];
  const records = new Set<string>();
  for (const [i, line] of lines.entries()) {
    const [kind = "", key = "", data = ""] = line.split("\t");
    const isRecord = RECORDS.includes(kind);
    if (isRecord) records.add(line);
    previous = head;
    head = nextHead(head, { seq: i + 1, kind, key, data: isRecord ? data : JSON.parse(data) });
  }
  if (put.some(({ kind, key, data }) => !records.has([kind, key, data].join("\t")))) return "something else was put back than what was signed";
  const proof = proofOf(`api ${signed}`);
  if (proof) for (const [key, until] of keys) if (lines.length <= until && (await isProposed({ ...about, seq: lines.length, previous, head, key, at: proof.at }, proof.signature))) return null;
  return "records were put back, and no key that operators approved signed them";
}

/**
 * Checks who made each entry. From the first list with a key for the API's history on, whatever the API adds has to be
 * signed with it, and records can be put back only from a copy that was. Everything before is unsigned: whoever approved
 * that list adopted it as it was.
 *
 * A signature covers all that came before it. So it is enough to check the newest one and what follows, unless `every`.
 */
export class Proofs implements Also {
  /** The last entry before the API had to sign, or null if it does not have to yet. */
  baseline: number | null = null;
  signed = 0;
  readonly #keys = new Map<Address, number>();
  #key: Address | undefined;
  #put: WitnessEntry[] = [];
  #checks: (() => Promise<string | null>)[] = [];
  /** `strict`: this history replaces one that was signed, so nothing unsigned can be put back into it. */
  constructor(readonly imported: (seq: number) => Promise<string | null>, readonly options: { every?: boolean; strict?: boolean } = {}) {}

  async before(entry: WitnessEntry, previous: string, { current }: Operators): Promise<string | null> {
    const { seq, kind, actor, head } = entry;
    const proof = proofOf(actor);
    const key = this.#key;
    const about = { deployment: current?.deployment ?? "", chainId: current?.chainId ?? 0 };
    if (proof && !key) return "it is signed, and operators had not approved a key";
    if (RECORDS.includes(kind) && !proof) {
      // Only an import right after it can explain it.
      if (key || !isApi(actor)) this.#put.push(entry);
      return null;
    }
    if (kind === "import" || kind === "quarantine") {
      const [put, keys] = [this.#put, new Map(this.#keys)];
      this.#put = [];
      if (key || this.options.strict)
        this.#checks.push(async () => {
          const text = await this.imported(seq);
          if (text === null || createHash("sha256").update(text).digest("hex") !== entry.key) return `entry ${seq}: nobody can show what was put back`;
          const problem = await copyProblem(text, about, keys, put);
          return problem && `entry ${seq}: ${problem}`;
        });
      return null;
    }
    if (this.#put.length) return this.#unexplained();
    if (proof) {
      this.signed++;
      if (!this.options.every) this.#checks = [];
      this.#checks.push(async () => ((await isProposed({ ...about, seq, previous, head, key: key as Address, at: proof.at }, proof.signature)) ? null : `entry ${seq}: the signature of the API is not valid`));
      return null;
    }
    if (key && ["open", "fence"].includes(kind)) return "the API did not sign it";
    return isApi(actor) && !["open", "fence"].includes(kind) ? "only operators can do that" : null;
  }

  after({ seq }: WitnessEntry, { current }: Operators): void {
    const key = current?.terms.historyKey;
    if (key === this.#key) return;
    if (this.#key) this.#keys.set(this.#key, seq);
    if (key) this.#keys.set(key, Number.MAX_SAFE_INTEGER);
    this.baseline ??= seq;
    this.#key = key;
  }

  importProblem = async (text: string, { deployment, chainId }: OperatorList) => (this.#key ? copyProblem(text, { deployment, chainId }, this.#keys, []) : null);

  #unexplained = () => `entry ${this.#put[0]?.seq}: the API did not sign it, and no import put it back`;
  async end(): Promise<string | null> {
    if (this.#put.length) return this.#unexplained();
    for (const check of this.#checks) {
      const problem = await check();
      if (problem) return problem;
    }
    this.#checks = [];
    return null;
  }
}
const importedBy = (query: Query) => async (seq: number) => ((await query("SELECT canon_witness.imported($1) AS text", [seq])) as [{ text: string | null }])[0].text;

type Query = (text: string, values?: unknown[]) => Promise<unknown[]>;
/** A copy of everything that is needed to check the history without a database, signed by the operator who made it. */
export interface CopyFile {
  copy: {
    format: "CANON history/1";
    deployment: string;
    chainId: number;
    seq: number;
    head: string;
    person: string;
    at: number;
    entries: WitnessEntry[];
    approvals: SignedEntry[];
    lists: [number, string][];
    imports: [number, string][];
  };
  digest: Hex;
  typedData: unknown;
  signature: string | null;
}
const digestOf = (copy: CopyFile["copy"]): Hex => `0x${createHash("sha256").update(JSON.stringify(copy)).digest("hex")}`;
const copyTypedData = ({ deployment, chainId, seq, head, person, at }: CopyFile["copy"], digest: Hex) =>
  ({ domain: domain(chainId), types: EXPORT_TYPES, primaryType: "Copy", message: { deployment, seq: BigInt(seq), head: `0x${head}` as Hex, digest, person, at: BigInt(at) } }) as const;

/** Reads a copy, and refuses one that was damaged. That it is genuine is for `verifyCopy` to say. */
export function readCopy(path: string): CopyFile {
  const file = JSON.parse(readFileSync(path, "utf8")) as CopyFile;
  if (file.copy?.format !== "CANON history/1" || digestOf(file.copy) !== file.digest) throw new Error("Refused: this is not a copy that `witness export` made, or it was changed since");
  return file;
}
export const readerOf = (entries: WitnessEntry[]): ReadEntries => async (after) => entries.slice(after, after + PAGE);

/** Needs no database. Checks each approval, each signature of the API, and that an operator on the newest list made the copy. */
export async function verifyCopy({ copy, digest, signature }: CopyFile, pin: Pin): Promise<{ entries: number; head: string; person: string; at: string; signedByApi: number; unsigned: string }> {
  const query: Query = async (text) => (text.includes("evidence") ? copy.approvals : copy.lists.map(([version, document]) => ({ version, document })));
  const imports = new Map(copy.imports);
  const proofs = new Proofs(async (seq) => imports.get(seq) ?? null, { every: true });
  let head = GENESIS;
  for (const [i, entry] of copy.entries.entries()) {
    if (entry.seq !== i + 1 || entry.head !== nextHead(head, entry)) throw new Error(`Refused: the history does not add up at entry ${i + 1}`);
    head = entry.head;
  }
  if (copy.seq !== copy.entries.length || copy.head !== head) throw new Error("Refused: the copy is not complete");
  const { operators, problem } = await checkOperators(query, readerOf(copy.entries), PAGE, GENESIS, proofs);
  if (problem) throw new Error(`Refused: the history cannot be believed. ${problem}`);
  const wrong = operators.pinProblem(pin);
  if (wrong) throw new Error(`Refused: ${wrong.why}`);
  const list = operators.current as OperatorList;
  if (list.deployment !== copy.deployment || list.chainId !== copy.chainId) throw new Error("Refused: the list of operators is for another deployment");
  const who = list.operators.find(({ person }) => person === copy.person);
  if (!who || (await signerOf(copyTypedData(copy, digest), signature)) !== who.key) throw new Error("Refused: no operator on the newest list signed this copy");
  const { baseline } = proofs;
  return {
    entries: copy.seq, head, person: who.person, at: new Date(copy.at * 1000).toISOString(), signedByApi: proofs.signed,
    unsigned: baseline === null ? "all of it: operators have approved no key yet" : `entries 1 to ${baseline}, adopted at baseline`,
  };
}

/** What a copy has and the witness has not, and the other way round. Neither is put right here. */
export async function compareCopy(copy: WitnessEntry[], read: ReadEntries): Promise<{ agreesUntil: number; missing: string[]; changed: string[]; newer: number; extra: string[] }> {
  const [ours, theirs] = [new Map<string, string>(), new Map<string, string>()];
  for (const entry of copy) if (RECORDS.includes(entry.kind)) ours.set(`${entry.kind} ${entry.key}`, meaning(entry));
  let [agreesUntil, seq] = [0, 0];
  for (;;) {
    const entries = await read(seq);
    for (const entry of entries) {
      if (agreesUntil === seq && copy[seq]?.head === entry.head) agreesUntil++;
      seq = entry.seq;
      if (RECORDS.includes(entry.kind)) theirs.set(`${entry.kind} ${entry.key}`, meaning(entry));
    }
    if (entries.length < PAGE) break;
  }
  const missing = [...ours.keys()].filter((record) => !theirs.has(record));
  const changed = [...ours].filter(([record, value]) => theirs.has(record) && theirs.get(record) !== value).map(([record]) => record);
  return { agreesUntil, missing, changed, newer: seq - agreesUntil, extra: agreesUntil === copy.length ? [] : [...theirs.keys()].filter((record) => !ours.has(record)) };
}

/**
 * After a loss, whether two operators approved an import that put back every one of `records`. `at` is the last
 * entry on which the witness and our copy agree, so an import from before the loss does not count.
 */
export async function importedSince(records: Pick<WitnessEntry, "kind" | "key" | "data">[], read: ReadEntries, at: { seq: number }): Promise<boolean> {
  const theirs = new Map<string, string>();
  let [seq, head, imported] = [0, GENESIS, false];
  for (;;) {
    const entries = await read(seq);
    for (const entry of entries) {
      if (entry.seq !== seq + 1 || entry.head !== nextHead(head, entry)) return false;
      [seq, head] = [entry.seq, entry.head];
      if (RECORDS.includes(entry.kind)) theirs.set(`${entry.kind} ${entry.key}`, meaning(entry));
      if (entry.kind === "import" && entry.seq > at.seq) imported = true;
    }
    if (entries.length < PAGE) break;
  }
  return imported && records.every((record) => theirs.get(`${record.kind} ${record.key}`) === meaning(record));
}

/** What this witness is. One from before versions existed cannot say, and counts as version 1. */
export async function aboutWitness(query: (text: string) => Promise<{ rows: unknown[] }>): Promise<{ version: number; deployment: string | null }> {
  const [{ known }] = (await query("SELECT to_regprocedure('canon_witness.about()') IS NOT NULL AS known")).rows as [{ known: boolean }];
  if (!known) return { version: 1, deployment: null };
  const [about] = (await query("SELECT * FROM canon_witness.about()")).rows as [{ version: number; deployment: string }];
  return about;
}

/** Reads a history once, and refuses one whose hashes do not add up. */
const chained = (query: Query): ReadEntries => {
  const entries = readEntries(async (text, values) => ({ rows: await query(text, values) }));
  let [seq, head] = [0, GENESIS];
  return async (after) => {
    const found = await entries(after);
    for (const entry of found) {
      if (entry.seq !== seq + 1 || entry.head !== nextHead(head, entry)) throw new Error("Refused: the history of the witness does not add up");
      [seq, head] = [entry.seq, entry.head];
    }
    return found;
  };
};

/**
 * For the commands of an operator. Refuses to go on if anything in the history cannot be believed. If this operator has a
 * copy of their own, named by OPERATOR_COPY, it also has to be in the witness.
 */
export async function openSession(query: Query, pin: Pin, path = process.env.OPERATOR_COPY): Promise<OperatorSession> {
  let lost: string | null = null;
  if (path) {
    const { copy } = readCopy(path);
    const { agreesUntil } = await compareCopy(copy.entries, chained(query));
    const records = copy.entries.filter(({ kind }) => RECORDS.includes(kind));
    if (agreesUntil < copy.seq && !(await importedSince(records, chained(query), { seq: agreesUntil }))) lost = `your own copy has entries that the witness has lost or changed, from entry ${agreesUntil + 1} on`;
  }
  return OperatorSession.open(query, { read: chained(query), page: PAGE, pin, version: WITNESS_VERSION, genesis: GENESIS, also: new Proofs(importedBy(query)), lost });
}

/** Checks everything, and gives a copy of it that this operator can sign. */
export async function makeCopy(query: Query, pin: Pin): Promise<CopyFile> {
  // One look at all of it, so that nothing is recorded in between.
  await query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const session = await openSession(query, pin);
    if (session.lost) throw new Error(`Refused: ${session.lost}. Keep that copy`);
    const me = session.list.operators.find(({ login }) => login === session.login);
    if (!me) throw new Error(`Refused: ${session.login} is not on the list of operators`);
    const entries: WitnessEntry[] = [];
    const read = chained(query);
    for (let page = PAGE; page === PAGE; ) {
      const found = await read(entries.length);
      entries.push(...found);
      page = found.length;
    }
    const imports: [number, string][] = [];
    for (const { seq, kind } of entries) if (kind === "import") imports.push([seq, (await importedBy(query)(seq)) ?? ""]);
    const copy: CopyFile["copy"] = {
      format: "CANON history/1", deployment: session.list.deployment, chainId: session.list.chainId, ...session.at, person: me.person, at: Math.floor(Date.now() / 1000),
      entries, approvals: await readSigned(query, 0), lists: [...(await readLists(query))], imports,
    };
    const typed = copyTypedData(copy, digestOf(copy));
    return { copy, digest: digestOf(copy), typedData: JSON.parse(JSON.stringify(typed, (_, value) => (typeof value === "bigint" ? value.toString() : value))), signature: null };
  } finally {
    await query("ROLLBACK");
  }
}

/** `CW…` is a definite no from the witness. Anything else that goes wrong leaves open whether the change was made. */
const codeOf = (error: unknown) => {
  const { code } = (error ?? {}) as { code?: string };
  return code?.startsWith("CW") ? code : null;
};
class Unknown extends Error {}
class Unsigned extends Error {}

type State =
  | { is: "waiting"; why: string }
  /**
   * This process has an epoch, and knows everything that was decided in it. While `blocked`, nothing can be decided, but
   * nothing was forgotten either, so the epoch goes on afterwards.
   */
  | { is: "active"; blocked: string | null; epoch: string; deployment: string; seq: number; head: string; minValidBefore: number }
  /** Something was lost, or was changed by someone else. Only operators can end this. */
  | { is: "halted"; why: string };
type Active = Extract<State, { is: "active" }>;
type Row = Record<string, unknown>;
interface OpenChange {
  before: { seq: number; head: string };
  entry: WitnessEntry;
  /** Sent to find out about it, and possibly recorded as well. */
  fences: WitnessEntry[];
}

/** What the operators' list has to say for this API to work with it. */
export interface Rules {
  pin: Pin;
  /** Why this API's settings are not what operators approved, or null. */
  problem(list: OperatorList): string | null;
  trust(list: OperatorList): { charges: boolean; claims: boolean };
  /** Signs whatever this API adds to the history. */
  signer: HistorySigner;
}

/**
 * Talks to the witness: see witness/schema.sql for its rules. Calls go one at a time, and each states the history that
 * this process expects. A reply that never came is looked into before anything else is decided.
 */
export class Witness implements Decider {
  readonly #holder = randomUUID();
  #state: State = { is: "waiting", why: "it has not been reached yet" };
  #connection: Promise<Client> | null = null;
  /** Set by a warning, which is how Postgres says that a commit may not have reached the standby. */
  #warned = false;
  #turn: Promise<unknown> = Promise.resolve();
  /** A change without a reply. Nothing else is decided until it is known whether it was made. */
  #open: OpenChange | null = null;
  #timer: NodeJS.Timeout | null = null;
  #closed = false;
  /** What the witness acknowledged and the primary database has not saved yet. */
  #uncopied: WitnessEntry[] = [];
  /** This process's clocks and the witness's at the last contact. */
  #clocks: { wall: number; steady: number; witness: number } | null = null;
  /** Who may approve what, as this process found out for itself from the history. */
  #operators = new Operators();
  /** Who made each entry, likewise. */
  #proofs = this.#newProofs();

  constructor(
    readonly url: string,
    readonly store: Store,
    readonly log: FastifyBaseLogger,
    /** Refuse to work with a witness that does not insist on a standby. */
    readonly requireStandby: boolean,
    readonly rules: Rules,
  ) {}

  #newProofs(strict = false): Proofs {
    return new Proofs(importedBy((text, values) => this.#query(text, values)), { strict });
  }

  /** Signs an entry before it is sent. Whatever goes wrong with that, nothing was recorded. */
  async #sign(previous: string, entry: Omit<WitnessEntry, "actor">): Promise<{ at: number; signature: string; actor: string }> {
    const { deployment, chainId, terms } = this.#operators.current as OperatorList;
    const proposed = { deployment, chainId, seq: entry.seq, previous, head: entry.head, at: Math.floor(Date.now() / 1000), key: terms.historyKey as Address };
    const signature = await this.rules.signer.sign(entryTypedData(proposed)).catch((error: Error) => {
      throw new Unsigned(`the key for the history cannot be used: ${error.message}`);
    });
    if (!(await isProposed(proposed, signature))) throw new Unsigned("the history was not signed with the key that operators approved");
    return { at: proposed.at, signature, actor: `api ${proposed.at} ${signature}` };
  }

  start(): void {
    if (this.#timer || this.#closed) return;
    const tick = () => {
      void this.#exclusive(() => this.#tick()).catch((err) => this.log.warn({ err }, "the witness could not be used")).finally(() => {
        if (!this.#closed) this.#timer = setTimeout(tick, this.#state.is === "active" ? BEAT_MS : 1_000);
      });
    };
    this.#timer = setTimeout(tick, 0);
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#exclusive(async () => {
      const state = this.#state;
      if (state.is === "active" && !this.#open) await this.#query("SELECT canon_witness.leave($1, $2)", [this.#holder, state.epoch]).catch(() => {});
      this.#state = { is: "waiting", why: "it was closed" };
      this.#disconnect();
    });
  }

  get status(): string {
    const state = this.#state;
    if (state.is === "active") return state.blocked ? `blocked: ${state.blocked}` : "active";
    return `${state.is}: ${state.why}`;
  }

  #active(): Active {
    const state = this.#state;
    if (state.is === "active" && !state.blocked && !this.#open) return state;
    throw new CanonError("UPSTREAM_UNAVAILABLE", "Paid calls are unavailable for the moment, because this instance cannot record decisions about payments. Retry later");
  }

  async identity(): Promise<{ id: string; epoch: string }> {
    const { deployment, epoch, minValidBefore } = this.#active();
    if (Date.now() / 1000 + PAYMENT_TIMEOUT_SECONDS <= minValidBefore + 5) throw new CanonError("UPSTREAM_UNAVAILABLE", `Paid calls are unavailable until ${new Date(minValidBefore * 1000).toISOString()}, while earlier payments expire`);
    if (!this.#trust().charges) throw new CanonError("UPSTREAM_UNAVAILABLE", "Paid calls are unavailable: the operators have no valid record that shows how independent the providers of the chain are");
    return { id: deployment, epoch };
  }

  #trust = () => (this.#operators.current ? this.rules.trust(this.#operators.current) : { charges: false, claims: false });
  trustsChain = () => this.#trust().claims;
  #assertClaims(): void {
    if (!this.trustsChain()) throw new CanonError("UPSTREAM_UNAVAILABLE", "What became of this payment cannot be decided now, because the operators have no valid record that shows how independent the providers of the chain are");
  }

  /** Asks the witness now if the last contact is too long ago to rely on its lease. */
  async ready(): Promise<void> {
    if (this.#active() && this.#clocks && performance.now() - this.#clocks.steady < BEAT_MS + 1_000) return;
    return this.#exclusive(async () => {
      await this.#tick();
      this.#active();
    });
  }

  async register(payment: Registration, isNew: boolean): Promise<Standing | null> {
    const terms = termsOf(payment);
    return this.#standing(payment.key, await this.#change(
      ({ epoch }) => ({ kind: "register", key: payment.key, data: `${payment.validBefore} ${epoch} ${terms}` }),
      "register", [payment.key, payment.validBefore, terms, isNew],
    ));
  }

  async registerLate(payment: Registration, { transactionHash, logIndex, blockNumber, blockHash }: Evidence): Promise<Standing | null> {
    this.#assertClaims();
    const [terms, proof] = [termsOf(payment), [transactionHash, logIndex, blockNumber, blockHash]];
    return this.#standing(payment.key, await this.#change(
      ({ epoch }) => ({ kind: "late", key: payment.key, data: [payment.validBefore, epoch, terms, ...proof].join(" ") }),
      "register_late", [payment.key, payment.validBefore, terms, ...proof],
    ));
  }

  async decide(payment: Registration, decision: Decision, contentHash: string | null): Promise<Standing | null> {
    if (decision === "void") this.#assertClaims();
    const row = await this.#change(() => ({ kind: "decide", key: payment.key, data: `${decision} ${contentHash ?? ""}` }), "decide", [payment.key, decision, contentHash]);
    return this.#standing(payment.key, row);
  }

  async correct(key: string, transactionHash: string, hash: string): Promise<{ transactionHash: string; hash: string }> {
    const row = await this.#change(() => ({ kind: "correct", key, data: `${transactionHash} ${hash}` }), "correct", [key, transactionHash, hash]);
    if (!row) throw new Error("the payment was never registered");
    return { transactionHash: row.corrected_transaction as string, hash: row.correction_hash as string };
  }

  /** The witness must not know less about a payment than it once told us. */
  async #standing(key: string, row: Row | null): Promise<Standing | null> {
    if (!row) return null;
    const standing = { decision: row.decision as Decision | null, contentHash: row.content_hash as string | null, held: row.held as string | null };
    const known = (await this.store.witnessedAbout(key)).find(({ kind }) => kind === "decide");
    if (known && known.data !== `${standing.decision} ${standing.contentHash ?? ""}`) {
      this.#halt(`it no longer agrees with our copy about payment ${key}`);
      this.#active();
    }
    return standing;
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#turn.then(work);
    this.#turn = next.catch(() => {});
    return next;
  }

  #halt(why: string): void {
    if (this.#state.is === "halted") return;
    this.#state = { is: "halted", why };
    this.log.fatal({ why }, "paid calls are stopped: see The witness in docs/DEPLOYMENT.md");
  }

  /** Nothing can be decided for now. */
  #block(why: string): void {
    const state = this.#state;
    if (state.is !== "active") return this.#wait(why);
    if (state.blocked !== why) this.log.error({ why }, "paid calls are not possible for now");
    state.blocked = why;
  }

  /** Gives up the epoch, so that the next contact is a cold start. */
  #wait(why: string): void {
    if (this.#state.is === "halted") return;
    if (this.#state.is !== "waiting" || this.#state.why !== why) this.log.error({ why }, "paid calls are not possible for now");
    this.#state = { is: "waiting", why };
  }

  async #connect(): Promise<Client> {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: this.url, connectionTimeoutMillis: CALL_MS, query_timeout: QUERY_MS, statement_timeout: CALL_MS, keepAlive: true, application_name: "canon" });
    client.on("error", () => this.#disconnect());
    client.on("notice", ({ severity }) => severity !== "NOTICE" && severity !== "INFO" && (this.#warned = true));
    await client.connect();
    return client;
  }

  #disconnect(): void {
    const old = this.#connection;
    this.#connection = null;
    void old?.then((client) => (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy(), () => {});
  }

  /** Throws the witness's own refusal, or Unknown. */
  async #query(text: string, values: unknown[] = []): Promise<Row[]> {
    this.#warned = false;
    try {
      const { rows } = await (await (this.#connection ??= this.#connect())).query(text, values);
      if (this.#warned) throw new Error("the witness gave a warning");
      return rows as Row[];
    } catch (error) {
      if (codeOf(error)) throw error;
      this.#disconnect();
      throw new Unknown((error as Error).message, { cause: error });
    }
  }

  /** What a refusal means for this process. */
  #refused(error: unknown): void {
    const code = codeOf(error);
    if (code === "CW001") this.#block("the witness restarted, was restored or was promoted, and operators have not confirmed that nothing was lost");
    if (code === "CW002") this.#wait("another instance decides payments");
    if (code === "CW004") this.#halt("its history changed");
    if (code === "CW007") this.#block("it has no synchronous standby");
    if (code === "CW016") this.#wait("there is no list of operators yet: see Operators in docs/DEPLOYMENT.md");
    if (code === "CW018") this.#wait("its history grew while this instance was starting, or its operators approved no key for the API");
    if (code === "CW014") this.#wait("an operator stopped all payments: see Stopping payments in docs/DEPLOYMENT.md");
    if (code === "CW011") this.#wait("it was upgraded or downgraded, and this software was made for another version");
  }

  /** Compares the clocks. False if one of them jumped, so that this process may be a copy brought back from the past. */
  #inStep(witness: number): boolean {
    const now = { wall: Date.now(), steady: performance.now(), witness };
    const last = this.#clocks;
    this.#clocks = now;
    if (Math.abs(now.wall - witness) > MAX_SKEW_MS) {
      this.#block("its clock and this server's differ by more than 30 seconds");
      return false;
    }
    if (!last) return true;
    const passed = now.steady - last.steady;
    if (Math.abs(now.wall - last.wall - passed) <= MAX_JUMP_MS && Math.abs(witness - last.witness - passed) <= MAX_JUMP_MS) return true;
    this.#wait("a clock jumped");
    return false;
  }

  async #tick(): Promise<void> {
    if (this.#closed || this.#state.is === "halted") return;
    try {
      await this.#copy();
      if (this.#open) await this.#resolve();
      // Another state may have been set meanwhile.
      const state = this.#state as State;
      if (state.is === "active") await this.#beat(state);
      if ((this.#state as State).is === "waiting") await this.#begin();
    } catch (error) {
      if (error instanceof Unknown) return this.#block(`it cannot be reached: ${error.message}`);
      if (error instanceof Unsigned) return this.#block(error.message);
      this.#refused(error);
      if (!codeOf(error)) throw error;
    }
  }

  async #beat(state: Active): Promise<void> {
    const [row] = (await this.#query("SELECT * FROM canon_witness.beat($1, $2, $3, $4)", [this.#holder, state.epoch, state.seq, state.head])) as [Row];
    if (!this.#inStep(Number(row.now_ms))) return;
    if (Number(row.seq) !== state.seq) await this.#follow(state);
    if (this.#state !== state) return;
    if (row.list !== this.#operators.hash) return this.#halt("its list of operators was changed, and its history says nothing about it");
    const problem = this.#listProblem();
    if (problem) return this.#wait(problem);
    if (state.blocked) this.log.info("paid calls are possible again");
    state.blocked = null;
  }

  async #copy(): Promise<void> {
    if (!this.#uncopied.length) return;
    try {
      await this.store.copyWitness(this.#uncopied);
      this.#uncopied = [];
    } catch (error) {
      this.#block("our copy of its history cannot be written");
      throw error;
    }
  }

  /** Reads what is new, and accepts it only if it continues the history that this process knows. */
  async #follow(at: { seq: number; head: string }): Promise<void> {
    for (;;) {
      const entries = await this.#entries(at.seq);
      const check = await this.#checks(at.seq, entries);
      for (const entry of entries) {
        if (entry.seq !== at.seq + 1 || entry.head !== nextHead(at.head, entry)) return this.#halt("its history does not add up");
        const problem = (await this.#proofs.before(entry, at.head, this.#operators)) ?? (await check(entry));
        if (problem) return this.#halt(`its history cannot be believed. Entry ${entry.seq}: ${problem}`);
        this.#proofs.after(entry, this.#operators);
        [at.seq, at.head] = [entry.seq, entry.head];
        this.#uncopied.push(entry);
      }
      const wrong = entries.length < PAGE && (await this.#proofs.end());
      if (wrong) return this.#halt(`its history cannot be believed: ${wrong}`);
      if (entries.length === PAGE) continue;
      return this.#copy();
    }
  }

  /** Asks for all that the checks of these entries need, and only then begins. */
  async #checks(after: number, entries: WitnessEntry[]): Promise<(entry: WitnessEntry) => Promise<string | null>> {
    const query = (text: string, values?: unknown[]) => this.#query(text, values);
    const signed = new Map(entries.some(isSigned) ? (await readSigned(query, after)).map((s) => [s.seq, s]) : []);
    const lists = signed.size ? await readLists(query) : new Map<number, string>();
    const past = new Past(signed.values(), lists);
    // From our own copy: each entry that was named, and all since what was signed.
    for (const seq of past.heads.keys()) if (seq <= after) for (const entry of await this.store.witnessEntries(seq - 1, 1)) past.note(entry);
    for (let from = Math.min(after, ...[...signed.values()].map(({ message }) => message.seq)); from < after; ) {
      const known = (await this.store.witnessEntries(from, PAGE)).filter(({ seq }) => seq <= after);
      if (!known.length) break;
      for (const entry of known) past.note(entry);
      from = (known.at(-1) as WitnessEntry).seq;
    }
    return (entry) => this.#operators.follow(entry, past, signed.get(entry.seq), lists);
  }

  /** Why the newest list of operators does not let this API go on. */
  #listProblem(): string | null {
    const problem = this.#operators.pinProblem(this.rules.pin);
    if (problem?.lost) this.#halt(problem.why);
    if (problem) return problem.why;
    const list = this.#operators.current as OperatorList;
    const [approved, ours] = [list.terms.historyKey, this.rules.signer.address];
    if (!approved) return "the operators have approved no key for the API's history: see Operators in docs/DEPLOYMENT.md";
    if (ours && ours !== approved) return "this API's key for the history is not the one that the operators approved";
    return this.rules.problem(list);
  }

  async #entries(after: number): Promise<WitnessEntry[]> {
    return readEntries(async (text, values) => ({ rows: await this.#query(text, values) }))(after);
  }

  /**
   * A cold start. Our copy of the history must be the beginning of the witness's, entry by entry. Then a new epoch
   * begins, and the witness holds everything that is undecided, because nobody can say what this process has forgotten.
   */
  async #begin(): Promise<void> {
    this.#open = null;
    this.#clocks = null;
    this.#uncopied = [];
    const about = await aboutWitness(async (text) => ({ rows: await this.#query(text) }));
    if (about.version !== WITNESS_VERSION) return this.#wait(`it has version ${about.version}, and this software needs version ${WITNESS_VERSION}: see Upgrading the witness in docs/DEPLOYMENT.md`);
    // One with another identity gives refunds other nonces, so that one could be paid twice.
    if ((await this.store.witnessDeployment(about.deployment as string)) !== about.deployment) return this.#halt("it is another witness than the one that this database was used with");
    const read = (after: number) => this.#entries(after);
    const { problem, ...common } = await compareHistories(this.store, read, false);
    const imported = problem !== null && (await importedSince(await this.store.witnessedPayments(), read, common));
    if (problem && !imported) return this.#halt(problem);
    // What our copy has was signed, so what was put back must have been too, whatever the operators' lists say.
    let strict = false;
    for (let after = 0, more = imported; more && !strict; ) {
      const ours = await this.store.witnessEntries(after, PAGE);
      strict = ours.some(({ actor }) => proofOf(actor));
      [after, more] = [ours.at(-1)?.seq ?? 0, ours.length === PAGE];
    }
    const proofs = this.#newProofs(strict);
    const { operators, problem: wrong, ...at } = await checkOperators((text, values) => this.#query(text, values), read, PAGE, GENESIS, proofs);
    if (wrong) return this.#halt(`its history cannot be believed: ${wrong}`);
    // Only what was checked gets into our copy, because later ones are compared with it.
    if (imported) {
      this.log.warn({ problem }, "operators put lost records back into the witness. All that our copy has is there, so it starts again from the witness's history");
      await this.store.startWitnessCopy(async (save) => {
        for (let after = 0; ; ) {
          const entries = await read(after);
          await save(entries);
          if (entries.length < PAGE) return;
          after = (entries.at(-1) as WitnessEntry).seq;
        }
      });
    }
    const copied = await compareHistories(this.store, read, true);
    if (copied.problem) return this.#halt(copied.problem);
    if (copied.seq !== at.seq || copied.head !== at.head) return this.#wait("its history grew while this instance was starting");
    [this.#operators, this.#proofs] = [operators, proofs];
    const why = this.#listProblem() ?? (operators.current?.deployment === about.deployment ? null : "its list of operators is for another deployment");
    if (why) return this.#wait(why);
    const epoch = randomUUID();
    const [{ held }] = (await this.#query("SELECT canon_witness.opening() AS held")) as [Row];
    const next = { seq: at.seq + 1, kind: "open", key: epoch, data: String(held) };
    const opened = { ...next, head: nextHead(at.head, next) };
    const { at: when, signature, actor } = await this.#sign(at.head, opened);
    const [row] = (await this.#query("SELECT * FROM canon_witness.open($1, $2, $3, $4, $5, $6, $7, $8)", [this.#holder, epoch, WITNESS_VERSION, at.seq, at.head, held, when, signature])) as [Row];
    const entry: WitnessEntry = { ...opened, actor };
    if (Number(row.seq) !== entry.seq || row.head !== entry.head) return this.#halt("it recorded something else than it was asked to");
    await operators.follow(entry, new Past([], new Map()), undefined, new Map());
    if (!this.#inStep(Number(row.now_ms))) return;
    await this.store.copyWitness([entry]);
    if (this.requireStandby && !(await this.#query("SELECT current_setting('synchronous_standby_names') <> '' AS yes"))[0]?.yes) return this.#wait("it has no synchronous standby");
    this.#state = { is: "active", blocked: null, epoch, minValidBefore: Number(row.min_valid_before), deployment: row.deployment as string, seq: entry.seq, head: row.head as string };
    this.log[Number(row.held) ? "warn" : "info"]({ epoch, held: Number(row.held) }, "paid calls are possible. Payments that were taken but not decided wait for operators");
  }

  /**
   * Makes one change, and copies it before anyone hears of it. Null if the payment was never registered. Asking again
   * after a lost reply is safe, because the first change about a payment is what every later call returns.
   */
  #change(describe: (state: Active) => Pick<WitnessEntry, "kind" | "key" | "data">, name: string, values: unknown[]): Promise<Row | null> {
    return this.#exclusive(async () => {
      for (let tries = 1; ; tries++) {
        if (this.#open || this.#uncopied.length) await this.#tick();
        const state = this.#active();
        const about = { ...describe(state), seq: state.seq + 1 };
        const signed = { ...about, head: nextHead(state.head, about) };
        const { at, signature, actor } = await this.#sign(state.head, signed).catch((cause: Error) => {
          this.log.error({ err: cause }, "an entry of the history could not be signed, so nothing was recorded");
          throw new CanonError("UPSTREAM_UNAVAILABLE", "This payment could not be recorded. Retry with the same payment", { cause });
        });
        const entry: WitnessEntry = { ...signed, actor };
        let row: Row;
        try {
          const all = [this.#holder, state.epoch, state.seq, state.head, new Date(this.#witnessTime() + CALL_MS).toISOString(), ...values, at, signature];
          [row] = (await this.#query(`SELECT * FROM canon_witness.${name}(${all.map((_, i) => `$${i + 1}`)})`, all)) as [Row];
        } catch (error) {
          const code = codeOf(error);
          if (code === "CW008") return null;
          if (code === "CW005") throw new CanonError("PAYMENT_MISMATCH", "This authorization cannot be accepted: it must expire within 900 seconds, and not be from before a loss of records", { cause: error });
          if (code === "CW013") throw new CanonError("PAYMENT_HELD", "The payer can still collect the response, so no refund can be decided yet", { cause: error });
          if (code === "CW012") {
            this.log.error({ err: error, key: values[0] }, "what is asked for a payment contradicts its record at the witness. Nothing was changed, and people have to look at it");
            throw new CanonError("PAYMENT_HELD", "What CANON knows about this payment contradicts its record at the witness, so the operator has to look at it", { cause: error });
          }
          // The lease ran out, which a renewal repairs, or an operator did something, which the renewal reads.
          const renew = code === "CW003" || code === "CW004";
          if (error instanceof Unknown) this.#open = { before: { seq: state.seq, head: state.head }, entry, fences: [] };
          else if (!renew) this.#refused(error);
          if (tries < 3 && (renew || this.#open)) {
            await this.#tick();
            continue;
          }
          if (code === "CW004") this.#refused(error);
          throw new CanonError("UPSTREAM_UNAVAILABLE", `This payment could not be recorded${this.#open ? " for certain" : ""}. Retry with the same payment`, { cause: error });
        }
        if (Number(row.seq) === state.seq && row.head === state.head) return row;
        if (Number(row.seq) !== entry.seq || row.head !== entry.head) {
          this.#halt("it recorded something else than it was asked to");
          this.#active();
        }
        await this.#accept(state, entry);
        return row;
      }
    });
  }

  /** From here on the change counts for this process. Nobody hears of it before the copy is saved too. */
  async #accept(state: Active, entry: WitnessEntry): Promise<void> {
    [state.seq, state.head] = [entry.seq, entry.head];
    this.#uncopied.push(entry);
    await this.#copy().catch((error) => {
      throw new CanonError("UPSTREAM_UNAVAILABLE", "This payment could not be recorded. Retry with the same payment", { cause: error });
    });
  }

  #witnessTime(): number {
    if (!this.#clocks) throw new Error("the witness has not told the time yet");
    return this.#clocks.witness + (performance.now() - this.#clocks.steady);
  }

  /**
   * Finds out whether a change without a reply was made. The fence states the history from before it. If the fence gets
   * in, the change was not made and never can be. If it is refused, the history has to be the one that the change makes.
   */
  async #resolve(): Promise<void> {
    const { before, entry, fences } = this.#open as OpenChange;
    const state = this.#state;
    if (state.is !== "active") return void (this.#open = null);
    const beat = (at: { seq: number; head: string }) => this.#query("SELECT * FROM canon_witness.beat($1, $2, $3, $4)", [this.#holder, state.epoch, at.seq, at.head]);
    const known = async (at: { seq: number; head: string }) => {
      try {
        await beat(at);
        return true;
      } catch (error) {
        if (codeOf(error) === "CW004") return false;
        throw error;
      }
    };
    for (let tries = 0; tries < 5; tries++) {
      // The fence may be in as well, if its own reply was lost.
      for (const made of [entry, ...fences])
        if (await known(made)) {
          this.#open = null;
          return this.#accept(state, made);
        }
      if (!(await known(before))) continue;
      // Operators may have added something since.
      await this.#follow(before);
      const about = { seq: before.seq + 1, kind: "fence", key: "", data: "" };
      const signed = { ...about, head: nextHead(before.head, about) };
      const { at, signature, actor } = await this.#sign(before.head, signed);
      const fence = { ...signed, actor };
      fences.push(fence);
      try {
        await this.#query("SELECT * FROM canon_witness.fence($1, $2, $3, $4, now() + interval '5 seconds', $5, $6)", [this.#holder, state.epoch, before.seq, before.head, at, signature]);
      } catch (error) {
        // The change itself, or something by an operator, got in first.
        if (codeOf(error) === "CW004") continue;
        throw error;
      }
      this.#open = null;
      return this.#accept(state, fence);
    }
    this.#halt("its history changed");
  }
}
