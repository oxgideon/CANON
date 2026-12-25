import { createHash } from "node:crypto";
import { type Agreed, type ChainContext, type Confirmation, Journal, type KeeperClient, type OperatorList, REVIEWED_USDG_CODE, type RefundRecord, type Reopen, type Statement, type Verdict, attestationSchema, attestationTypedData, canonicalJson, checkAttestation, claimOf, companyOf, contentHash, journalSigner, journalTypedData, judge, openText, paymentId, paymentNonce, proposalHash, randomNonce, refundNonce, rpcLevel, signerOf } from "@canon/core";
import type { ReleaseAnswer, ReleaseRequest } from "@canon/api/release";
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
const PACE = { beat: 3_000, work: 5_000, retry: 30_000, compare: 5_000 };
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
  /** The two keepers, first and second. Without them it only completes decisions. */
  keepers?: [KeeperClient, KeeperClient] | null;
  /** Only tests on a local chain change this, because its USDG is a stand-in. */
  code?: Hex;
  /** In milliseconds. Only tests are in a hurry. */
  pace?: Partial<typeof PACE>;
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

/** The keepers say something that cannot be true. Waiting does not help. */
class Disagreement extends Error {}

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
    this.#pace = { ...PACE, ...options.pace };
    if (options.chains.length < 2) throw new Error("The checker needs two providers");
    this.#journals = [this.#newJournal(0), this.#newJournal(1)];
  }

  start(): void {
    const every = (ms: number, work: () => Promise<unknown>) => {
      const tick = () => void work().catch((err) => this.options.log.warn({ err }, "the checker could not go on")).finally(() => {
        if (!this.#closed) this.#timers.push(setTimeout(tick, ms));
        this.#timers = this.#timers.slice(-6);
      });
      this.#timers.push(setTimeout(tick, 0));
    };
    every(this.#pace.beat, () => this.beat());
    every(this.#pace.work, () => this.work());
    if (this.options.keepers) every(this.#pace.compare, () => this.compare());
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
    if (what === "response" || what === "refund" || what === "void") {
      const against = await this.#againstKeepers(key, what, rest[0]);
      if (against) return against;
    }
    await this.#exclusive(() => this.#write(async () => {
      // Whatever was decided meanwhile stands.
      const [now] = await this.#query("SELECT why, seq FROM canon_witness.work(0, 10, $1) WHERE seq = $2", [key, seq]);
      if (!now) return null;
      return { name: "confirm", kind: what === "correct" ? "correct" : "decide", key, data: what === "correct" ? rest.join(" ") : data, values: [key, seq] };
    }));
    return { done: true };
  }

  /** A witness that lost a decision must not make another one. The keepers can still have it. */
  async #againstKeepers(key: string, what: string, hash: string | undefined): Promise<CheckerAnswer | null> {
    if (!this.options.keepers || !this.#list.terms.register) return null;
    try {
      await (this.#comparing = this.#comparing.catch(() => {}).then(() => this.#followKeeper(0, this.#journals[0])));
    } catch (error) {
      return waits(`the first keeper cannot be asked: ${(error as Error).message}`);
    }
    const known = this.#journals[0].known.get(paymentId(key));
    if (known?.refund && what !== "refund") return never("the keepers have a refund on record for this payment");
    if (known?.response && !known.unreadable && !(what === "response" && known.response.bundle.proposal.content === `0x${hash}`)) return never("the keepers have a response on record for this payment, and this is something else");
    return null;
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
    const checked = await checkAttestation(envelope, this.options.responseSigner, { expectedChainId: this.#list.chainId });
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

  // --------------------------------------------------------------------------------------------------- the keepers

  /**
   * Confirms to the keepers that a response is the one that the witness decided on, that it was paid for, and that the
   * payer can open what the keepers get. It confirmed the decision itself before, against both of its providers.
   */
  release = async ({ key, proposal, apiSignature, text, sealed, binding, secret }: ReleaseRequest): Promise<ReleaseAnswer> => {
    const [no, wait] = [(why: string) => ({ done: false, waits: false, why }) as const, (why: string) => ({ done: false, waits: true, why }) as const];
    if (this.status !== "active") return wait(this.status);
    try {
      const { register } = this.#list.terms;
      if (!register) return wait("the operators have named no keepers");
      const place = { deployment: this.#list.deployment, chainId: this.#list.chainId };
      const payment = paymentId(key);
      const content = contentHash(text);
      if ((await journalSigner("Proposal", place, proposal, apiSignature)) !== register.api) return no("the API did not sign this proposal");
      if (proposal.payment !== payment || proposal.content !== content || proposal.cipher !== contentHash(sealed)) return no("the proposal is about something else");
      const now = Date.now() / 1000;
      if (proposal.issuedAt > now + 60 || proposal.expiresAt <= now) return wait("the proposal is not from now");
      const [known] = await this.#exclusive(async () => {
        await this.#sync();
        return this.#query("SELECT decision, content_hash, terms, valid_before FROM canon_witness.payment($1)", [key]);
      });
      if (known?.decision !== "response" || `0x${known.content_hash}` !== content) return no("the witness decided something else");
      const envelope = JSON.parse(text);
      const checked = await checkAttestation(envelope, this.options.responseSigner, { expectedChainId: place.chainId });
      const claim = this.#claim({ key, terms: known.terms as string, validBefore: Number(known.valid_before) });
      if (!checked.valid || !claim || envelope.attestation.paymentAuthorizationNonce !== claim.nonce || envelope.endpoint !== proposal.endpoint || canonicalJson(envelope) !== text) return no("the response is not one for this payment");
      if (paymentNonce(binding, secret) !== claim.nonce) return no("the payment was not made from this secret");
      if ((await openText(sealed, secret, payment).catch(() => null)) !== text) return no("the payer could not open what the keepers would get");
      const verdict = await this.#judge(claim, { hint: envelope.attestation.paymentTransactionHash });
      if (verdict.is === "waiting" || verdict.is === "unclear") return wait(verdict.why);
      if (verdict.is !== "paid" || !this.#operators.vaults.includes(claim.payTo as Address)) return no("the chain does not show this payment");
      const confirmation: Confirmation = { proposal: proposalHash(place, proposal), payment, content, transaction: verdict.place.transactionHash as Hex, epoch: proposal.epoch, expiresAt: proposal.expiresAt };
      const checkerSignature = (await this.options.signer.sign(journalTypedData("Confirmation", place, confirmation) as never)) as Hex;
      return { done: true, bundle: { key, proposal, apiSignature, confirmation, checkerSignature } };
    } catch (error) {
      return wait(`it could not be checked: ${(error as Error).message}`);
    }
  };

  #newJournal = (i: 0 | 1): Journal => {
    const keeper = this.options.keepers?.[i];
    return new Journal(this.options.pin, { sealed: async (payment) => keeper?.text(payment as Hex) ?? null, archive: async (hash) => keeper?.archive(hash) ?? null, wasList: (version, hash) => this.#operators.isList(version, hash) });
  };
  #journals: [Journal, Journal];
  #compared = [0, 0];
  #comparing: Promise<unknown> = Promise.resolve();
  /** What the keepers were told last, so that nothing is said twice. */
  #disagreed: string | null = null;

  /** Reads what is new at one keeper. Throws a `Disagreement` if it can only be wrong. */
  async #followKeeper(i: 0 | 1, journal: Journal): Promise<Journal> {
    const keeper = (this.options.keepers as [KeeperClient, KeeperClient])[i];
    const state = await keeper.state();
    if (state.seq < journal.seq || (state.seq === journal.seq && state.head !== journal.head)) throw new Disagreement(`the journal of keeper ${i + 1} went back or was changed: it had entry ${journal.seq}, and has ${state.seq}`);
    while (journal.seq < state.seq) {
      const entries = await keeper.entries(journal.seq);
      if (!entries.length) throw new Error(`keeper ${i + 1} does not show its whole journal`);
      for (const entry of entries) {
        const problem = await journal.follow(entry);
        if (problem) throw new Disagreement(`entry ${entry.seq} of keeper ${i + 1} cannot be believed: ${problem}`);
      }
    }
    return journal;
  }
  /**
   * Whether the witness decided the same, for every outcome that is new in the journal. It can have lost one of the first
   * `agreed`, for which two operators have signed since. It never has anything else.
   */
  async #sameAsWitness(journal: Journal, from: number, agreed = journal.agreed): Promise<void> {
    for (const [i, { kind, payment }] of journal.recorded.entries()) {
      if (i < from) continue;
      const known = journal.known.get(payment);
      const key = kind === "response" ? known?.response?.bundle.key : known?.refund && (JSON.parse(known.refund.body) as Agreed<RefundRecord>).statement.key;
      const [row] = await this.#exclusive(async () => {
        await this.#sync();
        return this.#query("SELECT decision, content_hash, disproved FROM canon_witness.payment($1)", [key]);
      });
      const same = kind === "response" ? row?.decision === "response" && `0x${row.content_hash}` === known?.response?.bundle.proposal.content : row?.decision === "refund" || row?.disproved === true || known?.unreadable === true;
      if (!same && !row?.decision && i < agreed) {
        this.options.log.warn({ key, kind }, "the witness lost this decision, and the keepers have it. It stands");
        continue;
      }
      if (!same) throw new Disagreement(`the keepers have a ${kind} for ${key}, and the witness has ${row?.decision ?? "no decision"}`);
    }
  }

  /**
   * Compares both journals with each other and with the witness, and tells the keepers how far they are the same. If they
   * are not, it stops the first keeper, and only two operators together with this checker can let it go on.
   */
  compare = (): Promise<void> => {
    const next = this.#comparing.catch(() => {}).then(async () => {
      const { keepers, signer } = this.options;
      if (!keepers || this.status !== "active" || !this.#list.terms.register) return;
      let journal: Journal | undefined;
      try {
        for (const i of [1, 0] as const) {
          journal = await this.#followKeeper(i, this.#journals[i]);
          // One that is stopped does not know yet what operators agree to. The second hears of it a moment after the first.
          if (journal.frozen !== null) continue;
          await this.#sameAsWitness(journal, this.#compared[i] as number);
          this.#compared[i] = journal.recorded.length;
        }
        const [first, second] = this.#journals;
        if (!first.knows(second.seq, second.head)) throw new Disagreement("the two keepers have different histories");
        this.#disagreed = null;
        for (const [i, { frozen, epoch, seq, head, outcomes, place }] of [first, second].entries()) {
          if (frozen !== null) continue;
          const message = { epoch, seq, head, outcomes, issuedAt: Math.floor(Date.now() / 1000) };
          const answer = await keepers[i as 0 | 1].checkpoint({ message, signature: (await signer.sign(journalTypedData("Checkpoint", place, message) as never)) as Hex });
          if (!answer.ok) this.options.log[answer.waits ? "warn" : "error"]({ keeper: i + 1, why: answer.why }, "a keeper does not accept what the checker found");
        }
      } catch (error) {
        if (!(error instanceof Disagreement)) throw error;
        const why = error.message;
        if (this.#disagreed !== why) this.options.log.error({ why }, "the keepers and the witness contradict each other. People have to look at it");
        this.#disagreed = why;
        const state = await keepers[0].state();
        if (state.frozen !== null) return;
        const message = { request: randomNonce() as Hex, epoch: state.epoch, reason: why.slice(0, 480) };
        await keepers[0].freeze({ message, signature: (await signer.sign(journalTypedData("Freeze", { deployment: state.deployment, chainId: state.chainId }, message) as never)) as Hex });
      }
    });
    this.#comparing = next;
    return next;
  };

  /**
   * Signs that a journal may go on, if two operators agreed to it and all of its outcomes are those of the witness. What
   * it knew of the journals before does not count any more, because the operators looked at what happened.
   */
  reopen = async (agreed: Agreed<Statement>): Promise<{ done: true; checkerSignature: Hex } | { done: false; why: string }> => {
    if (this.status !== "active" || !this.options.keepers) return { done: false, why: this.status };
    try {
      return await (this.#comparing = this.#comparing.catch(() => {}).then(async () => {
        // From the start, and forgets nothing of what it knew until all of this is in order. Anyone can ask.
        const journal = await this.#followKeeper(0, this.#newJournal(0));
        await this.#sameAsWitness(journal, 0, Number.POSITIVE_INFINITY);
        const { statement } = agreed;
        if (statement.outcomes !== journal.outcomes || statement.epoch !== journal.epoch) throw new Error("the operators signed for another journal");
        const message: Reopen = { statement: contentHash(canonicalJson(statement)), epoch: journal.epoch, seq: journal.seq, head: journal.head, outcomes: journal.outcomes };
        const checkerSignature = (await this.options.signer.sign(journalTypedData("Reopen", journal.place, message) as never)) as Hex;
        const entry = journal.next("reopen", "", agreed.approval.requestId, canonicalJson({ ...agreed, checkerSignature }));
        const problem = await journal.follow(entry, false);
        if (problem) throw new Error(problem);
        this.#journals = [journal, this.#newJournal(1)];
        this.#compared = [journal.recorded.length, 0];
        this.#disagreed = null;
        return { done: true as const, checkerSignature };
      })) as { done: true; checkerSignature: Hex };
    } catch (error) {
      return { done: false, why: (error as Error).message };
    }
  };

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
