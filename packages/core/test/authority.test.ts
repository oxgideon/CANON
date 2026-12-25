import { type Address, type Hex, concat, numberToHex, pad } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Approval, DAY, ENROLMENT_WAIT, HOUR, MAX_VALIDITY, type OperatorList, RECOVERY_WAIT, ZERO_HASH, allowedPrices, approvalDigest, approvalProblem, approvalTypedData, companyOf, contentHash, discounted, enrolmentTypedData, isActive, isPlainSignature,
  listProblem, listText, parseList, rpcLevel, signerOf,
} from "../src/authority.js";

const NOW = 1_800_000_000;
const account = (n: number) => privateKeyToAccount(pad(numberToHex(n)));
const small = (n: number) => account(n).address.toLowerCase() as Address;
const names = { alice: 1, bob: 2, carol: 3, dave: 4, officer: 11, witnessOwner: 12, deployer: 13 } as Record<string, number>;
const h = (n: number) => pad(numberToHex(n)) as Hex;

type Operator = OperatorList["operators"][number];
async function enrol(name: string, change: Partial<Operator> = {}, by = names[name] as number): Promise<Operator> {
  const base = { person: name, login: name, key: small(names[name] as number), from: NOW - DAY, until: NOW + 60 * DAY, challenge: h(7), enrolledAt: NOW - DAY, ...change };
  return { ...base, proof: change.proof ?? (await account(by).signTypedData(enrolmentTypedData("canon", 4663, base))) };
}
let first: OperatorList;
beforeAll(async () => {
  first = {
    format: "CANON operators/1", deployment: "canon", chainId: 4663, version: 1, previous: null, revoked: [], operators: await Promise.all(["alice", "bob", "carol"].map((name) => enrol(name))),
    recovery: { officer: small(11), witnessOwner: small(12), deployer: small(13) },
    terms: { vaults: [small(50)], assets: [small(51)], refundWallet: small(52), checker: small(53), prices: { "/v1/quote": "5000" }, discountsBps: [0, 500, 1500, 3000] },
    rpc: { providers: [{ company: "one", hosts: ["one.test"] }, { company: "two", hosts: ["two.test:8545"] }], level: 2, until: NOW + 60 * DAY, record: h(9) },
  };
});
const approval = (change: Partial<Approval> = {}): Approval => ({
  deployment: "canon", chainId: 4663, action: "release", target: "payment", content: ZERO_HASH, seq: 5, head: h(5), listVersion: 1, listHash: contentHash(listText(first)), requestId: h(77), issuedAt: NOW, expiresAt: NOW + HOUR, ...change,
});
const signed = async (a: Approval, who: string[]) => Object.fromEntries(await Promise.all(who.map(async (name) => [name, await account(names[name] as number).signTypedData(approvalTypedData(a))]))) as Record<string, Hex>;
const judge = async (a: Approval, who: string[] | Record<string, string> = ["alice", "bob"], more: Partial<Parameters<typeof approvalProblem>[2]> = {}) =>
  approvalProblem(a, Array.isArray(who) ? await signed(a, who) : who, { current: first, at: NOW + 60, ...more });

describe("an approval", () => {
  it("counts with any two of the three", async () => {
    for (const pair of [["alice", "bob"], ["bob", "carol"], ["alice", "carol"]]) expect(await judge(approval(), pair)).toBeNull();
  });

  it("is about every one of its fields: a signature for one message is none for any other", async () => {
    const genuine = await signed(approval(), ["alice", "bob"]);
    const other: Partial<Approval>[] = [
      { deployment: "canon2" }, { chainId: 46630 }, { action: "close" }, { target: "payment2" }, { content: h(1) }, { seq: 6 }, { head: h(6) }, { listVersion: 2 }, { listHash: h(1) }, { requestId: h(78) }, { issuedAt: NOW + 1 }, { expiresAt: NOW + HOUR - 1 },
    ];
    expect(other).toHaveLength(Object.keys(approval()).length);
    for (const change of other) {
      expect(approvalDigest(approval(change)), JSON.stringify(change)).not.toBe(approvalDigest(approval()));
      expect(await judge(approval(change), genuine), JSON.stringify(change)).not.toBeNull();
    }
  });

  it.each<[string, Partial<Approval>, string[], object, RegExp]>([
    ["an action that does not exist", { action: "pay" }, ["alice", "bob"], {}, /nothing is known/],
    ["one that is valid for longer than an hour", { expiresAt: NOW + HOUR + 1 }, ["alice", "bob"], {}, /more than an hour/],
    ["one that ends before it begins", { expiresAt: NOW }, ["alice", "bob"], {}, /more than an hour/],
    ["one that had expired", {}, ["alice", "bob"], { at: NOW + HOUR + 1 }, /expired/],
    ["one from the future", {}, ["alice", "bob"], { at: NOW - 61 }, /future/],
    ["one for another deployment", { deployment: "other" }, ["alice", "bob"], {}, /another deployment/],
    ["one for another chain", { chainId: 1 }, ["alice", "bob"], {}, /another deployment/],
    ["one under an older list", { listVersion: 0 }, ["alice", "bob"], {}, /another list/],
    ["one under a list with the same number", { listHash: h(3) }, ["alice", "bob"], {}, /another list/],
    ["one person", {}, ["alice"], {}, /exactly two/],
    ["three persons, of whom one could be made up", {}, ["alice", "bob", "carol"], {}, /exactly two/],
    ["someone who is not on the list", {}, ["alice", "dave"], {}, /dave is not on the list/],
    ["someone who is suspended", {}, ["alice", "bob"], { suspended: new Set(["bob"]) }, /bob cannot approve/],
    ["a first list, when there is one", { action: "start" }, ["alice", "bob", "carol"], {}, /only the first list/],
    ["a recovery by operators", { action: "recover" }, ["alice", "bob", "carol"], {}, /the officer, the witness's owner and the deployer/],
    ["a recovery by two of three", { action: "recover" }, ["officer", "deployer"], {}, /the officer, the witness's owner and the deployer/],
    ["a release by those who can only recover", {}, ["officer", "deployer"], {}, /not on the list/],
  ])("does not count: %s", async (_, change, who, more, why) => {
    expect(await judge(approval(change), who, more)).toMatch(why);
  });

  it("counts for persons and not for signatures", async () => {
    const a = approval();
    const { alice, bob } = (await signed(a, ["alice", "bob"])) as { alice: Hex; bob: Hex };
    for (const [what, set] of Object.entries({ "one signature for two": { alice, bob: alice }, "each other's": { alice: bob, bob: alice }, "nothing": { alice, bob: "0x" }, "no text": { alice, bob: null as never } })) expect(await judge(a, set), what).toMatch(/not valid/);
    // The same signature written in another way is not another one, and not accepted.
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const [r, s, v] = [`0x${bob.slice(2, 66)}`, `0x${bob.slice(66, 130)}`, bob.slice(130)] as [Hex, Hex, string];
    const twin = concat([r, pad(numberToHex(n - BigInt(s))), v === "1b" ? "0x1c" : "0x1b"]);
    expect(isPlainSignature(bob)).toBe(true);
    expect(isPlainSignature(twin)).toBe(false);
    for (const written of [twin, bob.toUpperCase().replace("0X", "0x"), `${bob}00`, `${bob.slice(0, 130)}00`]) expect(await judge(a, { alice, bob: written }), written).toMatch(/not valid/);
    // One key under two names, in a list that should never have been.
    const twice = { ...first, operators: [first.operators[0]!, { ...first.operators[1]!, key: small(1) }, first.operators[2]!] };
    const b = approval({ listHash: contentHash(listText(twice)) });
    const one = (await signed(b, ["alice"])).alice as Hex;
    expect(await judge(b, { alice: one, bob: one }, { current: twice })).toMatch(/one key counts for one person/);
  });

  it("is nothing if a field is missing, has another type, or is one too many", async () => {
    const genuine = await signed(approval(), ["alice", "bob"]);
    for (const field of Object.keys(approval()) as (keyof Approval)[]) for (const value of [undefined, null, {}, "0x1", -1, 1.5]) {
      if (typeof value === "string" && ["deployment", "action", "target"].includes(field)) continue;
      expect(await judge({ ...approval(), [field]: value } as Approval, genuine), `${field} ${value}`).toMatch(/cannot be read/);
    }
    expect(await judge({ ...approval(), extra: 1 } as Approval, genuine)).toMatch(/cannot be read/);
  });

  it("starts with all of the first list, and with nobody else", async () => {
    const a = approval({ action: "start", target: "1", listVersion: 0, listHash: ZERO_HASH, content: contentHash(listText(first)) });
    const start = async (change: Partial<Approval> = {}, who = ["alice", "bob", "carol"], list = first) => judge({ ...a, ...change }, who, { current: null, first: list });
    expect(await start()).toBeNull();
    expect(await start({}, ["alice", "bob"])).toMatch(/everyone/);
    expect(await start({ content: h(1) })).toMatch(/another first list/);
    expect(await start({}, ["alice", "bob", "carol"], { ...first, chainId: 1 })).toMatch(/another first list/);
    expect(await start({ deployment: "other" })).toMatch(/another first list/);
    expect(await start({ chainId: 1 })).toMatch(/another first list/);
    expect(await start({ listVersion: 1 })).toMatch(/there was none/);
    expect(await start({ listHash: h(1) })).toMatch(/there was none/);
    expect(await start({ action: "release" })).toMatch(/only the first list/);
  });

  it("puts operators back with the three keys that can do nothing else", async () => {
    expect(await judge(approval({ action: "recover" }), ["officer", "witnessOwner", "deployer"])).toBeNull();
  });

  it("counts from the second an operator's time begins until the one before it ends", async () => {
    const o = first.operators[0] as Operator;
    expect([o.from - 1, o.from, o.until - 1, o.until].map((at) => isActive(o, at))).toEqual([false, true, true, false]);
    const late = approval({ issuedAt: o.until - 10, expiresAt: o.until + 10 });
    expect(await judge(late, ["alice", "bob"], { at: o.until - 1 })).toBeNull();
    expect(await judge(late, ["alice", "bob"], { at: o.until })).toMatch(/cannot approve anything/);
  });
});

describe("a list of operators", () => {
  const next = (change: Partial<OperatorList> = {}): OperatorList => ({ ...first, version: 2, previous: contentHash(listText(first)), ...change });
  const revoke = (name: string, change = {}) => ({ person: name, key: small(names[name] as number), seq: 3, head: h(3), version: 2, ...change });

  it("is read only in the form that was hashed", () => {
    const text = listText(first);
    expect(parseList(text)).toEqual(first);
    for (const other of [JSON.stringify(first, null, 1), text.replace("{", '{"extra":1,'), text.replace('"canon"', '""'), text.replace(small(50), account(50).address)]) expect(() => parseList(other), other.slice(0, 60)).toThrow(/not (a list|in the canonical form)/);
  });

  it("begins with three operators who showed that they have their keys", async () => {
    const start = (change: Partial<OperatorList> = {}) => listProblem({ ...first, ...change }, null, "start", NOW);
    const [alice, bob, carol] = first.operators as [Operator, Operator, Operator];
    expect(await start()).toBeNull();
    expect(await start({ operators: [alice, bob] })).toMatch(/takes three/);
    expect(await start({ version: 2 })).toMatch(/version 1/);
    expect(await start({ previous: h(1) })).toMatch(/version 1/);
    expect(await start({ revoked: [revoke("dave")] })).toMatch(/version 1/);
    expect(await listProblem(first, null, "list", NOW)).toMatch(/only the first list/);
    expect(await listProblem(first, first, "start", NOW)).toMatch(/only the first list/);
    for (const [field, value] of [["person", "alice"], ["login", "alice"]] as const) expect(await start({ operators: [alice, bob, await enrol("carol", { [field]: value })] })).toMatch(new RegExp(`the same ${field}`));
    expect(await start({ operators: [alice, bob, await enrol("carol", { key: small(1) }, 1)] })).toMatch(/the same key/);
    // Each way in which a person did not show it.
    const { proof } = carol;
    for (const wrong of [{ proof: alice.proof }, { proof: "0x" as Hex }, { proof, challenge: h(8) }, { proof, person: "carola" }, { proof, login: "carola" }, { proof, enrolledAt: NOW - 5 }]) expect(await start({ operators: [alice, bob, await enrol("carol", wrong)] }), JSON.stringify(wrong)).toMatch(/has not shown/);
    expect(await start({ operators: [alice, bob, await enrol("carol", { enrolledAt: NOW + 61 })] })).toMatch(/has not shown/);
    expect(await start({ operators: [alice, bob, await enrol("carol", { until: NOW - DAY })] })).toMatch(/ends before it begins/);
    expect(await start({ operators: [alice, bob, await enrol("carol", { until: NOW + MAX_VALIDITY })] })).toBeNull();
    expect(await start({ operators: [alice, bob, await enrol("carol", { until: NOW + MAX_VALIDITY + 1 })] })).toMatch(/90 days/);
  });

  it("gives one key one role", async () => {
    const start = (change: Partial<OperatorList>) => listProblem({ ...first, ...change }, null, "start", NOW);
    for (const recovery of [{ ...first.recovery, officer: small(1) }, { ...first.recovery, officer: small(12) }, { ...first.recovery, deployer: small(53) }]) expect(await start({ recovery })).toMatch(/two roles/);
    expect(await start({ terms: { ...first.terms, checker: small(1) } })).toMatch(/two roles/);
    // The key for the API's history belongs to nobody who approves anything, and not to the checker either.
    for (const n of [1, 11, 53]) expect(await start({ terms: { ...first.terms, historyKey: small(n) } }), String(n)).toMatch(/two roles/);
    expect(await start({ terms: { ...first.terms, historyKey: small(60) } })).toBeNull();
  });

  it("says that providers are independent only with a record, two companies and 90 days at most", async () => {
    const start = (rpc: Partial<OperatorList["rpc"]>) => listProblem({ ...first, rpc: { ...first.rpc, ...rpc } }, null, "start", NOW);
    expect(await start({ record: null })).toMatch(/needs a record/);
    expect(await start({ level: 1, providers: first.rpc.providers.slice(0, 1) })).toMatch(/two companies/);
    expect(await start({ level: 0, record: null, providers: [] })).toBeNull();
    expect(await start({ until: NOW + MAX_VALIDITY + 1 })).toMatch(/90 days/);
    expect(await start({ providers: [{ company: "one", hosts: ["a.test"] }, { company: "one", hosts: ["b.test"] }] })).toMatch(/twice/);
    expect(await start({ providers: [{ company: "one", hosts: ["a.test"] }, { company: "two", hosts: ["a.test"] }] })).toMatch(/twice/);
    expect([rpcLevel(first, first.rpc.until - 1), rpcLevel(first, first.rpc.until)]).toEqual([2, 0]); // It lapses.
    expect([companyOf(first, "https://one.test/key"), companyOf(first, "http://two.test:8545"), companyOf(first, "http://two.test:1"), companyOf(first, "https://a.one.test")]).toEqual(["one", "two", null, null]);
  });

  it("lets the key for the API's history begin and change, but never end", async () => {
    const signs = { ...first, terms: { ...first.terms, historyKey: small(60) } };
    const after = (previous: OperatorList, terms: OperatorList["terms"]) => listProblem({ ...first, version: 2, previous: contentHash(listText(previous)), terms }, previous, "list", NOW);
    expect(await after(first, signs.terms)).toBeNull();
    expect(await after(signs, { ...first.terms, historyKey: small(61) })).toBeNull();
    expect(await after(signs, first.terms)).toMatch(/has to go on signing its history/);
    expect(() => parseList(listText({ ...signs, terms: { ...first.terms, historyKey: "0x12" as Address } }))).toThrow();
  });

  it("follows from the one before it, and makes nobody disappear", async () => {
    const check = (change: Partial<OperatorList> = {}) => listProblem(next(change), first, "list", NOW);
    const [alice, bob, carol] = first.operators as [Operator, Operator, Operator];
    expect(await check()).toBeNull();
    for (const wrong of [{ version: 3 }, { previous: h(1) }]) expect(await check(wrong)).toMatch(/does not follow/);
    expect(await check({ operators: await Promise.all(["alice", "bob", "carol"].map(async (n) => ({ ...(await enrol(n)), proof: await account(names[n]!).signTypedData(enrolmentTypedData("other", 4663, await enrol(n))) }))), deployment: "other" })).toMatch(/another deployment/);
    expect(await check({ operators: [alice, bob] })).toMatch(/carol is gone/);
    expect(await check({ operators: [alice, bob, await enrol("carol", { login: "mallory" })] })).toMatch(/only the time of carol/);
    expect(await check({ operators: [alice, bob, { ...carol, until: NOW + MAX_VALIDITY }] })).toBeNull(); // Extended, after another look.
    const other = { ...first, revoked: [revoke("dave", { version: 1 })] };
    expect(await listProblem({ ...other, version: 2, previous: contentHash(listText(other)), revoked: [] }, other, "list", NOW)).toMatch(/revocation cannot be changed/);
    expect(await listProblem({ ...other, version: 2, previous: contentHash(listText(other)), revoked: [revoke("dave", { version: 1, seq: 4 })] }, other, "list", NOW)).toMatch(/revocation cannot be changed/);
  });

  it("revokes only operators that there are, for ever", async () => {
    const check = (change: Partial<OperatorList>) => listProblem(next(change), first, "list", NOW);
    const [alice, bob, carol] = first.operators as [Operator, Operator, Operator];
    expect(await check({ operators: [alice, bob], revoked: [revoke("carol")] })).toBeNull();
    expect(await check({ revoked: [revoke("dave")] })).toMatch(/dave cannot be revoked/);
    expect(await check({ operators: [alice, bob], revoked: [revoke("carol", { person: "alice" })] })).toMatch(/cannot be revoked/);
    expect(await check({ operators: [alice, bob], revoked: [revoke("carol", { version: 1 })] })).toMatch(/cannot be revoked/);
    expect(await check({ operators: [alice, bob, carol], revoked: [revoke("carol")] })).toMatch(/cannot come back/);
    expect(await check({ operators: [alice, bob], revoked: [revoke("carol"), revoke("carol")] })).toMatch(/revoked twice/);
  });

  it("lets nobody new approve anything before others had time to object", async () => {
    const [alice, bob, carol] = first.operators as [Operator, Operator, Operator];
    for (const [how, wait] of [["list", ENROLMENT_WAIT], ["recover", RECOVERY_WAIT]] as const) {
      const at = async (from: number) => listProblem(next({ operators: [alice, bob, carol, await enrol("dave", { from, enrolledAt: NOW })] }), first, how, NOW);
      expect(await at(NOW + wait)).toBeNull();
      expect(await at(NOW + wait - 1)).toMatch(new RegExp(`has to wait ${wait / HOUR} hours`));
    }
    // The same person with a new key is new as well.
    expect(await listProblem(next({ operators: [alice, bob, await enrol("carol", { key: small(4) }, 4)], revoked: [revoke("carol")] }), first, "list", NOW)).toMatch(/carol is new/);
  });

  it("a recovery changes nothing but the operators", async () => {
    for (const change of [{ terms: { ...first.terms, refundWallet: small(60) } }, { rpc: { ...first.rpc, level: 1 as const } }, { recovery: { ...first.recovery, officer: small(60) } }]) {
      expect(await listProblem(next(change), first, "recover", NOW)).toMatch(/nothing but the operators/);
      expect(await listProblem(next(change), first, "list", NOW)).toBeNull();
    }
  });

  it("allows the full price and each discount, rounded up, and nothing else", () => {
    expect(allowedPrices(first, "/v1/quote")).toEqual([5000n, 4750n, 4250n, 3500n]);
    expect(allowedPrices(first, "/v1/nothing")).toEqual([]);
    expect(allowedPrices(first, "constructor")).toEqual([]);
    expect(discounted(3n, 5000)).toBe(2n);
  });

  it("knows whose signature it is, or nobody's", async () => {
    const typed = approvalTypedData(approval());
    expect(await signerOf(typed, await account(1).signTypedData(typed))).toBe(small(1));
    for (const nothing of [undefined, null, 5, "0x", `0x${"00".repeat(64)}1b`]) expect(await signerOf(typed, nothing)).toBeNull();
  });
});
