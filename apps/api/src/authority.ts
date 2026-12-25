import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Approval, EXACT_ACTIONS, MAX_APPROVAL_SECONDS, type OperatorList, ZERO_HASH, allowedPrices, approvalDigest, approvalProblem, approvalTypedData, companyOf, contentHash, isActive, listProblem, listText, parseList, randomNonce, rpcLevel, signerOf } from "@canon/core";
import type { Address, Hex, LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Config } from "./config.js";
import type { WitnessEntry } from "./db/store.js";

/**
 * Checks for itself what operators signed. The witness keeps the signatures and cannot check them, so the API does before
 * it goes on after anything that operators did, and so does every command of the operators.
 */

/** Only for tests and local chains. In production an operator's key never leaves their device. */
export function operatorKey(env: Record<string, string | undefined>, make: (key: Hex) => LocalAccount): LocalAccount | null {
  const key = env.OPERATOR_PRIVATE_KEY;
  if (!key) return null;
  if (env.NODE_ENV !== "test" && env.NODE_ENV !== "development") throw new Error("Refused: OPERATOR_PRIVATE_KEY works only with NODE_ENV=test or development. Sign on a device of your own");
  return make(key as Hex);
}

/** The list that this installation was told to trust. Later ones have to follow from it. */
export interface Pin {
  version: number;
  hash: Hex;
}
export const parsePin = (text: string): Pin | null => {
  const [, version, hash] = /^([1-9]\d{0,8}):(0x[0-9a-f]{64})$/.exec(text) ?? [];
  return version && hash ? { version: Number(version), hash: hash as Hex } : null;
};

export interface SignedEntry {
  seq: number;
  message: Approval;
  signatures: Record<string, string>;
  /** When the witness recorded it, in seconds. */
  at: number;
}
type Query = (text: string, values?: unknown[]) => Promise<unknown[]>;
export const readSigned = async (query: Query, after: number): Promise<SignedEntry[]> =>
  ((await query("SELECT * FROM canon_witness.evidence($1)", [after])) as SignedEntry[]).filter(({ message, signatures }) => message && signatures).map((row) => ({ ...row, seq: Number(row.seq) }));
export const readLists = async (query: Query): Promise<Map<number, string>> =>
  new Map(((await query("SELECT * FROM canon_witness.operator_lists()")) as { version: string; document: string }[]).map(({ version, document }) => [Number(version), document]));

const SIGNED = ["confirm", "release", "refund", "close", "void", "resume", "import", "disprove", "list", "start", "recover"];
export const isSigned = ({ kind }: Pick<WitnessEntry, "kind">) => SIGNED.includes(kind);
const LISTS = ["list", "start", "recover"];

/** What has to be known about the history before an entry. Everything needed is named first, so that no check stops half-way. */
export class Past {
  readonly heads = new Map<number, string | null>();
  /** The last entry about each payment, or 0. */
  readonly last = new Map<string, number>();
  constructor(signed: Iterable<SignedEntry>, lists: Map<number, string>) {
    for (const { message } of signed) this.heads.set(message.seq, null).delete(0), this.last.set(message.target, 0);
    for (const document of lists.values()) for (const m of document.matchAll(/"seq":(\d+)/g)) this.heads.set(Number(m[1]), null).delete(0);
  }
  note({ seq, head, key }: Pick<WitnessEntry, "seq" | "head" | "key">): void {
    if (this.heads.has(seq)) this.heads.set(seq, head);
    if (this.last.has(key)) this.last.set(key, seq);
  }
  /** As in a signed message. */
  headAt = (seq: number): Hex | null => (seq === 0 ? ZERO_HASH : this.heads.get(seq) ? `0x${this.heads.get(seq)}` : null);
}

/** Follows the history, one entry at a time, and knows from it who may approve what. */
export class Operators {
  current: OperatorList | null = null;
  /** The last list that revoked anyone. */
  revokedBy = 0;
  readonly #hashes = new Map<number, Hex>();
  #suspended = new Set<string>();
  readonly #used = new Set<string>();
  #opened = 0;
  /** Refunds that two operators approved, and what they arrived at. Those of a key that was revoked since are gone. */
  #refunds: { key: string; content: string; persons: string[]; seq: number }[] = [];
  /** What two operators proposed about a payment, which the checker can confirm. */
  readonly #wanted = new Map<string, { data: string; persons: string[]; seq: number }>();
  /** Every wallet that refunds could be paid from, and when it came to be the one. */
  readonly wallets: { address: Address; since: number }[] = [];
  /** Every list, and when it came into force, in seconds. */
  readonly lists: { list: OperatorList; since: number }[] = [];

  isList = (version: number, hash: Hex): boolean => this.#hashes.get(version) === hash;
  get suspended(): string[] {
    return [...this.#suspended];
  }
  get hash(): Hex {
    return this.current ? (this.#hashes.get(this.current.version) as Hex) : ZERO_HASH;
  }

  /** Why the next entry of the history cannot be believed, or null. Before the first list, approvals rested on logins alone. */
  async follow(entry: WitnessEntry, past: Past, signed: SignedEntry | undefined, lists: Map<number, string>): Promise<string | null> {
    const { seq, kind, key, data } = entry;
    const last = past.last.get(key) ?? 0;
    past.note(entry);
    if (kind === "open") this.#opened = seq;
    if (kind === "decide") this.#wanted.delete(key);
    // Before there were lists, a login was enough.
    if (kind === "close" && !this.current) this.#wanted.set(key, { data: "refund ", persons: [], seq });
    if (kind === "suspend") {
      if (data !== String(this.current?.version) || !this.current?.operators.some(({ person }) => person === key)) return `${key} was suspended, and is not on the list of operators`;
      this.#suspended.add(key);
      return null;
    }
    if (!isSigned(entry) || (!this.current && kind !== "start")) return null;
    if (!signed) return `nobody signed this ${kind}`;
    const { message, signatures, at } = signed;
    if (message.action !== kind || message.target !== key) return "something else was signed";
    if (this.#used.has(message.requestId)) return "this approval was used before";
    if (message.seq >= seq || past.headAt(message.seq) !== message.head) return "it was signed for another history";
    const made = kind === "import" ? Number(data.split(" ")[1]) : 0;
    if (EXACT_ACTIONS.includes(kind) && message.seq !== seq - 1 - made) return "the history had changed since it was signed";
    if (kind === "confirm" && this.#opened > message.seq) return "the API had started again since it was signed";
    if (["release", "close", "void", "disprove"].includes(kind) && last > message.seq) return "something had happened to the payment since it was signed";
    if (kind === "import" && message.content !== `0x${key}`) return "other records were signed";

    let next: OperatorList | undefined;
    if (LISTS.includes(kind)) {
      const document = lists.get(Number(key));
      if (!document || contentHash(document) !== message.content || data.split(" ").at(-1) !== message.content) return "another list was signed";
      try {
        next = parseList(document);
      } catch (error) {
        return (error as Error).message;
      }
      if (String(next.version) !== key) return "the list has another version";
      const problem = await listProblem(next, this.current, kind as "list", message.issuedAt);
      if (problem) return problem;
      const now = next.revoked.filter(({ version }) => version === next?.version);
      for (const r of now) {
        if (Object.hasOwn(signatures, r.person)) return "two others have to revoke an operator";
        if (r.seq >= seq || past.headAt(r.seq) !== r.head) return "the last trusted entry is not in the history";
      }
    }
    const problem = await approvalProblem(message, signatures, { current: this.current, at, suspended: this.#suspended, ...(kind === "start" && next && { first: next }) });
    if (problem) return problem;
    this.#used.add(message.requestId);
    if (kind === "refund") this.#refunds.push({ key, content: message.content, persons: Object.keys(signatures).sort(), seq });
    if (kind === "close" || kind === "void") this.#wanted.set(key, { data: kind === "close" ? "refund " : "void ", persons: Object.keys(signatures), seq });
    if (next) {
      this.current = next;
      this.lists.push({ list: next, since: at });
      this.#hashes.set(next.version, contentHash(listText(next)));
      this.#suspended = new Set();
      for (const r of next.revoked.filter(({ version }) => version === next?.version)) {
        this.revokedBy = next.version;
        for (const [key, { persons, seq: made }] of this.#wanted) if (made > r.seq && persons.includes(r.person)) this.#wanted.delete(key);
        this.#refunds = this.#refunds.filter(({ persons, seq: made }) => made <= r.seq || !persons.includes(r.person));
      }
      const wallet = next.terms.refundWallet;
      if (wallet && this.wallets.at(-1)?.address !== wallet) this.wallets.push({ address: wallet, since: at });
    }
    return null;
  }

  /** Where payments to CANON could have gone, ever. */
  get vaults(): Address[] {
    return [...new Set(this.lists.flatMap(({ list }) => list.terms.vaults))];
  }
  /** What a payer could have been asked for, from that time on. */
  pricesSince(time: number, endpoint: string): bigint[] {
    const before = this.lists.findLastIndex(({ since }) => since <= time);
    return this.lists.slice(Math.max(before, 0)).flatMap(({ list }) => allowedPrices(list, endpoint));
  }

  /** Who approved the refund of a payment, with exactly this content. */
  refund(key: string, content: Hex): string[] | null {
    return this.#refunds.findLast((r) => r.key === key && r.content === content)?.persons ?? null;
  }
  wanted = (key: string): string | undefined => this.#wanted.get(key)?.data;
  get refunds(): readonly { key: string }[] {
    return this.#refunds;
  }

  /** Why the list that this installation trusts does not lead to the newest one. `lost`: something was changed or went back. */
  pinProblem(pin: Pin): { lost: boolean; why: string } | null {
    if (!this.current) return { lost: false, why: "there is no list of operators yet" };
    if (pin.version > this.current.version) return { lost: true, why: `its newest list of operators is ${this.current.version}, and OPERATOR_LIST names ${pin.version}` };
    if (this.#hashes.get(pin.version) !== pin.hash) return { lost: true, why: `its list ${pin.version} of operators is another one than OPERATOR_LIST names` };
    if (this.revokedBy > pin.version) return { lost: false, why: `list ${this.revokedBy} revoked an operator, so OPERATOR_LIST has to name that one or a later one` };
    return null;
  }
}

/** What else is checked about each entry, with the list that was in force before it. */
export interface Also {
  before(entry: WitnessEntry, previous: string, operators: Operators): Promise<string | null>;
  after(entry: WitnessEntry, operators: Operators): void;
  end(): Promise<string | null>;
  /** Why these records must not be put back into the history as it is now, or null. */
  importProblem(text: string, list: OperatorList): Promise<string | null>;
}

/** Something was recorded between two looks at the history. Another look from the start will do. */
export class Grew extends Error {
  constructor() {
    super("its history grew while it was read. Try again");
  }
}

/**
 * Reads the whole history, and checks every approval in it. `read` gives entries that were checked to follow from each
 * other. Throws if the reading fails, and returns why something cannot be believed.
 */
export async function checkOperators(query: Query, read: (after: number) => Promise<WitnessEntry[]>, page: number, genesis: string, also: Also): Promise<{ operators: Operators; problem: string | null; seq: number; head: string }> {
  // Nothing may be missing from these that is in the entries, which are read later.
  const [signed, lists] = [new Map((await readSigned(query, 0)).map((s) => [s.seq, s])), await readLists(query)];
  const past = new Past(signed.values(), lists);
  const operators = new Operators();
  const at = { seq: 0, head: genesis };
  for (;;) {
    const entries = await read(at.seq);
    for (const entry of entries) {
      if (isSigned(entry) && !signed.has(entry.seq) && (await readSigned(query, entry.seq - 1)).some(({ seq }) => seq === entry.seq)) throw new Grew();
      const problem = (await also.before(entry, at.head, operators)) ?? (await operators.follow(entry, past, signed.get(entry.seq), lists));
      if (problem) return { operators, problem: `entry ${entry.seq}: ${problem}`, ...at };
      also.after(entry, operators);
      [at.seq, at.head] = [entry.seq, entry.head];
    }
    if (entries.length < page) return { operators, problem: await also.end(), ...at };
  }
}

/** A message that waits for a signature, and what to do with it then. */
export type Unsigned = { step: "request"; message: Approval; payload: string | null } | { step: "approve"; id: string; message: Approval };
export interface Pending {
  id: string;
  action: string;
  target: string;
  detail: string;
  requested_by: string;
  message: Approval;
  signatures: Record<string, string>;
  payload: string | null;
}

/**
 * One operator at work. It believes nothing that it did not check: the whole history, every approval in it, and that the
 * newest list follows from the one in this operator's own settings.
 */
export class OperatorSession {
  private constructor(readonly query: Query, readonly operators: Operators, readonly list: OperatorList, readonly at: { seq: number; head: string }, readonly login: string, readonly version: number,
    /** What this operator's own copy has, and the witness has not. Until it was put back, nothing else can be approved. */ readonly lost: string | null, readonly also: Also) {}

  static async open(query: Query, { read, page, pin, version, genesis, also, lost }: { read: (after: number) => Promise<WitnessEntry[]>; page: number; pin: Pin; version: number; genesis: string; also: Also; lost: string | null }): Promise<OperatorSession> {
    const { operators, problem, seq, head } = await checkOperators(query, read, page, genesis, also);
    if (problem) throw new Error(`Refused: the history cannot be believed. ${problem}`);
    const wrong = operators.pinProblem(pin);
    if (wrong) throw new Error(`Refused: ${wrong.why}`);
    const [about] = (await query("SELECT deployment, session_user AS login FROM canon_witness.about()")) as [{ deployment: string; login: string }];
    const list = operators.current as OperatorList;
    if (list.deployment !== about.deployment) throw new Error("Refused: the list of operators is for another deployment");
    return new OperatorSession(query, operators, list, { seq, head }, about.login, version, lost, also);
  }

  /** This operator, as the list has them. */
  get me() {
    const me = this.list.operators.find(({ login }) => login === this.login);
    if (!me || !isActive(me, Date.now() / 1000, new Set(this.operators.suspended))) throw new Error(`Refused: ${me?.person ?? this.login} cannot approve anything now. See \`operator list\``);
    return me;
  }

  #assertNothingLost(action: string): void {
    if (this.lost && action !== "import") throw new Error(`Refused: ${this.lost}. Stop everything with \`witness freeze\`, and put it back with \`witness import\``);
  }

  /** What two operators would sign, about the history as it is now. */
  message(action: string, target: string, content: Hex = ZERO_HASH): Approval {
    this.#assertNothingLost(action);
    const now = Math.floor(Date.now() / 1000);
    return {
      deployment: this.list.deployment, chainId: this.list.chainId, action, target, content, seq: this.at.seq, head: `0x${this.at.head}`,
      listVersion: this.list.version, listHash: this.operators.hash, requestId: randomNonce() as Hex, issuedAt: now, expiresAt: now + MAX_APPROVAL_SECONDS,
    };
  }

  async pending(id: string | undefined): Promise<Pending> {
    const [asked] = (await this.query("SELECT * FROM canon_witness.pending_approvals() WHERE id = $1", [id])) as Pending[];
    if (!asked) throw new Error("Nothing with this number waits for approval");
    return asked;
  }

  /** Whether the first signature and all that it is about are in order. `content` is what this operator arrived at. */
  async second(asked: Pending, content: Hex): Promise<Unsigned> {
    this.#assertNothingLost(asked.action);
    const { message, signatures } = asked;
    const [[first, signature] = [], ...more] = Object.entries(signatures);
    const who = this.list.operators.find(({ person }) => person === first);
    if (message.action !== asked.action || message.target !== asked.target || message.deployment !== this.list.deployment || message.chainId !== this.list.chainId || message.listHash !== this.operators.hash) throw new Error("Refused: what was signed is something else than what is asked for");
    if (!who || more.length || (await signerOf(approvalTypedData(message), signature)) !== who.key) throw new Error("Refused: the signature of whoever asked is not valid");
    if (who.person === this.me.person) throw new Error("Refused: another person has to approve this");
    if (message.content !== content) throw new Error("Refused: your own look gives something else than was asked for");
    return { step: "approve", id: asked.id, message };
  }

  /** Hands in what was signed. Returns what the witness says. */
  async submit(unsigned: Unsigned, signature: string): Promise<string> {
    const { message } = unsigned;
    if ((await signerOf(approvalTypedData(message), signature)) !== this.me.key) throw new Error("Refused: this is not a signature of this message with your key");
    if (unsigned.step === "approve") {
      const [row] = (await this.query("SELECT canon_witness.approve($1, $2, $3) AS done", [unsigned.id, message.content, signature])) as [{ done: string }];
      return `Approved by two enrolled keys: ${row.done}`;
    }
    const [row] = (await this.query("SELECT canon_witness.request($1, $2, $3, $4) AS id", [this.version, JSON.stringify(message), signature, unsigned.payload])) as [{ id: string }];
    return `Another person now has to look for themselves, within the hour, and run: witness approve ${row.id}`;
  }
}

/** Signs at once with a key in memory, which is for tests, or says what to sign on a device of one's own. */
export async function signOrSave(session: OperatorSession, unsigned: Unsigned, account: LocalAccount | null): Promise<string> {
  if (account) return session.submit(unsigned, await account.signTypedData(approvalTypedData(unsigned.message)));
  const typed = approvalTypedData(unsigned.message);
  const text = JSON.stringify({ ...unsigned, typedData: { ...typed, message: unsigned.message } }, null, 2);
  const path = resolve(`approval-${unsigned.message.action}-${unsigned.message.requestId.slice(2, 10)}.json`);
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  return `Not signed yet. ${path} has the message. Sign its \`typedData\` with your key, compare the digest ${approvalDigest(unsigned.message)} with one computed on another machine, and run within the hour: operator submit <file> <signature>`;
}

const MAINNET = 4663;
/** What the word of the chain's providers is good for, by the list. Outside production, nothing rests on it. */
export function chainTrust({ env, chain }: Config, list: OperatorList, now = Date.now() / 1000): { charges: boolean; claims: boolean; level: 0 | 1 | 2 } {
  const level = rpcLevel(list, now);
  if (env.NODE_ENV !== "production") return { charges: true, claims: true, level };
  return { charges: level >= (chain.chainId === MAINNET ? 2 : 1), claims: level >= 1, level };
}

/** Why this API's settings are not what two operators agreed to, or null. */
export function settingsProblem({ env, chain, prices }: Config, list: OperatorList): string | null {
  const { terms } = list;
  if (!terms.checker) return "the operators have approved no key for the payment checker";
  if (list.chainId !== chain.chainId) return `the list of operators is for chain ${list.chainId}`;
  if (!env.X402_PAY_TO || !terms.vaults.includes(env.X402_PAY_TO.toLowerCase() as Hex)) return "X402_PAY_TO is not a vault that the operators approved";
  if (!terms.assets.includes(chain.usdg.toLowerCase() as Hex)) return "USDG_ADDRESS is not a token that the operators approved";
  for (const [endpoint, price] of Object.entries(prices)) if (allowedPrices(list, endpoint)[0] !== price) return `the price of ${endpoint} is not the one that the operators approved`;
  if (env.TIER_DISCOUNT_BPS.join() !== terms.discountsBps.join()) return "TIER_DISCOUNT_BPS is not what the operators approved";
  const { register } = terms;
  if (register && !env.KEEPER_URLS) return "the operators have named two keepers, and KEEPER_URLS is not set";
  if (env.KEEPER_URLS) {
    const [paid, free] = [env.ORACLE_PRIVATE_KEY, env.FREE_SIGNER_PRIVATE_KEY].map((key) => key && privateKeyToAccount(key).address.toLowerCase());
    if (!register) return "the operators have named no keepers yet";
    if (paid !== register.api) return "ORACLE_PRIVATE_KEY is not the key that the operators approved for responses";
    if (free !== register.free) return "FREE_SIGNER_PRIVATE_KEY is not the key that the operators approved for free responses";
    // Whatever else is in there would look like an outcome that both keepers lost, and stop them.
    if (env.REGISTRY_ADDRESS?.toLowerCase() === register.contract) return "REGISTRY_ADDRESS is the public register of the keepers. Receipts are anchored in another one";
  }
  if (env.NODE_ENV === "production") {
    if (!companyOf(list, env.RPC_URL)) return "RPC_URL has to be served by a company on the list of operators";
  }
  return null;
}
