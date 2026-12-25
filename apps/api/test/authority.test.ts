// The API's own checks of what operators signed, one rule at a time, on a history that is made up here.
import { type Approval, type OperatorList, ZERO_HASH, contentHash, listText, rpcLevel } from "@canon/core";
import { type Hex, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import { Grew, chainTrust, checkOperators, operatorKey, parsePin, settingsProblem } from "../src/authority.js";
import { loadConfig } from "../src/config.js";
import type { WitnessEntry } from "../src/db/store.js";
import { GENESIS, nextHead, openSession } from "../src/witness.js";
import { USDG, accounts, key } from "./harness.js";
import { enrol, firstList, keys, pinOf, seconds, sign } from "./witness/operators.js";

const small = (name: string) => keys[name]!.address.toLowerCase() as Hex;
const h = (n: number) => `0x${String(n).repeat(64)}` as Hex;

/** A witness that lets everything pass, which is what one is worth whose owner is dishonest. */
class Book {
  entries: WitnessEntry[] = [];
  signed: { seq: number; message: Approval; signatures: Record<string, string>; at: number }[] = [];
  lists = new Map<number, string>();
  pending: object[] = [];
  login = "alice";
  constructor(readonly deployment = "canon") {}
  get at() {
    const last = this.entries.at(-1);
    return { seq: last?.seq ?? 0, head: (last ? `0x${last.head}` : ZERO_HASH) as Hex };
  }
  add(kind: string, target: string, data = "", actor = "api"): void {
    const entry = { seq: this.at.seq + 1, kind, key: target, data, actor };
    this.entries.push({ ...entry, head: nextHead(this.entries.at(-1)?.head ?? GENESIS, entry) });
  }
  message(action: string, target = "", change: Partial<Approval> = {}): Approval {
    const newest = [...this.lists].at(-1);
    return { deployment: this.deployment, chainId: 4663, action, target, content: ZERO_HASH, ...this.at, listVersion: newest?.[0] ?? 0, listHash: newest ? contentHash(newest[1]) : ZERO_HASH, requestId: `0x${crypto.randomUUID().replaceAll("-", "").repeat(2)}`, issuedAt: seconds(), expiresAt: seconds() + 3600, ...change };
  }
  /** Writes down that these persons approved this. `as` is what the history says instead of the truth. */
  async approve(m: Approval, who = ["alice", "bob"], as: { kind?: string; key?: string; data?: string; at?: number } = {}): Promise<void> {
    const signatures = Object.fromEntries(await Promise.all(who.map(async (name) => [name, await sign(m, name)])));
    this.add(as.kind ?? m.action, as.key ?? m.target, as.data ?? `alice 0 ${m.content}`, "bob");
    this.signed.push({ seq: this.at.seq, message: m, signatures, at: as.at ?? seconds() });
  }
  async list(next: OperatorList, how = "list", who = ["alice", "bob"], change: Partial<Approval> = {}, as = {}): Promise<OperatorList> {
    const m = this.message(how, String(next.version), { content: pinOf(next).hash, ...change });
    this.lists.set(next.version, listText(next));
    await this.approve(m, who, as);
    return next;
  }
  query = async (text: string): Promise<unknown[]> => {
    if (text.includes("evidence")) return this.signed;
    if (text.includes("operator_lists")) return [...this.lists].map(([version, document]) => ({ version, document }));
    if (text.includes("about()")) return [{ deployment: this.deployment, login: this.login }];
    if (text.includes("pending_approvals")) return this.pending;
    return this.entries.map((e) => ({ ...e }));
  };
  check = () => checkOperators(this.query, async (after) => this.entries.slice(after, after + 3), 3, GENESIS, { before: async () => null, after: () => {}, end: async () => null, importProblem: async () => null });
  problem = async () => (await this.check()).problem;
}

describe("what the API makes of an approval", () => {
  let first: OperatorList;
  beforeAll(async () => {
    first = await firstList("canon");
    delete first.terms.historyKey; // What the API signs has tests of its own.
  });
  const book = async () => {
    const b = new Book();
    await b.list(first, "start", ["alice", "bob", "carol"]);
    b.add("open", "epoch", "0");
    for (const k of ["k", "k2"]) b.add("register", k, "1 epoch terms");
    return b;
  };
  const next = (change: Partial<OperatorList> = {}, before = first): OperatorList => ({ ...before, version: before.version + 1, previous: pinOf(before).hash, ...change });
  const gone = (name: string, seq: number, head: Hex, version = 2) => ({ person: name, key: small(name), seq, head, version });

  it("believes what two persons signed about this history", async () => {
    const b = await book();
    await b.approve(b.message("release", "k"));
    await b.approve(b.message("confirm"));
    await b.list(next());
    await b.approve(b.message("import", "ab".repeat(32), { content: `0x${"ab".repeat(32)}` }), undefined, { data: "alice 0 5" });
    const { problem, operators, seq } = await b.check();
    expect([problem, operators.current?.version, seq]).toEqual([null, 2, b.at.seq]);
  });

  it("asks for no signature of what came before the first list, and for one of everything after it", async () => {
    const b = new Book();
    b.add("confirm", "", "alice 0 ", "bob");
    await b.list(first, "start", ["alice", "bob", "carol"]);
    expect(await b.problem()).toBeNull();
    for (const kind of ["confirm", "release", "refund", "close", "resume", "import", "disprove", "list", "recover"]) {
      const c = await book();
      c.add(kind, "k", "alice 1 ", "bob");
      expect(await c.problem(), kind).toBe(`entry 5: nobody signed this ${kind}`);
    }
  });

  it.each<[string, (b: Book) => Promise<unknown>, RegExp]>([
    ["an approval of one thing, written down as another", (b) => b.approve(b.message("release", "k"), undefined, { kind: "close" }), /something else was signed/],
    ["an approval for one payment, written down for another", (b) => b.approve(b.message("release", "k"), undefined, { key: "k2" }), /something else was signed/],
    ["one that is used twice", async (b) => { const m = b.message("confirm"); await b.approve(m); await b.approve(m); }, /used before/],
    ["one for another history", (b) => b.approve(b.message("confirm", "", { head: h(1) })), /another history/],
    ["one for an entry that came later", (b) => b.approve(b.message("confirm", "", { seq: 5 })), /another history/],
    ["a resume after something changed", async (b) => { const m = b.message("resume"); b.add("suspend", "carol", "1", "bob"); await b.approve(m); }, /the history had changed/],
    ["a confirmation from before a start", async (b) => { const m = b.message("confirm"); b.add("open", "epoch 2", "1"); await b.approve(m); }, /started again/],
    ...["release", "close", "disprove"].map((action): [string, (b: Book) => Promise<unknown>, RegExp] => [`a ${action} from before something happened to the payment`, async (b) => { const m = b.message(action, "k"); b.add("decide", "k", "void "); await b.approve(m); }, /something had happened/]),
    ["an import of other records", (b) => b.approve(b.message("import", "ab".repeat(32)), undefined, { data: "alice 0 5" }), /other records/],
    ["a signature of someone else", async (b) => { await b.approve(b.message("confirm")); b.signed.at(-1)!.signatures.bob = await sign(b.message("confirm"), "mallory"); }, /signature of bob is not valid/],
    ["one that had expired when it was used", (b) => b.approve(b.message("confirm", "", { issuedAt: seconds() - 7200, expiresAt: seconds() - 3700 })), /expired/],
    ["one by somebody who was suspended", async (b) => { b.add("suspend", "bob", "1", "alice"); await b.approve(b.message("confirm")); }, /bob cannot approve/],
    ["a suspension of a stranger", async (b) => b.add("suspend", "mallory", "1", "alice"), /is not on the list/],
    ["a suspension under another list", async (b) => b.add("suspend", "bob", "2", "alice"), /is not on the list/],
    ["a list that nobody has", async (b) => { await b.list(next()); b.lists.delete(2); }, /another list was signed/],
    ["another list than was signed", async (b) => { await b.list(next()); b.lists.set(2, listText(next({ terms: { ...first.terms, refundWallet: h(1).slice(0, 42) as Hex } }))); }, /another list was signed/],
    ["a list whose hash in the history is another", (b) => b.list(next(), "list", undefined, {}, { data: `alice 0 ${h(1)}` }), /another list was signed/],
    ["a list that is not in its canonical form", async (b) => { const text = `${listText(next())} `; b.lists.set(2, text); await b.approve({ ...b.message("list", "2", { content: contentHash(text) }), listVersion: 1, listHash: pinOf(first).hash }); }, /canonical form/],
    ["a list under the number of another", async (b) => { b.lists.set(3, listText(next())); await b.approve({ ...b.message("list", "3", { content: pinOf(next()).hash }), listVersion: 1, listHash: pinOf(first).hash }); }, /another version/],
    ["a list with an operator who did not wait", async (b) => { await b.list(next({ operators: [...first.operators, await enrol("canon", "dave")] })); }, /has to wait 24 hours/],
    ["a revocation by the one who is revoked", async (b) => { await b.list(next({ operators: first.operators.slice(0, 2), revoked: [gone("carol", b.at.seq, b.at.head)] }), "list", ["alice", "carol"], { listVersion: 1, listHash: pinOf(first).hash }); }, /two others/],
    ["a revocation from an entry that there is not", async (b) => { await b.list(next({ operators: first.operators.slice(0, 2), revoked: [gone("carol", 3, h(1))] }), "list", undefined, { listVersion: 1, listHash: pinOf(first).hash }); }, /last trusted entry/],
    ["a revocation from an entry of the future", async (b) => { await b.list(next({ operators: first.operators.slice(0, 2), revoked: [gone("carol", 99, h(1))] }), "list", undefined, { listVersion: 1, listHash: pinOf(first).hash }); }, /last trusted entry/],
  ])("does not believe %s", async (_, attack, why) => {
    const b = await book();
    expect(await b.problem()).toBeNull();
    // `list` signs with the list that was the newest before it.
    const before = new Map(b.lists);
    const { message } = b;
    b.message = (action, target, change) => message.call(Object.assign(Object.create(b), { lists: before }), action, target, change);
    await attack(b);
    expect(await b.problem()).toMatch(why);
  });

  it("trusts only what follows from the list in its settings, and wants a newer one after a revocation", async () => {
    const b = await book();
    const pin = async (version: number, hash: Hex) => (await b.check()).operators.pinProblem({ version, hash });
    expect((await new Book().check()).operators.pinProblem(pinOf(first))).toMatchObject({ lost: false, why: expect.stringMatching(/no list of operators yet/) });
    expect(await pin(1, pinOf(first).hash)).toBeNull();
    expect(await pin(1, h(1))).toMatchObject({ lost: true, why: expect.stringMatching(/another one than OPERATOR_LIST/) });
    expect(await pin(2, h(1))).toMatchObject({ lost: true, why: expect.stringMatching(/newest list of operators is 1/) });
    const second = next();
    await b.list(second, "list", undefined, b.message("list", "2", { content: pinOf(second).hash }));
    expect(await pin(1, pinOf(first).hash)).toBeNull();
    const third = next({ operators: first.operators.slice(0, 2), revoked: [gone("carol", b.at.seq, b.at.head, 3)] }, second);
    await b.list(third, "list", undefined, b.message("list", "3", { content: pinOf(third).hash }));
    expect(await b.problem()).toBeNull();
    for (const old of [first, second]) expect(await pin(old.version, pinOf(old).hash)).toMatchObject({ lost: false, why: expect.stringMatching(/revoked an operator/) });
    expect(await pin(3, pinOf(third).hash)).toBeNull();
  });

  it("knows every vault there ever was, and each price from the time that a payer could have been asked for it", async () => {
    const b = await book();
    const vault = accounts.stranger.address.toLowerCase() as Hex;
    const second = next({ terms: { ...first.terms, vaults: [vault], prices: { ...first.terms.prices, "/v1/quote": "7000" } } });
    const later = seconds() + 1_800;
    await b.list(second, "list", undefined, b.message("list", "2", { content: pinOf(second).hash }), { at: later });
    const { problem, operators } = await b.check();
    expect(problem).toBeNull();
    expect(operators.vaults).toEqual([...first.terms.vaults, vault]);
    expect(operators.pricesSince(later - 60, "/v1/quote")).toEqual(expect.arrayContaining([5000n, 7000n]));
    expect(operators.pricesSince(later, "/v1/quote")).toContain(7000n);
    expect(operators.pricesSince(later, "/v1/quote")).not.toContain(5000n);
  });

  it("forgets a refund that a revoked key approved after it was last trusted, and no other", async () => {
    const b = await book();
    const refund = (target: string, who: string[]) => b.approve(b.message("refund", target, { content: h(5) }), who);
    await refund("k", ["alice", "carol"]);
    const { seq, head } = b.at;
    await refund("k2", ["alice", "carol"]);
    await refund("k3", ["alice", "bob"]);
    const agreed = async () => {
      const { operators, problem } = await b.check();
      expect(problem).toBeNull();
      return ["k", "k2", "k3"].map((k) => operators.refund(k, h(5)));
    };
    expect(await agreed()).toEqual([["alice", "carol"], ["alice", "carol"], ["alice", "bob"]]);
    expect((await b.check()).operators.refund("k", h(6))).toBeNull(); // For another wallet, or another amount.
    const second = next({ operators: first.operators.slice(0, 2), revoked: [gone("carol", seq, head)] });
    await b.list(second, "list", undefined, b.message("list", "2", { content: pinOf(second).hash }));
    expect(await agreed()).toEqual([["alice", "carol"], null, ["alice", "bob"]]);
  });

  it("an approval that is recorded while the history is read is not an unsigned one, and an unsigned one still is", async () => {
    const b = await book();
    const before = [...b.signed];
    await b.approve(b.message("close", "k"), ["alice", "carol"]);
    // The signatures were read a moment before the entry was there.
    let asked = 0;
    const query = async (text: string) => (text.includes("evidence") && !asked++ ? before : b.query(text));
    const read = async (after: number) => b.entries.slice(after, after + 3);
    const also = { before: async () => null, after: () => {}, end: async () => null, importProblem: async () => null };
    await expect(checkOperators(query, read, 3, GENESIS, also)).rejects.toThrow(Grew);
    expect(await checkOperators(query, read, 3, GENESIS, also)).toMatchObject({ problem: null, seq: b.at.seq });
    asked = 0;
    expect((await openSession(query, pinOf(first))).at.seq).toBe(b.at.seq);
    b.signed.pop();
    expect(await b.problem()).toMatch(/entry 5: /);
  });

  it("forgets what a revoked key proposed to the checker after it was last trusted, and no other proposal", async () => {
    const b = await book();
    await b.approve(b.message("close", "k"), ["alice", "carol"]);
    const { seq, head } = b.at;
    await b.approve(b.message("close", "k2"), ["alice", "carol"]);
    const wanted = async () => {
      const { operators, problem } = await b.check();
      expect(problem).toBeNull();
      return ["k", "k2"].map((k) => operators.wanted(k));
    };
    expect(await wanted()).toEqual(["refund ", "refund "]);
    const second = next({ operators: first.operators.slice(0, 2), revoked: [gone("carol", seq, head)] });
    await b.list(second, "list", undefined, b.message("list", "2", { content: pinOf(second).hash }));
    expect(await wanted()).toEqual(["refund ", undefined]);
  });

  it("an operator's command goes on only if all of it is in order", async () => {
    const b = await book();
    const open = (pin = pinOf(first)) => openSession(b.query, pin);
    const session = await open();
    expect(session.me.person).toBe("alice");
    await expect(open({ version: 1, hash: h(1) })).rejects.toThrow(/another one than OPERATOR_LIST/);
    const m = session.message("release", "k");
    const pending = async (change: object = {}) => {
      b.pending = [{ id: "7", action: "release", target: "k", message: m, signatures: { bob: await sign(m, "bob") }, ...change }];
      return session.second(await session.pending("7"), ZERO_HASH);
    };
    expect(await pending()).toMatchObject({ step: "approve", id: "7" });
    for (const change of [{ action: "close" }, { target: "k2" }, ...(["deployment", "chainId", "listHash"] as const).map((field) => ({ message: { ...m, [field]: field === "chainId" ? 1 : "0x" } }))]) await expect(pending(change)).rejects.toThrow(/something else than what is asked for/);
    for (const signatures of [{}, { bob: await sign(m, "mallory") }, { mallory: await sign(m, "mallory") }, { bob: await sign(m, "bob"), carol: await sign(m, "carol") }]) await expect(pending({ signatures })).rejects.toThrow(/signature of whoever asked is not valid/);
    await expect(pending({ signatures: { alice: await sign(m, "alice") } })).rejects.toThrow(/another person/);
    await pending();
    await expect(session.second(await session.pending("7"), h(1))).rejects.toThrow(/your own look/);
    await expect(session.submit({ step: "approve", id: "7", message: m }, await sign(m, "bob"))).rejects.toThrow(/not a signature of this message with your key/);
    b.pending = [];
    await expect(session.pending("8")).rejects.toThrow(/Nothing with this number/);
    b.login = "mallory";
    const stranger = await open();
    expect(() => stranger.me).toThrow(/mallory cannot approve anything now/);
    // The witness says that it is another one than the list is for.
    const query = b.query;
    b.query = async (text) => (text.includes("about()") ? [{ deployment: "other", login: "alice" }] : query(text));
    await expect(open()).rejects.toThrow(/for another deployment/);
    b.query = query;
    b.add("suspend", "alice", "1", "bob");
    b.login = "alice";
    const suspended = await open();
    expect(() => suspended.me).toThrow(/alice cannot approve anything now/);
    b.add("confirm", "", "alice 0 ", "bob");
    await expect(open()).rejects.toThrow(/cannot be believed.*nobody signed this confirm/);
  });

  it("takes a key from the settings only for tests", () => {
    const make = () => keys.alice!;
    expect(operatorKey({ NODE_ENV: "production" }, make)).toBeNull();
    for (const NODE_ENV of ["test", "development"]) expect(operatorKey({ NODE_ENV, OPERATOR_PRIVATE_KEY: "0x1" }, make)).toBe(keys.alice);
    for (const env of [{ NODE_ENV: "production" }, {}]) expect(() => operatorKey({ ...env, OPERATOR_PRIVATE_KEY: "0x1" }, make)).toThrow(/device of your own/);
  });
});

describe("what the approved list says about an API", () => {
  const base = { NODE_ENV: "test", ORACLE_PRIVATE_KEY: key(2), RPC_URL: "https://one.test", RPC_URL_SECOND: "https://two.test", X402_PAY_TO: accounts.deployer.address };
  const list = (rpc: Partial<OperatorList["rpc"]> = {}, terms: Partial<OperatorList["terms"]> = {}) => firstList("canon").then((l) => ({ ...l, rpc: { ...l.rpc, ...rpc }, terms: { ...l.terms, ...terms } }));
  const production = { ...base, NODE_ENV: "production", PUBLIC_API_URL: "https://a.example", DATABASE_URL: "postgres://x.example/a" };

  it("charges nobody in production while nobody has shown that its providers are independent", async () => {
    const trust = async (env: Record<string, string>, rpc: Partial<OperatorList["rpc"]>) => {
      const { charges, claims } = chainTrust(loadConfig(env), await list(rpc));
      return [charges, claims];
    };
    const record = `0x${"1".repeat(64)}` as Hex;
    expect(await trust(production, { level: 0 })).toEqual([false, false]);
    expect(await trust(production, { level: 1, record })).toEqual([false, true]);
    expect(await trust(production, { level: 2, record })).toEqual([true, true]);
    expect(await trust(production, { level: 2, record, until: seconds() - 1 })).toEqual([false, false]); // It lapses.
    expect(await trust(base, { level: 0 })).toEqual([true, true]);
    expect(rpcLevel(await list(), seconds())).toBe(0);
  });

  it("does not run with a vault, token, price, discount or provider that two operators did not approve", async () => {
    const problem = async (env: Record<string, string> = {}, rpc = {}, terms = {}) => settingsProblem(loadConfig({ ...base, ...env }), await list(rpc, terms));
    expect(await problem()).toBeNull();
    expect(await problem({ X402_PAY_TO: accounts.stranger.address })).toMatch(/not a vault/);
    expect(await problem({}, {}, { assets: [small("mallory")] })).toMatch(/not a token/);
    expect(await problem({}, {}, { prices: { "/v1/quote": "5000" } })).toMatch(/the price of/);
    expect(await problem({ PRICE_QUOTE: "0.01" })).toMatch(/the price of/);
    expect(await problem({ TIER_DISCOUNT_BPS: "0,0,0,9999" })).toMatch(/TIER_DISCOUNT_BPS/);
    expect(await problem(production)).toBeNull();
    expect(await problem({ ...production, RPC_URL: "https://three.test" })).toMatch(/a company on the list/);
    expect(await problem({}, {}, { checker: null })).toMatch(/no key for the payment checker/);
    // Paid and free responses have a key each, and nothing but outcomes goes into the keepers' register.
    const [one, two] = [`0x${"a".repeat(40)}` as Hex, `0x${"b".repeat(40)}` as Hex];
    const register = { contract: `0x${"c".repeat(40)}` as Hex, since: 1, publisher: one, keepers: [one, two] as [Hex, Hex], api: privateKeyToAccount(loadConfig(base).env.ORACLE_PRIVATE_KEY as Hex).address.toLowerCase() as Hex, free: privateKeyToAccount(key(6)).address.toLowerCase() as Hex };
    const kept = { KEEPER_URLS: "http://one.test,http://two.test", FREE_SIGNER_PRIVATE_KEY: key(6) };
    const agreed = async (env: Record<string, string>, given: typeof register | undefined = register) => settingsProblem(loadConfig({ ...base, ...env }), { ...(await list()), terms: { ...(await list()).terms, register: given } } as OperatorList);
    expect(await agreed(kept)).toBeNull();
    expect(await agreed({})).toMatch(/KEEPER_URLS is not set/);
    expect(await settingsProblem(loadConfig({ ...base, ...kept }), await list())).toMatch(/named no keepers/);
    expect(await agreed(kept, { ...register, api: one })).toMatch(/^ORACLE_PRIVATE_KEY/);
    expect(await agreed({ ...kept, FREE_SIGNER_PRIVATE_KEY: key(4) })).toMatch(/^FREE_SIGNER_PRIVATE_KEY/);
    expect(await agreed({ ...kept, REGISTRY_ADDRESS: getAddress(register.contract) })).toMatch(/^REGISTRY_ADDRESS/);
    expect(await agreed({ ...kept, REGISTRY_ADDRESS: getAddress(two) })).toBeNull();
    expect(settingsProblem(loadConfig(base), { ...(await list()), chainId: 1 })).toMatch(/for chain 1/);
    expect(USDG.toLowerCase()).toBe((await list()).terms.assets[0]);
    expect([parsePin("1:0x12"), parsePin(`0:0x${"1".repeat(64)}`), parsePin(`x1:0x${"1".repeat(64)}`)]).toEqual([null, null, null]);
    expect(contentHash("")).toBe("0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});
