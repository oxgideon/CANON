import { createHash } from "node:crypto";
import { type OperatorList, REVIEWED_USDG_CODE, type Verdict, attestationSchema, attestationTypedData, type ChainContext, claimOf, companyOf, judge, refundNonce, rpcLevel, signerOf, verifyCanonicalEnvelope } from "@canon/core";
import { Operators, Past, type Pin, checkOperators, isSigned } from "@canon/api/authority";
import { type CheckerAnswer, GENESIS, type HistorySigner, PAGE, Proofs, WITNESS_VERSION, chained, entryTypedData, importedBy, isProposed, nextHead, readEntries } from "@canon/api/witness";
import type { Client } from "pg";
import type { Address, Hex } from "viem";

/**
 * Finds out for itself what became of each payment, and completes a decision that the API or two operators proposed if the
 * chain shows the same. It has a login, a key and two providers of its own. It cannot propose, release or approve
 * anything, so it decides nothing alone either.
 *
 * It believes nothing that it did not check: the whole history of the witness, who made each entry, and the operators'
 * list. What the API says about a payment is where it starts to look, and never what it goes by.
 */

const [CALL_MS, QUERY_MS] = [5_000, 6_000];
/** `retry`: how long to leave something alone about which nothing could be said. */
const PACE = { beat: 3_000, work: 5_000, retry: 30_000 };
/** A client agrees to 900 seconds at most, and clocks may differ by 60. */
const MAX_VALIDITY = 960;

export interface Log {
  info(about: object, message: string): void;
  warn(about: object, message: string): void;
  error(about: object, message: string): void;
}
export interface Options {
  witnessUrl: string;
  pin: Pin;
  signer: HistorySigner;
  chains: ChainContext[];
  responseSigner: Address;
  confirmations: number;
  production: boolean;
  log: Log;
  /** Only tests on a local chain change this, because its USDG is a stand-in. */
  code?: Hex;
  /** In milliseconds. Only tests are in a hurry. */
  pace?: typeof PACE;
}
export type Text = { text?: string | undefined; endpoint?: string | undefined; attestation?: string | undefined };

type Row = Record<string, unknown>;
interface Work {
  why: "api" | "operators" | "final" | "refund";
  key: string;
  data: string;
  seq: number;
  validBefore: number;
  terms: string;
  registered: number;
  facts: Record<string, string>;
}
const codeOf = (error: unknown) => {
  const { code } = (error ?? {}) as { code?: string };
  return code?.startsWith("CW") ? code : null;
};
const waits = (why: string): CheckerAnswer => ({ done: false, waits: true, why });
const never = (why: string): CheckerAnswer => ({ done: false, waits: false, why });
const small = (value: string) => value.toLowerCase();
const factOf = (to: string, units: string, { transactionHash, logIndex, blockNumber, blockHash }: Extract<Verdict, { is: "paid" }>["place"]) => [small(to), units, transactionHash, logIndex, blockNumber, blockHash].join(" ");

export class Checker {
  #connection: Promise<Client> | null = null;
  #turn: Promise<unknown> = Promise.resolve();
  #at = { seq: 0, head: GENESIS };
  #newProofs = (): Proofs => new Proofs(importedBy((text, values) => this.#query(text, values)));
  #operators = new Operators();
  #proofs = this.#newProofs();
  /** Set for good once something about the history was false. Only people can say what happened. */
  #broken: string | null = null;
  /** Why nothing can be recorded for now. */
  #idle: string | null = "it has not read the history yet";
  #frozen = false;
  #timers: NodeJS.Timeout[] = [];
  #closed = false;
  readonly #pace: typeof PACE;
  readonly #busy = new Map<string, Promise<unknown>>();
  readonly #later = new Map<string, number>();
  /** What was reported, so that the same thing is not reported each time. */
  readonly #told = new Map<string, string>();

  constructor(readonly options: Options) {
    this.#pace = options.pace ?? PACE;
    if (options.chains.length < 2) throw new Error("The checker needs two providers");
  }

  start(): void {
    const every = (ms: number, work: () => Promise<unknown>) => {
      const tick = () => void work().catch((err) => this.options.log.warn({ err }, "the checker could not go on")).finally(() => {
        if (!this.#closed) this.#timers.push(setTimeout(tick, ms));
        this.#timers = this.#timers.slice(-4);
      });
      this.#timers.push(setTimeout(tick, 0));
    };
    every(this.#pace.beat, () => this.beat());
    every(this.#pace.work, () => this.work());
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    await Promise.allSettled([...this.#busy.values()]);
    await this.#exclusive(async () => this.#disconnect());
  }

  get status(): string {
    return this.#broken ? `stopped: ${this.#broken}` : this.#idle ? `waiting: ${this.#idle}` : "active";
  }

  // -------------------------------------------------------------------------------------------------- the witness

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#turn.then(work);
    this.#turn = next.catch(() => {});
    return next;
  }

  #disconnect(): void {
    const old = this.#connection;
    this.#connection = null;
    void old?.then((client) => (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy(), () => {});
  }

  async #query(text: string, values: unknown[] = []): Promise<Row[]> {
    this.#connection ??= (async () => {
      const { default: pg } = await import("pg");
      const client = new pg.Client({ connectionString: this.options.witnessUrl, connectionTimeoutMillis: CALL_MS, query_timeout: QUERY_MS, statement_timeout: CALL_MS, keepAlive: true, application_name: "canon checker" });
      client.on("error", () => this.#disconnect());
      await client.connect();
      return client;
    })();
    try {
      return (await (await this.#connection).query(text, values)).rows as Row[];
    } catch (error) {
      // What a lost reply was about shows when the history is read again.
      if (!codeOf(error)) this.#disconnect();
      throw error;
    }
  }

  /** Says that the checker is there, once it has read and checked everything that is new. */
  beat = (): Promise<void> => this.#exclusive(async () => {
    if (this.#broken || this.#closed) return;
    try {
      await this.#sync();
      if (!this.#idle && !this.#frozen && !this.#proofs.byKey.checker) await this.#write(async () => ({ name: "adopt", kind: "check", key: "", data: "", values: [] }));
      if (!this.#idle) await this.#query("SELECT * FROM canon_witness.heartbeat($1)", [WITNESS_VERSION]);
    } catch (error) {
      this.#wait(`the witness cannot be used: ${(error as Error).message}`);
    }
  });

  #wait(why: string): void {
    if (this.#idle !== why) this.options.log.error({ why }, "the checker confirms nothing for now");
    this.#idle = why;
  }
  #stop(why: string): never {
    this.#broken = why;
    this.options.log.error({ why }, "the history of the witness cannot be believed, so the checker stopped. People have to look at it");
    throw new Error(why);
  }

  async #sync(): Promise<void> {
    if (this.#broken) throw new Error(this.#broken);
    const query = (text: string, values?: unknown[]) => this.#query(text, values);
    const [about] = (await query("SELECT * FROM canon_witness.about()")) as [{ version: number; deployment: string }];
    if (Number(about.version) !== WITNESS_VERSION) return this.#wait(`the witness has version ${about.version}, and this checker needs version ${WITNESS_VERSION}`);
    const read = readEntries(async (text, values) => ({ rows: await query(text, values) }));
    // The last entry that it knows has to be there still. If not, the witness went back or was changed.
    const known = this.#at;
    if (known.seq && (await read(known.seq - 1))[0]?.head !== known.head) this.#stop("the witness no longer has the history that the checker knows");
    for (let more = true; more; ) {
      const entries = await read(this.#at.seq);
      more = entries.length === PAGE;
      // What operators did can be about anything before, so then it reads all of it again.
      if (this.#at.seq === 0 || entries.some(isSigned)) {
        await this.#readAll(known);
        break;
      }
      const at = { ...this.#at };
      for (const entry of entries) {
        if (entry.seq !== at.seq + 1 || entry.head !== nextHead(at.head, entry)) this.#stop("the history does not add up");
        const problem = (await this.#proofs.before(entry, at.head, this.#operators)) ?? (await this.#operators.follow(entry, new Past([], new Map()), undefined, new Map()));
        if (problem) this.#stop(`entry ${entry.seq}: ${problem}`);
        this.#proofs.after(entry, this.#operators);
        [at.seq, at.head] = [entry.seq, entry.head];
      }
      const problem = more ? null : await this.#proofs.end();
      if (problem) this.#stop(problem);
      this.#at = at;
    }
    const why = this.#listProblem(about.deployment);
    if (why) return this.#wait(why);
    const [state] = await query("SELECT * FROM canon_witness.heartbeat($1)", [WITNESS_VERSION]);
    this.#frozen = state?.frozen === true;
    if (this.#idle) this.options.log.info({ entry: this.#at.seq }, "the checker is ready");
    this.#idle = null;
  }

  async #readAll(known: { seq: number; head: string }): Promise<void> {
    const query = (text: string, values?: unknown[]) => this.#query(text, values);
    const proofs = this.#newProofs();
    const read = chained(query);
    let same = known.seq === 0;
    const { operators, problem, ...at } = await checkOperators(query, async (after) => {
      const entries = await read(after);
      same ||= entries.some(({ seq, head }) => seq === known.seq && head === known.head);
      return entries;
    }, PAGE, GENESIS, proofs);
    if (!same) this.#stop("the witness no longer has the history that the checker knows");
    if (problem) this.#stop(problem);
    [this.#operators, this.#proofs, this.#at] = [operators, proofs, at];
  }

  /** Why the newest list of operators does not let this checker go on. */
  #listProblem(deployment: string): string | null {
    const { pin, signer, chains, production } = this.options;
    const problem = this.#operators.pinProblem(pin);
    if (problem?.lost) this.#stop(problem.why);
    if (problem) return problem.why;
    const list = this.#list;
    if (list.deployment !== deployment) return "the list of operators is for another deployment";
    if (!list.terms.checker) return "the operators have approved no key for the checker";
    if (signer.address && signer.address !== list.terms.checker) return "this checker's key is not the one that the operators approved";
    if (chains.some(({ config }) => config.chainId !== list.chainId)) return `the list of operators is for chain ${list.chainId}`;
    if (production) {
      const companies = chains.map(({ config }) => companyOf(list, config.rpcUrl));
      if (companies.some((company) => !company) || new Set(companies).size !== companies.length) return "the checker's providers have to be different companies on the list of operators";
      if (rpcLevel(list, Date.now() / 1000) < 1) return "the operators have no valid record that shows how independent the providers of the chain are";
    }
    return null;
  }
  get #list(): OperatorList {
    return this.#operators.current as OperatorList;
  }

  /**
   * Adds one entry to exactly the history that it knows. `describe` is asked again whenever that has grown. Afterwards it
   * reads what is really there, so nobody relies on a reply.
   */
  async #write(describe: () => Promise<{ name: string; kind: string; key: string; data: string; values: unknown[] } | null>): Promise<void> {
    for (let tries = 0; ; tries++) {
      const wanted = await describe();
      if (!wanted) return;
      const { name, values, ...entry } = wanted;
      const next = { seq: this.#at.seq + 1, ...entry };
      const { deployment, chainId, terms } = this.#list;
      const proposed = { deployment, chainId, seq: next.seq, previous: this.#at.head, head: nextHead(this.#at.head, next), at: Math.floor(Date.now() / 1000), key: terms.checker as Address, actor: "checker" } as const;
      const signature = await this.options.signer.sign(entryTypedData(proposed));
      if (!(await isProposed(proposed, signature))) throw new Error("the entry was not signed with the key that operators approved");
      const all = [WITNESS_VERSION, this.#at.seq, this.#at.head, ...values, proposed.at, signature];
      try {
        await this.#query(`SELECT * FROM canon_witness.${name}(${all.map((_, i) => `$${i + 1}`)})`, all);
      } catch (error) {
        // The API added something first.
        if (codeOf(error) !== "CW004" || tries >= 20) throw error;
        await this.#sync();
        if (this.#idle) throw new Error(this.#idle);
        continue;
      }
      return this.#sync();
    }
  }

  #fact = (key: string, kind: string, data: string): Promise<void> =>
    this.#exclusive(() => this.#write(async () => ({ name: "state_fact", kind: "fact", key, data: `${kind} ${data}`, values: [key, kind, data] })));

  /** What there is to do, or only what there is about one payment. */
  #work = (key: string | null = null): Promise<Work[]> => this.#exclusive(async () => {
    const all: Work[] = [];
    for (;;) {
      const rows = await this.#query("SELECT * FROM canon_witness.work($1, $2, $3)", [all.at(-1)?.seq ?? 0, 1_000, key]);
      all.push(...rows.map((r) => ({ why: r.why, key: r.key, data: r.data, seq: Number(r.seq), validBefore: Number(r.valid_before), terms: r.terms, registered: Number(r.registered), facts: r.facts ?? {} }) as Work));
      if (rows.length < 1_000) return all;
    }
  });

  // -------------------------------------------------------------------------------------------------- the payments

  /** One look at each payment at a time. */
  async #alone<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.#busy.get(key) ?? Promise.resolve();
    const next = before.catch(() => {}).then(work);
    this.#busy.set(key, next);
    try {
      return await next;
    } finally {
      if (this.#busy.get(key) === next) this.#busy.delete(key);
    }
  }

  /** Looks at everything that waits, whether or not anyone asks. */
  async work(): Promise<void> {
    if (this.status !== "active") return;
    const now = Date.now();
    const items = (await this.#work()).filter(({ seq }) => (this.#later.get(String(seq)) ?? 0) <= now);
    const next = async (): Promise<void> => {
      for (let item = items.shift(); item && !this.#closed; item = items.shift()) {
        const { key, seq, why } = item;
        // Only the API has the text of a response, and it asks for itself.
        if (why === "api" && /^(response|correct) /.test(item.data) && (item.facts.paid_final || item.facts.never_paid_final)) continue;
        const answer = await this.confirm(key, {}, seq);
        if (answer.done) this.#later.delete(String(seq));
        else this.#later.set(String(seq), Date.now() + this.#pace.retry);
        this.#tell(key, answer);
      }
    };
    await Promise.all(Array.from({ length: 4 }, next));
    if (this.#later.size > 100_000) this.#later.clear();
  }

  #tell(key: string, answer: CheckerAnswer): void {
    if (answer.done || answer.waits) return void this.#told.delete(key);
    if (this.#told.get(key) === answer.why) return;
    this.#told.set(key, answer.why);
    this.options.log.error({ key, why: answer.why }, "the checker refuses what was proposed. People have to look at it");
  }

  /** Looks at what is proposed about a payment, and completes it if the chain shows the same. `only`: one proposal. */
  confirm = (key: string, text: Text = {}, only: number | null = null): Promise<CheckerAnswer> => this.#guard(() => this.#alone(key, async () => {
    const items = (await this.#work(key)).filter(({ seq }) => only === null || seq === only);
    if (!items.length) return waits("nothing is proposed for this payment, or it is held");
    let answer: CheckerAnswer = waits("nothing is proposed for this payment");
    // What two people want comes first, because they know more than the API.
    for (const item of items.sort((a, b) => Number(b.why === "operators") - Number(a.why === "operators"))) {
      answer = item.why === "refund" ? await this.#refunded(item) : await this.#confirm(item, text);
      if (answer.done && item.why !== "final") return answer;
    }
    return answer;
  }));

  async #guard(work: () => Promise<CheckerAnswer>): Promise<CheckerAnswer> {
    if (this.status !== "active") return waits(this.status);
    try {
      return await work();
    } catch (error) {
      const code = codeOf(error);
      if (code === "CW012") return never(`the witness refuses it: ${(error as Error).message}`);
      return waits(code === "CW014" ? "operators stopped all payments" : `it could not be recorded: ${(error as Error).message}`);
    }
  }

  #judge = (claim: Parameters<typeof judge>[1], more: { hint?: Hex | undefined; windows?: number } = {}) =>
    judge(this.options.chains, claim, { confirmations: this.options.confirmations, code: this.options.code ?? REVIEWED_USDG_CODE, vaults: this.#operators.vaults, ...more });

  #claim({ key, terms, validBefore }: Pick<Work, "key" | "terms" | "validBefore">) {
    const claim = claimOf(key, terms, validBefore);
    return claim && claim.chainId === this.#list.chainId && this.#list.terms.assets.includes(claim.asset as Address) ? claim : null;
  }

  /**
   * What the chain shows about a payment, as facts for the witness. The recipient and the amount are those of the transfer
   * that was made, whatever was registered. Money that went anywhere but to a vault of CANON's paid for nothing.
   */
  async #findings(item: Work, hint: Hex | undefined): Promise<{ facts: Record<string, string>; seen: string | null; problem: CheckerAnswer | null }> {
    const { key, facts } = item;
    const known = facts.paid_final ?? facts.never_paid_final;
    if (known) return { facts, seen: facts.paid_final ?? null, problem: null };
    const claim = this.#claim(item);
    if (!claim) return { facts, seen: null, problem: never("this payment is not of this chain, or not in a token that the operators approved") };
    const verdict = await this.#judge(claim, { hint });
    const state = async (kind: string, data: string) => {
      // One that moved after it was seen shows as it is once it is final.
      if (kind !== "paid_seen" || !facts.paid_seen) await this.#fact(key, kind, data);
      return { facts: { ...facts, [kind]: facts[kind] ?? data }, seen: kind.startsWith("paid") ? data : null, problem: null };
    };
    if (verdict.is === "waiting" || verdict.is === "unclear") return { facts, seen: null, problem: waits(verdict.why) };
    if (verdict.is === "other") return state("paid_final", factOf(verdict.payTo, verdict.units, verdict.place));
    const { place } = verdict;
    if (verdict.is === "paid") {
      if (this.#operators.vaults.includes(claim.payTo as Address)) return state(verdict.final ? "paid_final" : "paid_seen", factOf(claim.payTo, claim.amountUnits, verdict.place));
      if (!verdict.final) return { facts, seen: null, problem: waits("it went to an address that is not a vault, and that is not final") };
      return state("never_paid_final", `elsewhere ${verdict.place.transactionHash} ${place.blockNumber} ${place.blockHash}`);
    }
    // An API that was taken over could register an earlier expiry than was signed. The payer's client agrees to no more than this.
    if (verdict.reason === "expired" && verdict.at < Math.max(claim.validBefore as number, item.registered + MAX_VALIDITY)) return { facts, seen: null, problem: waits("it was not used, and could have been signed with a later expiry than was registered") };
    return state("never_paid_final", `${verdict.reason === "expired" ? "expired -" : `${verdict.reason} ${place.transactionHash}`} ${place.blockNumber} ${place.blockHash}`);
  }

  async #confirm(item: Work, body: Text): Promise<CheckerAnswer> {
    const { key, data, why, seq } = item;
    const [what = "", ...rest] = data.split(" ");
    const given = why !== "api" ? null : what === "response" ? body.text : what === "correct" ? body.attestation : null;
    const named = typeof given === "string" ? /"paymentTransactionHash":"(0x[0-9a-f]{64})"/.exec(given)?.[1] : undefined;
    const { facts, seen, problem } = await this.#findings(item, named as Hex | undefined);
    if (problem) return problem;
    // This was only about whether an answered payment is final by now.
    if (why === "final") return facts.paid_final || facts.never_paid_final ? { done: true } : waits("it is not final yet");
    const [to = "", units = "", transaction = ""] = (seen ?? "").split(" ");
    if (what === "void" && !facts.never_paid_final) return never("the chain shows that this payment was made");
    if (what === "refund" && facts.never_paid_final) return never("the chain shows that this payment was never made, so there is nothing to refund");
    if (what === "refund" && !facts.paid_final) return waits("the payment is not final yet");
    if (what === "response" || what === "correct") {
      if (!seen) return never("the chain shows that this payment was never made");
      const claim = this.#claim(item);
      if (!claim || to !== claim.payTo || units !== claim.amountUnits) return never(`the chain shows ${units} units to ${to}, and something else is on record`);
      if (given === undefined) return waits("the API has not sent the text that this is about");
      const wrong = what === "response" ? await this.#textProblem(given as string, rest[0] as string, { nonce: claim.nonce, transaction, units, registered: item.registered }) : await this.#correctionProblem(body, rest as [string, string], { nonce: claim.nonce, transaction, isFinal: !!facts.paid_final });
      if (wrong) return wrong;
    }
    await this.#exclusive(() => this.#write(async () => {
      // Whatever was decided meanwhile stands.
      const [now] = await this.#query("SELECT why, seq FROM canon_witness.work(0, 10, $1) WHERE seq = $2", [key, seq]);
      if (!now) return null;
      return { name: "confirm", kind: what === "correct" ? "correct" : "decide", key, data: what === "correct" ? rest.join(" ") : data, values: [key, seq] };
    }));
    return { done: true };
  }

  /** The response is the one that was proposed, by the key for paid ones, about this payment, and the payment was enough. */
  async #textProblem(text: string, hash: string, { nonce, transaction, units, registered }: { nonce: string; transaction: string; units: string; registered: number }): Promise<CheckerAnswer | null> {
    if (createHash("sha256").update(text).digest("hex") !== hash) return never("another response was sent than was proposed");
    let envelope: any;
    try {
      envelope = JSON.parse(text);
    } catch {
      return never("the response cannot be read");
    }
    const checked = await verifyCanonicalEnvelope(envelope, this.options.responseSigner, { expectedChainId: this.#list.chainId });
    if (!checked.valid) return never(`the response is not valid: ${checked.reason}`);
    if (envelope.attestation.paymentAuthorizationNonce !== nonce) return never("the response names another payment");
    // It could have moved a moment ago. Then the API signs again.
    if (envelope.attestation.paymentTransactionHash !== transaction) return waits("the response names another transaction than the chain has");
    if (!this.#operators.pricesSince(registered, envelope.endpoint).includes(BigInt(units))) return never(`${units} units are not a price of ${envelope.endpoint} that the operators approved`);
    return null;
  }

  async #correctionProblem({ endpoint, attestation }: Text, [transaction, hash]: [string, string], paid: { nonce: string; transaction: string; isFinal: boolean }): Promise<CheckerAnswer | null> {
    if (!paid.isFinal) return waits("the payment is not final yet");
    if (transaction !== paid.transaction) return never("the correction names another transaction than the chain has");
    if (createHash("sha256").update(attestation as string).digest("hex") !== hash) return never("another correction was sent than was proposed");
    let parsed;
    try {
      parsed = attestationSchema.parse(JSON.parse(attestation as string));
    } catch {
      return never("the correction cannot be read");
    }
    const signer = await signerOf(attestationTypedData(endpoint ?? "", parsed), parsed.signature);
    if (signer !== this.options.responseSigner || parsed.chainId !== this.#list.chainId || parsed.paymentAuthorizationNonce !== paid.nonce || parsed.paymentTransactionHash !== transaction) return never("the correction is not a valid one for this payment");
    return null;
  }

  /** Whether a refund that two people approved is on the chain, for good. */
  async #refunded(item: Work): Promise<CheckerAnswer> {
    const { key, facts, data: wallet, registered } = item;
    const [, , asset, payer] = /^eip155:(\d+):(0x[0-9a-f]{40}):(0x[0-9a-f]{40}):/.exec(key) ?? [];
    const [vault, units] = (facts.paid_final ?? "").split(" ");
    if (!asset || !payer || !vault || !units) return waits("the payment itself is not known to be final");
    const claim = { asset, payer: wallet, nonce: refundNonce(this.#list.deployment, key), payTo: payer, amountUnits: units, validBefore: null, since: Math.floor(registered) };
    // Nobody says when it was sent, so this can be a long search.
    const verdict = await this.#judge(claim, { windows: 400 });
    if (verdict.is === "paid" && verdict.final) {
      await this.#fact(key, "refund_paid_final", factOf(payer, units, verdict.place));
      return { done: true };
    }
    if (verdict.is === "never" && verdict.reason !== "expired") return never(`the authorization of this refund was used up without paying it back: ${verdict.reason}`);
    return waits("why" in verdict ? verdict.why : "the refund is not final yet");
  }

  /** A payment that the witness has no record of. It is recorded if the chain has it for good, and then it is held. */
  late = ({ key, validBefore, terms }: { key: string; validBefore: number; terms: string }): Promise<CheckerAnswer> => this.#guard(() => this.#alone(key, async () => {
    const claim = this.#claim({ key, terms, validBefore });
    if (!claim) return never("this payment is not of this chain, or not in a token that the operators approved");
    if (!this.#operators.vaults.includes(claim.payTo as Address)) return never("it went to an address that is not a vault of CANON's");
    const verdict = await this.#judge(claim);
    if (verdict.is === "waiting" || verdict.is === "unclear") return waits(verdict.why);
    if (verdict.is === "never") return never(`it was never made: ${verdict.reason}`);
    if (verdict.is === "other") return never(`the chain shows ${verdict.units} units to ${verdict.payTo}, and not what was agreed`);
    if (verdict.late) return never("it was made after the expiry that is on record for it");
    if (!verdict.final) return waits("it was made, and no finalized block has it yet");
    const { transactionHash, logIndex, blockNumber, blockHash } = verdict.place;
    await this.#exclusive(() => this.#write(async () => {
      const [known] = await this.#query("SELECT key FROM canon_witness.payment($1)", [key]);
      if (known) return null;
      return { name: "record_late", kind: "late", key, data: [validBefore, "checker", terms, transactionHash, logIndex, blockNumber, blockHash].join(" "), values: [key, validBefore, terms, transactionHash, logIndex, blockNumber, blockHash] };
    }));
    return { done: true, evidence: { transactionHash, logIndex, blockNumber, blockHash } };
  }));
}
