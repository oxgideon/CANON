import { type Agreed, type Bundle, type Checkpoint, type Freeze, Journal, type JournalEntry, type KeeperAnswer, type KeeperClient, type KeeperState, type PublishedList, type Reader, type Recorded, type RefundRecord, type RegisterEntry, type Release, type Statement, type Unreadable, ZERO_HASH, canonicalJson, contentHash, findPayment, isTimely, journalSigner, journalTypedData, listText, paymentId, readRegister, receiptFor, registerAbi } from "@canon/core";
import pg from "pg";
import type { Address, Hex } from "viem";

/**
 * One of the two keepers. It records one outcome for each payment, and signs that it did, only after it looked at the
 * payment itself with a provider of its own. The first decides the order. The second takes over the same history, entry
 * by entry, checks all of it again, and signs as well.
 *
 * It answers from its own records and from the public register together. If the register has an outcome that the records
 * have not, the records went back, and it stops until people have looked.
 */

export interface Log {
  info(about: object, message: string): void;
  warn(about: object, message: string): void;
  error(about: object, message: string): void;
}
export interface KeeperOptions {
  number: 1 | 2;
  databaseUrl: string;
  /** The list of operators that this keeper was told to trust. */
  pin: { version: number; hash: Hex };
  /** That list itself, for a journal that is empty. */
  firstList?: string;
  signer: { address: Address | null; sign(typed: never): Promise<string> };
  /** A provider of its own. */
  client: Reader;
  confirmations: number;
  peer: KeeperClient;
  log: Log;
}
type Row = Record<string, unknown>;
const waits = (why: string) => ({ ok: false, waits: true, why }) as const;
const never = (why: string) => ({ ok: false, waits: false, why }) as const;
const PAGE = 500;
/** How far back to look for a payment that a reorganization moved. */
const WINDOWS = 12;

/** Thrown for what must not go on, and caught where a question is answered. */
class Refused extends Error {
  constructor(message: string, readonly waits = true) {
    super(message);
  }
}

export class Keeper {
  readonly #pool: pg.Pool;
  #journal: Journal;
  #turn: Promise<unknown> = Promise.resolve();
  /** Set for good once its own records were false or went back. A new start reads everything again. */
  #broken: string | null = null;
  /** Whether it has read all of its own records since it started. */
  #read = false;
  /** Whether it has seen what the other keeper has since it started. Until then its own records could be older. */
  #met = false;
  /** Why the second keeper signs nothing, in one epoch. It adds no entries of its own, or the histories would differ. */
  #held: { epoch: number; why: string } | null = null;
  /** What was read of the register: up to which entry and block, and those that do not fit to its own records. */
  #register: { last: number; root: string; block: bigint; open: RegisterEntry[] } = { last: 0, root: "", block: 0n, open: [] };
  #public = new Map<string, Release["register"]>();
  #unpublished: { from: number; waiting: Journal["recorded"] } = { from: 0, waiting: [] };
  readonly #paid = new Set<string>();

  constructor(readonly options: KeeperOptions) {
    this.#pool = new pg.Pool({ connectionString: options.databaseUrl, max: 4, connectionTimeoutMillis: 5_000, query_timeout: 10_000, statement_timeout: 8_000, application_name: `canon keeper ${options.number}` });
    this.#pool.on("error", () => {});
    this.#journal = this.#newJournal();
  }
  #newJournal = () => new Journal(this.options.pin, { sealed: (payment) => this.text(payment), archive: (hash) => this.archive(hash) });

  close = () => this.#pool.end();
  get journal(): Journal {
    return this.#journal;
  }

  // ------------------------------------------------------------------------------------------------- its own records

  #query = async (text: string, values: unknown[] = []): Promise<Row[]> => (await this.#pool.query(text, values)).rows as Row[];
  entries = async (after: number): Promise<JournalEntry[]> =>
    (await this.#query("SELECT seq, head, epoch, kind, payment, request, body FROM canon_keeper.entries_after($1, $2)", [after, PAGE])).map((row) => ({ ...(row as unknown as JournalEntry), seq: Number(row.seq), epoch: Number(row.epoch) }));
  text = async (payment: string) => ((await this.#query("SELECT canon_keeper.text_of($1) AS t", [payment]))[0]?.t ?? null) as string | null;
  archive = async (hash: string) => ((await this.#query("SELECT canon_keeper.archive_of($1) AS t", [hash]))[0]?.t ?? null) as string | null;

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#turn.then(work);
    this.#turn = next.catch(() => {});
    return next;
  }
  #stop(why: string): never {
    this.#broken = why;
    this.options.log.error({ why }, "this keeper's own records cannot be believed, so it stopped. People have to look at them");
    throw new Refused(why);
  }

  /** Reads what is new in its own records, and checks all of it. Records that lost anything end this program's work. */
  async #sync(): Promise<void> {
    if (this.#broken) throw new Refused(this.#broken);
    const [state] = (await this.#query("SELECT * FROM canon_keeper.now_at()")) as [{ seq: string; head: string }];
    if (Number(state.seq) < this.#journal.seq) this.#stop("its records went back");
    for (let more = true; more; ) {
      const entries = await this.entries(this.#journal.seq);
      more = entries.length === PAGE;
      for (const entry of entries) {
        const problem = await this.#journal.follow(entry);
        if (problem) this.#stop(`entry ${entry.seq}: ${problem}`);
      }
    }
    if (Number(state.seq) === this.#journal.seq && state.head !== this.#journal.head) this.#stop("its records were changed");
    this.#read = true;
  }

  /** Adds an entry, after everything about it was checked. `seen`: what whoever signed it had seen. */
  async #append(kind: JournalEntry["kind"], payment: string, request: string, body: string, { seen, text, expires }: { seen?: { seq: number; head: Hex }; text?: string; expires?: number } = {}): Promise<JournalEntry> {
    const entry = this.#journal.next(kind, payment, request, body);
    // Whatever is written stays. An entry that nobody could believe would end this journal.
    const problem = await this.#journal.follow(entry, false);
    if (problem) throw new Refused(problem);
    const values = [entry.seq, entry.head, entry.epoch, kind, payment, request, body, seen?.seq ?? null, seen?.head ?? null, text ?? null, expires ?? null];
    let result: unknown;
    try {
      [{ result }] = (await this.#query(`SELECT canon_keeper.append(${values.map((_, i) => `$${i + 1}`)}) AS result`, values)) as [Row];
    } catch (error) {
      // Whether it was recorded shows as soon as the records can be read again.
      throw new Refused(`the records cannot be used: ${(error as Error).message}`);
    }
    if (result !== "ok") throw new Refused(`the records refuse it: ${String(result)}`, result === "moved" || result === "frozen");
    await this.#sync();
    return entry;
  }

  async #sign(entry: JournalEntry): Promise<{ receipt: ReturnType<typeof receiptFor>; signature: Hex }> {
    const receipt = receiptFor(entry);
    const { register } = this.#journal.list.terms;
    const signature = (await this.options.signer.sign(journalTypedData("Receipt", this.#journal.place, receipt) as never)) as Hex;
    if ((await journalSigner("Receipt", this.#journal.place, receipt, signature)) !== register?.keepers[this.options.number - 1]) throw new Refused("this keeper's key is not the one that the operators approved");
    return { receipt, signature };
  }

  // ------------------------------------------------------------------------------------------------- the public register

  /** Compares what became public with its own records. Whatever is missing here was lost, so nothing new may be recorded. */
  async #compare(): Promise<void> {
    const { client, number } = this.options;
    const journal = this.#journal;
    const contract = journal.rules.findLast(({ list }) => list.terms.register)?.list.terms.register?.contract as Address;
    try {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      const rootOf = async (id: number) => (id ? (await client.readContract({ address: contract, abi: registerAbi, functionName: "getCheckpoint", args: [BigInt(id)], blockNumber: head })).root : "");
      let known = this.#register;
      // A reorganization can have replaced what was read. Then all of it is read again.
      if (known.last && (await rootOf(known.last).catch(() => null)) !== known.root) {
        known = { last: 0, root: "", block: 0n, open: [] };
        this.#public = new Map();
        // What went in there may have to go in again.
        this.#unpublished = { from: 0, waiting: [] };
      }
      const news = await readRegister(client, journal.rules, { after: known.last, toBlock: head, ...(known.last > 0 && { fromBlock: known.block }) });
      for (const { id, transaction, kind, outcomes } of news.entries) if (kind) for (const { tag, body } of outcomes) if (!this.#public.has(`${tag} ${body}`)) this.#public.set(`${tag} ${body}`, { id, transaction });
      this.#register = { last: news.last, root: news.last === known.last ? known.root : await rootOf(news.last), block: head, open: [...known.open, ...news.entries] };
    } catch (error) {
      throw new Refused(`the public register cannot be read: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
    }
    let { lost, unexplained } = journal.compare(this.#register.open);
    if ((lost.length || unexplained.length) && number === 2) {
      // The first keeper can have it already.
      await this.#catchUp();
      ({ lost, unexplained } = journal.compare(this.#register.open));
    }
    if (!lost.length && !unexplained.length) return void (this.#register.open = []);
    if (journal.frozen) return;
    const why = lost.length ? `the public register has ${lost.length} outcomes that are not on record here` : `nobody can explain entry ${unexplained[0]} of the public register`;
    if (number === 2) throw new Refused(why);
    await this.#freeze(why);
  }
  /** What people have to agree about before this can go on. */
  missing = () => this.#exclusive(async () => {
    await this.#sync();
    const { client } = this.options;
    return this.#journal.compare((await readRegister(client, this.#journal.rules, { toBlock: await client.getBlockNumber({ cacheTime: 0 }) })).entries);
  });

  async #freeze(reason: string): Promise<void> {
    this.options.log.error({ reason }, "this keeper stopped. Nothing is recorded until two operators and the checker agree");
    await this.#append("freeze", "", `stopped ${this.#journal.seq} ${this.#journal.head}`, canonicalJson({ reason }));
  }

  /** Before anything is recorded or signed. */
  async #ready(): Promise<void> {
    await this.#here();
    if (!this.#journal.rules.length) throw new Refused("this keeper has no list of operators yet");
    if (this.#journal.untrusted) throw new Refused(this.#journal.untrusted);
    await this.#compare();
    if (this.#held && this.#held.epoch === this.#journal.epoch) throw new Refused(this.#held.why);
    if (this.#journal.frozen) throw new Refused(`it is stopped: ${this.#journal.frozen}`);
  }

  async #guard<T extends object>(work: () => Promise<{ ok: true } & T>): Promise<KeeperAnswer<T>> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Refused) return error.waits ? waits(error.message) : never(error.message);
      this.options.log.warn({ err: error }, "something could not be done");
      return waits("it could not be done now");
    }
  }

  // ------------------------------------------------------------------------------------------------- what it is asked

  /** Starts a journal, or goes on with one. A second keeper takes over what the first has, and the other way round after a loss. */
  start = () => this.#exclusive(async () => {
    await this.#sync();
    const { firstList, pin, number } = this.options;
    // Asks the other one first. If that has a journal, this one lost its own.
    if (!this.#journal.seq && number === 1 && (await this.#peerState()).seq === 0) {
      if (!firstList) throw new Error("An empty journal needs the list of operators itself");
      await this.#append("list", "", `list ${pin.hash}`, canonicalJson({ document: firstList, approval: null, signatures: null }));
    }
    try {
      await this.#ready();
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      this.options.log.warn({ why: error.message }, "this keeper signs nothing for now");
    }
  });

  #peerState = (): Promise<KeeperState> => this.options.peer.state().catch((error: Error) => {
    throw new Refused(`the other keeper cannot be read: ${error.message}`);
  });
  /** Before the first keeper adds anything. After a start its own records could be older than those of the other, and then one entry would part them for good. */
  async #here(): Promise<void> {
    await this.#sync();
    if (!this.#met) await this.#catchUp();
  }

  /** Takes over what the other keeper has and this one has not. All of it is checked, and nothing but the same history will do. */
  async #catchUp(): Promise<void> {
    const { peer } = this.options;
    const state = await this.#peerState();
    if (state.seq === this.#journal.seq && state.head !== this.#journal.head) throw new Refused("the two keepers have different histories");
    if (state.seq > this.#journal.seq && this.options.number === 1) this.options.log.warn({ here: this.#journal.seq, there: state.seq }, "the second keeper has more than this one, so these records went back. They are taken over from there");
    while (this.#journal.seq < state.seq) {
      const entries = await peer.entries(this.#journal.seq);
      if (!entries.length) throw new Refused("the other keeper does not show its whole journal");
      for (const entry of entries) {
        if (entry.kind === "archive" && !(await this.archive(entry.body))) {
          const document = await peer.archive(entry.body as Hex);
          if (document === null || contentHash(document) !== entry.body) throw new Refused("the other keeper does not have its archive");
          await this.#query("SELECT canon_keeper.add_archive($1)", [document]);
        }
        const text = entry.kind === "response" ? await peer.text(entry.payment as Hex) : null;
        if (entry.kind === "response" && (text === null || contentHash(text) !== (JSON.parse(entry.body) as Bundle).proposal.cipher)) throw new Refused("the other keeper does not have the text of a response");
        // Checked on a journal of its own first, so that nothing false gets into the records.
        const problem = await this.#journal.follow(entry, false);
        if (problem) throw new Refused(`entry ${entry.seq} of the other keeper cannot be believed: ${problem}`);
        await this.#append(entry.kind, entry.payment, entry.request, entry.body, { ...(text !== null && { text }) });
      }
    }
    if (state.seq < this.#journal.seq && state.seq > 0 && !this.#journal.knows(state.seq, state.head)) throw new Refused("the two keepers have different histories");
    this.#met = true;
  }
  /** Waits for nobody, because each keeper asks the other while it is at work itself. */
  state = async (): Promise<KeeperState> => {
    if (this.#broken) throw new Refused(this.#broken);
    if (!this.#read) throw new Refused("it has not read its own records yet");
    const { seq: before } = this.#journal;
    const [stored] = (await this.#query("SELECT * FROM canon_keeper.now_at()")) as [{ seq: string }];
    if (Number(stored.seq) < before) throw new Refused("its records went back");
    const { seq, head, epoch, frozen, outcomes } = this.#journal;
    const list = this.#journal.rules.at(-1)?.list ?? null;
    return { number: this.options.number, waits: this.#journal.untrusted, deployment: list?.deployment ?? "", chainId: list?.chainId ?? 0, seq, head, epoch, frozen, outcomes, listHash: list ? contentHash(listText(list)) : ZERO_HASH };
  };
  /** The second keeper does this all the time, so that it has new lists and stops soon after the first one did. */
  follow = (): Promise<void> => this.#exclusive(async () => {
    await this.#sync();
    await this.#catchUp();
  });
  lists = async (): Promise<PublishedList[]> => {
    const lists: PublishedList[] = [];
    for (let after = 0; ; ) {
      const entries = await this.entries(after);
      for (const { seq, kind, body } of entries) (after = seq), kind === "list" && lists.push(JSON.parse(body) as PublishedList);
      if (entries.length < PAGE) return lists;
    }
  };

  /** Whether the payment is on the chain, as this keeper's own provider has it. */
  async #assertPaid(bundle: Bundle): Promise<void> {
    const { key, proposal, confirmation } = bundle;
    // For this endpoint: the same payment can be too small for another one.
    const checked = `${proposal.payment} ${proposal.endpoint}`;
    if (this.#paid.has(checked)) return;
    const { client, confirmations } = this.options;
    const found = await findPayment(client, key, this.#journal.rules, { endpoint: proposal.endpoint, hint: confirmation.transaction, confirmations, windows: WINDOWS }).catch((error: Error) => waits(`the chain cannot be asked: ${error.name}`));
    if (!("paid" in found) || !found.paid) throw new Refused(`this keeper does not see that it was paid for: ${found.why}`, found.waits);
    if (this.#paid.size > 100_000) this.#paid.clear();
    this.#paid.add(checked);
  }

  async #released(payment: string): Promise<{ ok: true } & Recorded> {
    const known = this.#journal.known.get(payment);
    if (!known?.response) throw new Refused(known?.refund ? "a refund is on record for this payment" : "there is no response on record for this payment", !known?.refund);
    if (known.unreadable) throw new Refused("the payer showed that this response cannot be read", false);
    const { entry, bundle } = known.response;
    await this.#assertPaid(bundle);
    const { receipt, signature } = await this.#sign(entry);
    return { ok: true, bundle, receipt, signature, register: this.#public.get(`${this.#journal.tag(payment)} ${receipt.body}`) ?? null };
  }

  recorded = (payment: Hex): Promise<KeeperAnswer<Recorded>> => this.#guard(() => this.#exclusive(async () => {
    await this.#ready();
    if (this.options.number === 2 && !this.#journal.known.get(payment)?.response) {
      await this.#catchUp();
      await this.#ready();
    }
    return this.#released(payment);
  }));

  /** The first keeper only. Records a response, or shows the one that is on record already. */
  respond = (bundle: Bundle, sealed: string): Promise<KeeperAnswer<Recorded>> => this.#guard(async () => {
    this.#assertFirst();
    const early = await this.#exclusive(async () => {
      await this.#ready();
      return (await this.#journal.bundleProblem(bundle)) ?? null;
    });
    const { proposal } = bundle;
    const payment = proposal?.payment;
    const known = this.#journal.known.get(payment);
    if (!known?.response) {
      if (early) throw new Refused(early, true);
      if (contentHash(sealed) !== proposal.cipher) throw new Refused("another text was sent than was proposed", false);
      // The slow part, for which nobody else has to wait.
      await this.#assertPaid(bundle);
    }
    return this.#exclusive(async () => {
      await this.#ready();
      const journal = this.#journal;
      if (!journal.known.get(payment)?.response) {
        const body = canonicalJson(bundle);
        const problem = (await journal.bundleProblem(bundle)) ?? journal.refusal("response", payment, body);
        if (problem) throw new Refused(problem, false);
        const again = journal.lost.has(journal.tag(payment));
        if (!again && !isTimely(proposal)) throw new Refused("it was proposed too long ago");
        await this.#append("response", payment, proposal.request, body, { text: sealed, ...(!again && { expires: proposal.expiresAt, seen: { seq: proposal.seq, head: proposal.head } }) });
      }
      return this.#released(payment);
    });
  });
  #assertFirst(): void {
    if (this.options.number !== 1) throw new Refused("the first keeper decides the order. Ask that one", false);
  }

  /** What two operators agreed to. The payment has to be in a finalized block, by this keeper's own provider. */
  refund = (agreed: Agreed<RefundRecord>): Promise<KeeperAnswer<object>> => this.#guard(() => this.#exclusive(async () => {
    this.#assertFirst();
    await this.#ready();
    const journal = this.#journal;
    const payment = paymentId(String(agreed.statement?.key));
    const body = canonicalJson(agreed);
    if (journal.known.get(payment)?.refund?.body === body) return { ok: true };
    const refusal = journal.refusal("refund", payment, body);
    if (refusal) throw new Refused(refusal, false);
    const again = journal.lost.has(journal.tag(payment));
    const problem = again ? null : await journal.refundProblem(agreed, Date.now() / 1000);
    if (problem) throw new Refused(problem, false);
    await this.#assertReturns(agreed.statement);
    await this.#append("refund", payment, agreed.approval.requestId, body, again ? {} : { expires: agreed.approval.expiresAt, seen: agreed.approval });
    return { ok: true };
  }));
  async #assertReturns(statement: RefundRecord): Promise<void> {
    const found = await findPayment(this.options.client, statement.key, this.#journal.rules, { hint: statement.transactionHash, final: true, windows: WINDOWS });
    if (!found.paid) throw new Refused(`this keeper does not see the payment: ${found.why}`, found.waits);
    if (found.amount.toString() !== statement.amountUnits || found.vault.toLowerCase() !== statement.vault || found.transaction !== statement.transactionHash) throw new Refused("the chain shows another payment than was agreed to return", false);
  }
  refundReceipt = (payment: Hex) => this.#guard(() => this.#exclusive(async () => {
    await this.#ready();
    if (this.options.number === 2 && !this.#journal.known.get(payment)?.refund) {
      await this.#catchUp();
      await this.#ready();
    }
    const entry = this.#journal.known.get(payment)?.refund;
    if (!entry) throw new Refused("there is no refund on record for this payment");
    await this.#assertReturns((JSON.parse(entry.body) as Agreed<RefundRecord>).statement);
    const { receipt, signature } = await this.#sign(entry);
    return { ok: true as const, receipt, signature, register: this.#public.get(`${this.#journal.tag(payment)} ${receipt.body}`) ?? null };
  }));

  /** Anyone may show it, because it proves itself. */
  unreadable = (shown: Unreadable): Promise<KeeperAnswer<object>> => this.#guard(() => this.#exclusive(async () => {
    this.#assertFirst();
    await this.#ready();
    const payment = paymentId(String(shown.key));
    if (this.#journal.known.get(payment)?.unreadable) return { ok: true };
    const entry = this.#journal.next("unreadable", payment, `unreadable ${payment}`, canonicalJson(shown));
    const problem = await this.#journal.follow(entry, false);
    if (problem) throw new Refused(problem, false);
    await this.#append("unreadable", payment, entry.request, entry.body);
    return { ok: true };
  }));

  /** Both keepers take new lists, archives, freezes and reopenings from the first, or the first from whoever hands them in. */
  list = (published: PublishedList): Promise<KeeperAnswer<object>> => this.#guard(() => this.#exclusive(async () => {
    this.#assertFirst();
    await this.#here();
    const hash = contentHash(String(published.document));
    if (this.#journal.has(`list ${hash}`)) return { ok: true };
    await this.#add("list", `list ${hash}`, canonicalJson(published));
    return { ok: true };
  }));
  addArchive = (document: string): Promise<KeeperAnswer<object>> => this.#guard(() => this.#exclusive(async () => {
    this.#assertFirst();
    await this.#here();
    const hash = contentHash(document);
    if (this.#journal.has(`archive ${hash}`)) return { ok: true };
    if (this.#journal.list.terms.archive !== hash) throw new Refused("it is not the archive that the operators approved", false);
    await this.#query("SELECT canon_keeper.add_archive($1)", [document]);
    await this.#add("archive", `archive ${hash}`, hash);
    return { ok: true };
  }));
  async #add(kind: "list" | "archive" | "reopen", request: string, body: string, expires?: number): Promise<void> {
    const problem = await this.#journal.follow(this.#journal.next(kind, "", request, body), false);
    if (problem) throw new Refused(problem, false);
    await this.#append(kind, "", request, body, { ...(expires !== undefined && { expires }) });
  }

  /** One operator or the checker is enough. The second keeper stops with the first, and signs nothing until it can read it. */
  freeze = (asked: { message: Freeze; signature: Hex }): Promise<KeeperAnswer<object>> => this.#guard(() => this.#exclusive(async () => {
    this.#assertFirst();
    await this.#here();
    if (this.#journal.has(`freeze ${asked.message?.request}`)) return { ok: true };
    const problem = await this.#journal.freezeProblem(asked);
    if (problem) throw new Refused(problem, false);
    await this.#append("freeze", "", `freeze ${asked.message.request}`, canonicalJson({ ...asked, reason: asked.message.reason }));
    this.options.log.error({ reason: asked.message.reason }, "somebody stopped this keeper");
    return { ok: true };
  }));

  /** What the checker found when it compared this journal with the witness. One that goes back, or is about something else, stops everything. */
  checkpoint = ({ message, signature }: { message: Checkpoint; signature: Hex }): Promise<KeeperAnswer<object>> => this.#guard(() => this.#exclusive(async () => {
    await this.#here();
    const journal = this.#journal;
    const { checker } = journal.list.terms;
    if (!checker || (await journalSigner("Checkpoint", journal.place, message, signature)) !== checker) throw new Refused("the checker did not sign it", false);
    // An old one shows nothing.
    if (Math.abs(Date.now() / 1000 - message.issuedAt) > 60) throw new Refused("it is not from now", false);
    if (journal.frozen) throw new Refused(`it is stopped: ${journal.frozen}`);
    if (this.options.number === 2 && message.seq > journal.seq) await this.#catchUp();
    const [row] = await this.#query("SELECT canon_keeper.compared($1, $2) AS same", [message.seq, message.head]);
    if (row?.same === true && message.epoch === journal.epoch) return { ok: true };
    await this.#stopOr(`the checker knows entry ${message.seq} of a journal that is not this one`);
    throw new Refused("the journal went back, or is another one");
  }));
  /** Only the first keeper adds entries of its own. The second would have another history, so it stops without one. */
  async #stopOr(reason: string): Promise<void> {
    if (this.options.number === 1) await this.#freeze(reason);
    else this.#held = { epoch: this.#journal.epoch, why: reason };
  }

  reopen = (agreed: Agreed<Statement> & { checkerSignature: Hex }): Promise<KeeperAnswer<object>> => this.#guard(() => this.#exclusive(async () => {
    this.#assertFirst();
    await this.#here();
    if (this.#journal.has(String(agreed.approval?.requestId))) return { ok: true };
    if (!(agreed.approval?.expiresAt > Date.now() / 1000)) throw new Refused("it had expired", false);
    // What people agreed to has to be all that the register has and this journal has not.
    const register = await readRegister(this.options.client, this.#journal.rules, { toBlock: await this.options.client.getBlockNumber({ cacheTime: 0 }) });
    const { lost, unexplained } = this.#journal.compare(register.entries);
    if (canonicalJson(lost) !== canonicalJson(agreed.statement.lost) || canonicalJson(unexplained) !== canonicalJson(agreed.statement.ignored)) throw new Refused("the public register has other outcomes than were agreed about", false);
    await this.#add("reopen", agreed.approval.requestId, canonicalJson(agreed), agreed.approval.expiresAt);
    return { ok: true };
  }));

  /** Outcomes that both keepers have on record, and that are not public yet. */
  unpublished = (): Promise<Journal["recorded"]> => this.#exclusive(async () => {
    await this.#ready();
    const { recorded } = this.#journal;
    const waiting = [...this.#unpublished.waiting, ...recorded.slice(this.#unpublished.from)].filter(({ tag, body }) => !this.#public.has(`${tag} ${body}`));
    this.#unpublished = { from: recorded.length, waiting };
    return waiting;
  });
}
