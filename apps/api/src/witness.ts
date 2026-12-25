import { createHash, randomUUID } from "node:crypto";
import { CanonError, type OperatorList } from "@canon/core";
import type { FastifyBaseLogger } from "fastify";
import type { Client } from "pg";
import { OperatorSession, Operators, Past, type Pin, checkOperators, isSigned, readLists, readSigned } from "./authority.js";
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
export const WITNESS_VERSION = 5;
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

/**
 * What an import puts back: every payment, decision and correction in a copy of the history. The same records always
 * give the same text, so that two people can compare its hash.
 */
export function canonicalRecords(records: Pick<WitnessEntry, "kind" | "key" | "data">[]): { text: string; digest: string } {
  const lines = new Set(records.filter(({ kind }) => RECORDS.includes(kind)).map(({ kind, key, data }) => `${RECORDS.indexOf(kind)}${kind}\t${key}\t${data}`));
  const text = [...lines].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map((line) => line.slice(1)).join("\n");
  return { text, digest: createHash("sha256").update(text).digest("hex") };
}

/**
 * After a loss, whether two operators approved an import that put back every record that our copy has. `at` is the last
 * entry on which the witness and our copy agree, so an import from before the loss does not count.
 */
export async function importedSince(store: Store, read: ReadEntries, at: { seq: number }): Promise<boolean> {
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
  return imported && (await store.witnessedPayments()).every((record) => theirs.get(`${record.kind} ${record.key}`) === meaning(record));
}

/** What this witness is. One from before versions existed cannot say, and counts as version 1. */
export async function aboutWitness(query: (text: string) => Promise<{ rows: unknown[] }>): Promise<{ version: number; deployment: string | null }> {
  const [{ known }] = (await query("SELECT to_regprocedure('canon_witness.about()') IS NOT NULL AS known")).rows as [{ known: boolean }];
  if (!known) return { version: 1, deployment: null };
  const [about] = (await query("SELECT * FROM canon_witness.about()")).rows as [{ version: number; deployment: string }];
  return about;
}

/** For the commands of an operator. Refuses to go on if anything that operators did cannot be believed. */
export const openSession = (query: (text: string, values?: unknown[]) => Promise<unknown[]>, pin: Pin): Promise<OperatorSession> => {
  const entries = readEntries(async (text, values) => ({ rows: await query(text, values) }));
  let [seq, head] = [0, GENESIS];
  const read = async (after: number) => {
    const found = await entries(after);
    for (const entry of found) {
      if (entry.seq !== seq + 1 || entry.head !== nextHead(head, entry)) throw new Error("Refused: the history of the witness does not add up");
      [seq, head] = [entry.seq, entry.head];
    }
    return found;
  };
  return OperatorSession.open(query, { read, page: PAGE, pin, version: WITNESS_VERSION, genesis: GENESIS });
};

/** `CW…` is a definite no from the witness. Anything else that goes wrong leaves open whether the change was made. */
const codeOf = (error: unknown) => {
  const { code } = (error ?? {}) as { code?: string };
  return code?.startsWith("CW") ? code : null;
};
class Unknown extends Error {}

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

  constructor(
    readonly url: string,
    readonly store: Store,
    readonly log: FastifyBaseLogger,
    /** Refuse to work with a witness that does not insist on a standby. */
    readonly requireStandby: boolean,
    readonly rules: Rules,
  ) {}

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
      "SELECT * FROM canon_witness.register($1, $2, $3, $4, $5, $6, $7, $8, $9)", [payment.key, payment.validBefore, terms, isNew],
    ));
  }

  async registerLate(payment: Registration, { transactionHash, logIndex, blockNumber, blockHash }: Evidence): Promise<Standing | null> {
    this.#assertClaims();
    const [terms, proof] = [termsOf(payment), [transactionHash, logIndex, blockNumber, blockHash]];
    return this.#standing(payment.key, await this.#change(
      ({ epoch }) => ({ kind: "late", key: payment.key, data: [payment.validBefore, epoch, terms, ...proof].join(" ") }),
      "SELECT * FROM canon_witness.register_late($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)", [payment.key, payment.validBefore, terms, ...proof],
    ));
  }

  async decide(payment: Registration, decision: Decision, contentHash: string | null): Promise<Standing | null> {
    if (decision === "void") this.#assertClaims();
    const row = await this.#change(() => ({ kind: "decide", key: payment.key, data: `${decision} ${contentHash ?? ""}` }), "SELECT * FROM canon_witness.decide($1, $2, $3, $4, $5, $6, $7, $8)", [payment.key, decision, contentHash]);
    return this.#standing(payment.key, row);
  }

  async correct(key: string, transactionHash: string, hash: string): Promise<{ transactionHash: string; hash: string }> {
    const row = await this.#change(() => ({ kind: "correct", key, data: `${transactionHash} ${hash}` }), "SELECT * FROM canon_witness.correct($1, $2, $3, $4, $5, $6, $7, $8)", [key, transactionHash, hash]);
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
        const problem = await check(entry);
        if (problem) return this.#halt(`what operators did cannot be believed. Entry ${entry.seq}: ${problem}`);
        [at.seq, at.head] = [entry.seq, entry.head];
        this.#uncopied.push(entry);
      }
      await this.#copy();
      if (entries.length < PAGE) return;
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
    return problem?.why ?? this.rules.problem(this.#operators.current as OperatorList);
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
    let { problem, ...at } = await compareHistories(this.store, read, true);
    if (problem && (await importedSince(this.store, read, at))) {
      this.log.warn({ problem }, "operators put lost records back into the witness. All that our copy has is there, so it starts again from the witness's history");
      await this.store.startWitnessCopy(async (save) => {
        for (let after = 0; ; ) {
          const entries = await read(after);
          await save(entries);
          if (entries.length < PAGE) return;
          after = (entries.at(-1) as WitnessEntry).seq;
        }
      });
      ({ problem, ...at } = await compareHistories(this.store, read, true));
    }
    if (problem) return this.#halt(problem);
    const { operators, problem: wrong, ...seen } = await checkOperators((text, values) => this.#query(text, values), read, PAGE);
    if (wrong) return this.#halt(`what operators did cannot be believed: ${wrong}`);
    if (seen.seq !== at.seq || (seen.head ?? GENESIS) !== at.head) return this.#wait("its history grew while this instance was starting");
    this.#operators = operators;
    const why = this.#listProblem() ?? (operators.current?.deployment === about.deployment ? null : "its list of operators is for another deployment");
    if (why) return this.#wait(why);
    const epoch = randomUUID();
    const [row] = (await this.#query("SELECT * FROM canon_witness.open($1, $2, $3)", [this.#holder, epoch, WITNESS_VERSION])) as [Row];
    const entry = { seq: Number(row.seq), kind: "open", key: epoch, data: String(row.held), actor: "api" };
    // Someone else may have been first between the comparison and the start.
    if (entry.seq !== at.seq + 1 || row.head !== nextHead(at.head, entry)) return this.#wait("its history grew while this instance was starting");
    await operators.follow({ ...entry, head: row.head as string }, new Past([], new Map()), undefined, new Map());
    if (!this.#inStep(Number(row.now_ms))) return;
    await this.store.copyWitness([{ ...entry, head: row.head as string }]);
    if (this.requireStandby && !(await this.#query("SELECT current_setting('synchronous_standby_names') <> '' AS yes"))[0]?.yes) return this.#wait("it has no synchronous standby");
    this.#state = { is: "active", blocked: null, epoch, minValidBefore: Number(row.min_valid_before), deployment: row.deployment as string, seq: entry.seq, head: row.head as string };
    this.log[Number(row.held) ? "warn" : "info"]({ epoch, held: Number(row.held) }, "paid calls are possible. Payments that were taken but not decided wait for operators");
  }

  /**
   * Makes one change, and copies it before anyone hears of it. Null if the payment was never registered. Asking again
   * after a lost reply is safe, because the first change about a payment is what every later call returns.
   */
  #change(describe: (state: Active) => Pick<WitnessEntry, "kind" | "key" | "data">, sql: string, values: unknown[]): Promise<Row | null> {
    return this.#exclusive(async () => {
      for (let tries = 1; ; tries++) {
        if (this.#open || this.#uncopied.length) await this.#tick();
        const state = this.#active();
        const about = { ...describe(state), seq: state.seq + 1, actor: "api" };
        const entry: WitnessEntry = { ...about, head: nextHead(state.head, about) };
        let row: Row;
        try {
          [row] = (await this.#query(sql, [this.#holder, state.epoch, state.seq, state.head, new Date(this.#witnessTime() + CALL_MS).toISOString(), ...values])) as [Row];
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
      const fence = { ...about, actor: "api", head: nextHead(before.head, about) };
      fences.push(fence);
      try {
        await this.#query("SELECT * FROM canon_witness.fence($1, $2, $3, $4, now() + interval '5 seconds')", [this.#holder, state.epoch, before.seq, before.head]);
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
