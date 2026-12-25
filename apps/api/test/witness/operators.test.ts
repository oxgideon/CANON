// Version 5: what operators sign, who checks it, and what a stolen login, a stolen key or a changed database can still do.
import { randomUUID } from "node:crypto";
import { type Approval, DAY, type OperatorList, ZERO_HASH, listText } from "@canon/core";
import pg from "pg";
import type { Hex } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parsePin } from "../../src/authority.js";
import { type Store, openStore } from "../../src/db/store.js";
import { WITNESS_VERSION, examine, migrate } from "../../src/witness-schema.js";
import { GENESIS, Witness, localSigner, openSession } from "../../src/witness.js";
import { key } from "../harness.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS, Server } from "./cluster.js";
import { agree, approve, change, enrol, establish, firstList, historyKey, keys, message, newest, operatorEnv, pinOf, pinText, request, seconds, sign, start } from "./operators.js";
import { PARTIES, h, standInClient } from "./stand-in.js";
import { installV1, now, rawApi, sqlOn } from "./v1.js";
import { until } from "./world.js";

const log = { info() {}, warn() {}, error() {}, fatal() {} } as never;
const small = (name: string) => keys[name]!.address.toLowerCase() as Hex;

describe.skipIf(!HAS_CLUSTERS)("what operators sign", () => {
  let server: Server;
  let name: string;
  let list: OperatorList;
  let n = 0;
  const open: { close(): unknown }[] = [];
  const sql = <T = any>(text: string, values?: unknown[], login?: string) => sqlOn(server, name)<T>(text, values, login);
  const as = async <T>(work: (client: pg.Client) => Promise<T>) => {
    const client = new pg.Client({ connectionString: server.url("postgres", server.port, name) });
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  };
  beforeAll(async () => {
    server = await Server.create();
    await server.sql("CREATE DATABASE v5");
    name = "v5";
    await installV1(sql as never);
    await as((client) => migrate(client, "upgrade", {}));
  }, 60_000);
  /** Each test has a witness of its own, with a first list and nothing else. */
  beforeEach(async () => {
    await blank();
    list = await start(sql);
  });
  const blank = async () => {
    name = `t${++n}`;
    await server.sql(`CREATE DATABASE ${name} TEMPLATE v5`);
    await sql("UPDATE canon_witness.state SET server = canon_witness._server(), checker_seen = now() + interval '1 day'");
  };
  afterEach(async () => void (await Promise.all(open.splice(0).map((o) => o.close()))));
  afterAll(() => server?.destroy(), 60_000);

  const freeze = (who = "alice") => sql("SELECT canon_witness.freeze($1, 'test')", [WITNESS_VERSION], who);
  const raw = async () => {
    const own = rawApi(sql as never);
    await own.open(WITNESS_VERSION);
    return own;
  };
  /** An API's own client of the witness. */
  const api = async (store?: Store, pin = pinOf(list), more = {}) => {
    const own = store ?? (await openStore(":memory:"));
    const witness = new Witness(server.url("api", server.port, name), own, log, false, { pin, problem: () => null, trust: () => ({ charges: true, claims: true }), signer: localSigner(historyKey), checker: standInClient(sql), ...more });
    open.push(witness);
    witness.start();
    return { witness, store: own };
  };
  const status = ({ witness }: Awaited<ReturnType<typeof api>>, expected: RegExp) => until(() => witness.status, (s) => expected.test(s));
  const payment = (id = randomUUID()) => ({ key: id, validBefore: now() + 600, ...PARTIES, amountUnits: "5" });
  /** What an operator's command, or a new API, says about everything that was ever approved. */
  const believed = (pin = pinOf(list)) => openSession((text, values) => sql(text, values), pin).then(() => null, (error: Error) => error.message);
  const decisions = async () => Number((await sql("SELECT count(*) AS n FROM canon_witness.payments WHERE decision IS NOT NULL"))[0].n);

  it("any two of three release a payment, and everything that they signed is kept and can be checked", async () => {
    const own = await raw();
    for (const [i, [a, b]] of ([["alice", "bob"], ["bob", "carol"], ["carol", "alice"]] as const).entries()) {
      await own.register(`k${i}`);
      await own.leave();
      await own.open(WITNESS_VERSION);
      expect(await approve(sql, await request(sql, "release", `k${i}`, { who: a }), b)).toMatch(/1 payments are no longer held/);
    }
    expect(await believed()).toBeNull();
    expect((await as((client) => examine(client))).problems).toEqual([]);
    expect(await sql("SELECT count(*) AS n FROM canon_witness.evidence(0)", [], "bob")).toEqual([{ n: "4" }]);
  });

  it.each<[string, Partial<Approval>, string]>([
    ["another deployment", { deployment: "other" }, "CW017"],
    ["another chain", { chainId: 1 }, "CW017"],
    ["another list", { listHash: `0x${"1".repeat(64)}` }, "CW017"],
    ["an older list", { listVersion: 0 }, "CW017"],
    ["more than an hour", { expiresAt: seconds() + 7200 }, "CW017"],
    ["no time at all", { issuedAt: seconds(), expiresAt: seconds() }, "CW017"],
    ["an hour that is over", { issuedAt: seconds() - 7200, expiresAt: seconds() - 3700 }, "CW017"],
    ["an hour that has not come", { issuedAt: seconds() + 3000, expiresAt: seconds() + 6000 }, "CW017"],
    ["a history that there never was", { head: `0x${"1".repeat(64)}` }, "CW004"],
    ["an entry that there is not yet", { seq: 99 }, "CW004"],
  ])("a message is refused by the witness if it is for %s", async (_, wrong, expected) => {
    const own = await raw();
    await own.register("k");
    const code = await request(sql, "confirm", "", wrong).then(() => "accepted", (e) => e.code);
    expect(code).toBe(expected);
    await request(sql, "confirm"); // And a proper one is not.
  });

  it("a message counts once, whatever became of it, and for its hour only", async () => {
    await raw();
    const m = await message(sql, "confirm");
    const unreadable = { ...m, requestId: "0x1" };
    await expect(sql("SELECT canon_witness.request($1, $2, $3)", [WITNESS_VERSION, JSON.stringify(unreadable), await sign(m, "alice")], "alice")).rejects.toMatchObject({ code: "CW017" });
    for (const field of Object.keys(m)) for (const value of [undefined, null]) await expect(sql("SELECT canon_witness.request($1, $2, $3)", [WITNESS_VERSION, JSON.stringify({ ...m, [field]: value }), await sign(m, "alice")], "alice"), field).rejects.toThrow();
    for (const nothing of ["", "0x", null]) await expect(sql("SELECT canon_witness.request($1, $2, $3)", [WITNESS_VERSION, JSON.stringify(m), nothing], "alice"), String(nothing)).rejects.toThrow();
    const ask = async (who = "alice") => (await sql("SELECT canon_witness.request($1, $2, $3) AS id", [WITNESS_VERSION, JSON.stringify(m), await sign(m, who)], who))[0].id as string;
    const id = await ask();
    await expect(ask()).rejects.toMatchObject({ code: "23505" });
    await expect(ask("bob")).rejects.toMatchObject({ code: "23505" });
    await approve(sql, id);
    await expect(ask()).rejects.toMatchObject({ code: "23505" });
    await expect(approve(sql, id, "carol")).rejects.toThrow(/nothing with this number/);
    // One that was asked for in time, and looked at too late.
    const late = await request(sql, "confirm", "", { issuedAt: seconds() - 3599, expiresAt: seconds() + 1 });
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    await expect(approve(sql, late)).rejects.toMatchObject({ code: "CW017" });
  });

  it("no person approves twice: not with one login, not with one key, and not through somebody else's login", async () => {
    await freeze();
    const id = await request(sql, "resume");
    await expect(approve(sql, id, "alice")).rejects.toMatchObject({ code: "CW009" });
    // Alice has stolen Bob's login, and not his key. The witness cannot see that, and everyone else does.
    const [{ message: m }] = await sql("SELECT message FROM canon_witness.approvals WHERE id = $1", [id]);
    await sql("SELECT canon_witness.approve($1, $2, $3)", [id, m.content, await sign(m, "alice")], "bob");
    expect(await believed()).toMatch(/the signature of bob is not valid/);
    // Asked for with Bob's login alone, Bob's own command does not go on with it either.
  });

  it("after anything that was not signed, an API decides nothing more, and neither does the next one", async () => {
    const a = await api();
    await status(a, /^active$/);
    const [before, p] = [payment(), payment()];
    await a.witness.register(before, true);
    await a.witness.decide(before, "response", h("x"));
    await a.witness.register(p, true);
    await a.witness.close();
    const b = await api(a.store);
    await status(b, /^active$/);
    // Whoever has both logins, and one key.
    const m = await message(sql, "release", p.key);
    const forged = await sign(m, "mallory");
    const [{ id }] = await sql("SELECT canon_witness.request($1, $2, $3) AS id", [WITNESS_VERSION, JSON.stringify(m), await sign(m, "alice")], "alice");
    await sql("SELECT canon_witness.approve($1, $2, $3)", [id, m.content, forged], "bob");
    await expect(b.witness.decide(p, "response", h("y"))).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    await status(b, /halted: its history cannot be believed.*signature of bob/);
    await b.witness.close();
    await sql("UPDATE canon_witness.state SET lease_until = '-infinity'");
    const epochs = await sql("SELECT count(*) AS n FROM canon_witness.history WHERE kind = 'open'");
    for (const store of [a.store, await openStore(":memory:")]) {
      const c = await api(store);
      await status(c, /halted/);
      await expect(c.witness.register(payment(), true)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
      await expect(c.witness.decide(p, "response", h("y"))).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
      await c.witness.close();
    }
    expect(await sql("SELECT count(*) AS n FROM canon_witness.history WHERE kind = 'open'")).toEqual(epochs);
    expect(await decisions()).toBe(1);
  }, 30_000);

  it("whoever owns the database can change no part of an approval without everyone noticing", async () => {
    const own = await raw();
    await own.register("k");
    await own.leave();
    await own.open(WITNESS_VERSION);
    const m = await message(sql, "release", "k");
    await agree(sql, "release", "k", m);
    expect(await believed()).toBeNull();
    const [row] = await sql("SELECT id, seq, message, signatures FROM canon_witness.approvals WHERE action = 'release'");
    const other = await agree(sql, "confirm").then(async () => (await sql("SELECT signatures FROM canon_witness.approvals WHERE action = 'confirm'"))[0].signatures);
    const h = `0x${"1".repeat(64)}`;
    const fields = { deployment: "x", chainId: 1, action: "close", target: "k2", content: h, seq: m.seq - 1, head: h, listVersion: 2, listHash: h, requestId: h, issuedAt: m.issuedAt - 1, expiresAt: m.expiresAt - 1 };
    expect(Object.keys(fields).sort()).toEqual(Object.keys(m).sort());
    const { alice, bob } = row.signatures;
    const attempts: [string, string, unknown][] = [
      ...Object.entries(fields).map(([field, value]): [string, string, unknown] => [field, "message", { ...row.message, [field]: value }]),
      ["one signature", "signatures", { alice }], ["none", "signatures", {}], ["one twice", "signatures", { alice, bob: alice }], ["exchanged", "signatures", { alice: bob, bob: alice }], ["under another name", "signatures", { alice, carol: bob }],
      ["one more", "signatures", { alice, bob, carol: bob }], ["of another approval", "signatures", other],
    ];
    for (const [what, column, value] of attempts) {
      await sql(`UPDATE canon_witness.approvals SET ${column} = $1 WHERE id = $2`, [JSON.stringify(value), row.id]);
      expect(await believed(), what).toMatch(/cannot be believed/);
      await sql(`UPDATE canon_witness.approvals SET ${column} = $1 WHERE id = $2`, [JSON.stringify(row[column]), row.id]);
    }
    expect(await believed()).toBeNull();
    for (const column of ["message", "signatures"]) {
      await sql(`UPDATE canon_witness.approvals SET ${column} = NULL WHERE id = $1`, [row.id]);
      expect(await believed(), column).toMatch(/nobody signed this release/);
      await sql(`UPDATE canon_witness.approvals SET ${column} = $1 WHERE id = $2`, [JSON.stringify(row[column]), row.id]);
    }
    await sql("UPDATE canon_witness.approvals SET seq = NULL WHERE id = $1", [row.id]);
    expect(await believed()).toMatch(/nobody signed this release/);
    await sql("UPDATE canon_witness.approvals SET seq = $2 WHERE id = $1", [row.id, row.seq]);
    // A genuine approval, written down a second time.
    await sql("SELECT canon_witness._append('release', 'k', 'alice 1 ', 'bob')");
    await sql("INSERT INTO canon_witness.approvals (action, target, detail, requested_by, approved_by, approved_at, request_id, message, signatures, seq) SELECT action, target, detail, requested_by, approved_by, approved_at, 'again', message, signatures, (SELECT seq FROM canon_witness.state) FROM canon_witness.approvals WHERE id = $1", [row.id]);
    expect(await believed()).toMatch(/used before|something had happened/);
  }, 30_000);

  it("an approval is about the history that was looked at, as closely as each action needs", async () => {
    const own = await raw();
    await own.register("k");
    await own.leave();
    await own.open(WITNESS_VERSION);
    const [confirm, release, next] = [await message(sql, "confirm"), await message(sql, "release", "k"), await message(sql, "list", "2")];
    // Something else happened, which matters to a list and to neither of the others.
    await own.register("other");
    const following = { ...list, version: 2, previous: pinOf(list).hash };
    await expect(request(sql, "list", "2", { ...next, payload: listText(following) })).rejects.toMatchObject({ code: "CW004" });
    await agree(sql, "release", "k", release);
    await agree(sql, "confirm", "", confirm);
    // Now to the payment itself, and a new start.
    const [again, close] = [await message(sql, "confirm"), await message(sql, "close", "k")];
    await own.leave();
    await own.open(WITNESS_VERSION);
    await expect(request(sql, "confirm", "", again)).rejects.toMatchObject({ code: "CW004" });
    await agree(sql, "release", "k");
    await expect(request(sql, "close", "k", close)).rejects.toMatchObject({ code: "CW004" });
    await freeze();
    const resume = await message(sql, "resume");
    await sql("SELECT canon_witness.suspend('carol')", [], "alice");
    await expect(request(sql, "resume", "", resume)).rejects.toMatchObject({ code: "CW004" });
    expect(await believed()).toBeNull();
  });

  it("the first list needs three persons with their keys, all of them, and an API needs exactly that list", async () => {
    await blank();
    const [{ deployment }] = await sql("SELECT deployment FROM canon_witness.state");
    const own = await firstList(deployment);
    await expect(raw()).rejects.toMatchObject({ code: "CW016" });
    await expect(freeze()).resolves.toBeDefined(); // Stopping needs no list.
    await expect(request(sql, "resume")).rejects.toMatchObject({ code: "CW016" });
    await expect(establish(sql, { ...own, operators: own.operators.slice(0, 2) })).rejects.toMatchObject({ code: "CW017" });
    await expect(establish(sql, { ...own, deployment: "other" })).rejects.toMatchObject({ code: "CW017" });
    for (const login of ["alice", "api"]) await expect(sql("SELECT canon_witness.establish(5, '{}', '{}', '')", [], login)).rejects.toThrow(/permission denied/);
    // The owner of the witness makes up the third one. Nobody believes it.
    await sql("CREATE DATABASE forged_list TEMPLATE v5");
    const honest = name;
    name = "forged_list";
    const forged = await firstList((await sql("SELECT deployment FROM canon_witness.state"))[0].deployment);
    await establish(sql, forged, {}, ["alice", "bob"]);
    expect(await believed(pinOf(forged))).toMatch(/everyone on the first list/);
    name = honest;
    await establish(sql, own);
    await agree(sql, "resume");
    list = own;
    await status(await api(), /^active$/);
    await sql("UPDATE canon_witness.state SET lease_until = '-infinity'");
    for (const pin of [{ version: 1, hash: ZERO_HASH }, { version: 2, hash: ZERO_HASH }]) await status(await api(undefined, pin), /halted.*OPERATOR_LIST/);
  }, 30_000);

  it("a list that was changed only in the database stops the API at once, and for good", async () => {
    const a = await api();
    await status(a, /^active$/);
    const changed = { ...list, terms: { ...list.terms, vaults: [...list.terms.vaults, small("mallory")] } };
    await sql("UPDATE canon_witness.lists SET document = $1, hash = $2", [listText(changed), pinOf(changed).hash]);
    await status(a, /halted: its list of operators was changed/);
    await expect(a.witness.register(payment(), true)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    await a.witness.close();
    await status(await api(a.store), /halted/);
    expect(await believed(pinOf(changed))).toMatch(/cannot be believed/);
  }, 30_000);

  it("one operator changes nothing about the list, and two change it in the open", async () => {
    const edit = { terms: { ...list.terms, vaults: [...list.terms.vaults, small("dave")] } };
    const next = { ...list, version: 2, previous: pinOf(list).hash, ...edit };
    const id = await request(sql, "list", "2", { payload: listText(next) });
    await expect(approve(sql, id, "alice")).rejects.toMatchObject({ code: "CW009" });
    await expect(approve(sql, id, "bob", `0x${"1".repeat(64)}`)).rejects.toMatchObject({ code: "CW015" });
    expect((await newest(sql))!.version).toBe(1);
    // The text that waits is exchanged for another. What was signed is the first.
    await sql("UPDATE canon_witness.proposals SET records = $1 WHERE id = $2", [listText({ ...next, terms: list.terms }), id]);
    await expect(approve(sql, id, "bob")).rejects.toMatchObject({ code: "CW015" });
    await sql("UPDATE canon_witness.proposals SET records = $1 WHERE id = $2", [listText(next), id]);
    // The API that runs follows it, and one that knows only the first list accepts what follows from it.
    const a = await api();
    await status(a, /^active$/);
    const again = await change(sql, () => edit);
    await until(() => a.witness.register(payment(), true).then(() => a.witness.status), (s) => s === "active");
    expect(await believed()).toBeNull();
    expect(await believed(pinOf(again))).toBeNull();
    // What was signed under the old list is over.
    await expect(approve(sql, id, "carol")).rejects.toMatchObject({ code: "CW017" });
  }, 30_000);

  it("someone new shows their key, is let in by two, and can do nothing for a day", async () => {
    const add = async (from: number) => change(sql, async (l) => ({ operators: [...l.operators, await enrol(l.deployment, "dave", { from, enrolledAt: seconds() })] }));
    await expect(add(seconds())).rejects.toMatchObject({ code: "CW017" });
    await expect(add(seconds() + DAY - 100)).rejects.toMatchObject({ code: "CW017" });
    await sql("CREATE ROLE dave LOGIN IN ROLE canon_witness_operator").catch(() => {});
    await add(seconds() + DAY + 100);
    expect(await believed()).toBeNull();
    await raw();
    await expect(request(sql, "confirm", "", { who: "dave" })).rejects.toMatchObject({ code: "CW016" });
    const id = await request(sql, "confirm");
    await expect(approve(sql, id, "dave")).rejects.toMatchObject({ code: "CW016" });
    // The wait is not only the witness's word. Somebody changes its rule and approves with a key that is new.
    const [{ source }] = await sql("SELECT pg_get_functiondef('canon_witness._person'::regproc) AS source");
    await sql(source.replace("at < (o->>'from')::bigint OR", ""));
    await approve(sql, id, "dave");
    expect(await believed()).toMatch(/dave cannot approve anything at this time/);
  });

  it("an operator whose time is over approves nothing, until two extend it", async () => {
    await blank();
    const [{ deployment }] = await sql("SELECT deployment FROM canon_witness.state");
    const short = await firstList(deployment);
    short.operators[2] = await enrol(deployment, "carol", { until: seconds() + 2 });
    await establish(sql, short);
    list = short;
    await raw();
    await request(sql, "confirm", "", { who: "carol" });
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    await expect(request(sql, "confirm", "", { who: "carol" })).rejects.toMatchObject({ code: "CW016" });
    await change(sql, (l) => ({ operators: l.operators.map((o) => (o.person === "carol" ? { ...o, until: seconds() + 80 * DAY } : o)) }));
    await agree(sql, "confirm", "", { who: "carol" });
    expect(await believed()).toBeNull();
  });

  it("one stops another at once, and only two others can end that or revoke them", async () => {
    const own = await raw();
    for (const k of ["given up early", "given up late", "waiting", "answered"]) await own.register(k);
    await own.decide("answered", "response", "h");
    await approve(sql, await request(sql, "close", "given up early", { who: "bob" }), "carol");
    const trusted = await message(sql, "confirm");
    await approve(sql, await request(sql, "close", "given up late", { who: "carol" }), "bob");
    const old = await request(sql, "confirm", "", { who: "bob" });
    // Suspended: from that moment on nothing by Bob counts, not even what he asked for already.
    await sql("SELECT canon_witness.suspend('bob')", [], "alice");
    await expect(sql("SELECT canon_witness.suspend('alice')", [], "bob")).rejects.toMatchObject({ code: "CW016" });
    await expect(sql("SELECT canon_witness.suspend('nobody')", [], "alice")).rejects.toMatchObject({ code: "CW016" });
    await expect(approve(sql, old, "carol")).rejects.toMatchObject({ code: "CW016" });
    await expect(request(sql, "confirm", "", { who: "bob" })).rejects.toMatchObject({ code: "CW016" });
    // Revoked by two others, who say up to where he was trusted.
    const revoke = { seq: trusted.seq, head: trusted.head, person: "bob", key: small("bob"), version: 2 };
    const next = await change(sql, (l) => ({ operators: l.operators.filter(({ person }) => person !== "bob"), revoked: [revoke] }), ["alice", "carol"]);
    expect(await sql("SELECT key, held, closed FROM canon_witness.payments WHERE decision IS NULL ORDER BY key")).toEqual([
      { key: "given up early", held: "revoked", closed: true }, { key: "given up late", held: "revoked", closed: false }, { key: "waiting", held: "revoked", closed: false },
    ]);
    expect(await sql("SELECT content_hash FROM canon_witness.payments WHERE key = 'answered'")).toEqual([{ content_hash: h("h") }]); // What was decided stays.
    expect((await as((client) => examine(client))).problems).toEqual([]);
    // A setting that still names a list with Bob on it is not enough any more.
    expect(await believed()).toMatch(/revoked an operator, so OPERATOR_LIST has to name/);
    expect(await believed(pinOf(next))).toBeNull();
    await sql("UPDATE canon_witness.state SET lease_until = '-infinity'");
    const a = await api();
    await status(a, /OPERATOR_LIST has to name that one/);
    await expect(a.witness.register(payment(), true)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    await a.witness.close();
    await status(await api(a.store, pinOf(next)), /^active$/);
  }, 30_000);

  it("nobody takes part in revoking themselves, and a revoked key never comes back", async () => {
    const { seq, head } = await message(sql, "confirm");
    const without = (l: OperatorList) => ({ operators: l.operators.filter(({ person }) => person !== "bob"), revoked: [{ person: "bob", key: small("bob"), seq, head, version: 2 }] });
    await expect(change(sql, without, ["alice", "bob"])).rejects.toMatchObject({ code: "CW009" });
    await expect(change(sql, without, ["bob", "carol"])).rejects.toMatchObject({ code: "CW009" });
    await change(sql, without, ["alice", "carol"]);
    // Two who agree on it get it past the witness, and past nobody who checks the list.
    await change(sql, async (l) => ({ operators: [...l.operators, await enrol(l.deployment, "bob", { from: seconds() + 2 * DAY })] }), ["alice", "carol"]);
    expect(await believed()).toMatch(/revoked cannot come back/);
  });

  it("two who can no longer agree are replaced by the three who can do nothing else, while everything is stopped", async () => {
    const recovered = async (change: Partial<OperatorList> = {}, from = seconds() + 3 * DAY + 100): Promise<OperatorList> => ({
      ...list, version: 2, previous: pinOf(list).hash, operators: [list.operators[0]!, await enrol(list.deployment, "dave", { from }), await enrol(list.deployment, "mallory", { from })],
      revoked: await Promise.all(["bob", "carol"].map(async (person) => ({ person, key: small(person), seq: 1, head: `0x${(await sql("SELECT head FROM canon_witness.history WHERE seq = 1"))[0].head}` as Hex, version: 2 }))), ...change,
    });
    await expect(establish(sql, await recovered())).rejects.toMatchObject({ code: "CW014" });
    await freeze();
    await expect(establish(sql, await recovered({}, seconds() + 2 * DAY))).rejects.toMatchObject({ code: "CW017" });
    await expect(establish(sql, await recovered({ terms: { ...list.terms, refundWallet: small("mallory") } }))).rejects.toMatchObject({ code: "CW017" });
    const next = await recovered();
    await establish(sql, next);
    expect(await believed(pinOf(next))).toBeNull();
    // Nobody new can do anything before the three days are over, so nothing goes on.
    await expect(request(sql, "resume", "", { who: "bob" })).rejects.toMatchObject({ code: "CW016" });
    // Two of the three, and somebody else's signature.
    await blank();
    list = await start(sql);
    await freeze();
    const forged = await recovered();
    const m = await message(sql, "recover", "2", { content: pinOf(forged).hash });
    await sql("SELECT canon_witness.establish($1, $2, $3, $4)", [WITNESS_VERSION, JSON.stringify(m), JSON.stringify({ officer: await sign(m, "officer"), deployer: await sign(m, "deployer"), witnessOwner: await sign(m, "mallory") }), listText(forged)]);
    expect(await believed(pinOf(forged))).toMatch(/signature of witnessOwner is not valid/);
  });

  it.each<[string, string, string, string, () => Promise<unknown>]>([
    ["an approval expires", "_fits", "at > (m->>'expiresAt')::bigint OR", "", () => request(sql, "confirm", "", { issuedAt: seconds() - 7200, expiresAt: seconds() - 3700 })],
    ["it is for this deployment", "_fits", "m->>'deployment' IS DISTINCT FROM s.deployment", "false", () => request(sql, "confirm", "", { deployment: "other" })],
    ["it is for this list", "_fits", "OR m->>'listHash' IS DISTINCT FROM", "AND m->>'listHash' IS NULL AND '' IS DISTINCT FROM", () => request(sql, "confirm", "", { listHash: `0x${"1".repeat(64)}` })],
    ["it is for this history", "_fits", "AND '0x' || h.head = m->>'head'", "", () => request(sql, "confirm", "", { head: `0x${"1".repeat(64)}` })],
    ["nothing started since it was confirmed", "_fits", "m->>'action' = 'confirm' AND EXISTS", "false AND EXISTS", async () => {
      const early = await message(sql, "confirm");
      await raw();
      return request(sql, "confirm", "", early);
    }],
    ["whoever asked is still allowed to", "approve", "PERFORM canon_witness._person(a.requested_by);", "", async () => {
      const id = await request(sql, "confirm", "", { who: "bob" });
      await sql("SELECT canon_witness.suspend('bob')", [], "alice");
      return approve(sql, id, "carol");
    }],
    ["a suspension stops", "_person", "h.kind = 'suspend' AND", "false AND", async () => {
      await sql("SELECT canon_witness.suspend('bob')", [], "alice");
      return request(sql, "confirm", "", { who: "bob" });
    }],
    ["someone new waits", "_new_list", "(o->>'from')::bigint < (m->>'issuedAt')::bigint + wait", "false", () => change(sql, async (l) => ({ operators: [...l.operators, await enrol(l.deployment, "dave", { from: seconds() })] }))],
    ["two others revoke", "approve", "r->>'person' = p_person OR a.signatures ? (r->>'person')", "false", async () => {
      const { seq, head } = await message(sql, "confirm");
      return change(sql, (l) => ({ operators: l.operators.slice(0, 2), revoked: [{ person: "carol", key: small("carol"), seq, head, version: 2 }] }), ["alice", "carol"]);
    }],
    ["the list is the one that was signed", "_new_list", "IS DISTINCT FROM m->>'content'", "IS NULL", async () => {
      const next = { ...list, version: 2, previous: pinOf(list).hash };
      return request(sql, "list", "2", { payload: listText(next), content: `0x${"1".repeat(64)}` });
    }],
  ])("the witness's rule that %s is what refuses it", async (_, fn, from, to, attack) => {
    const works = () => attack().then(() => true, (error) => {
      if (/^CW/.test(error.code)) return false;
      throw error;
    });
    expect(await works()).toBe(false);
    await sql("TRUNCATE canon_witness.payments, canon_witness.intents, canon_witness.facts, canon_witness.history, canon_witness.approvals, canon_witness.proposals, canon_witness.lists, canon_witness.signatures");
    await sql("UPDATE canon_witness.state SET seq = 0, head = $1, epoch = NULL, holder = NULL, lease_until = '-infinity'", [GENESIS]);
    list = await start(sql);
    const [{ source }] = await sql("SELECT pg_get_functiondef(oid) AS source FROM pg_proc WHERE proname = $1 AND pronamespace = 'canon_witness'::regnamespace ORDER BY pronargs DESC", [fn]);
    expect(source.split(from)).toHaveLength(2);
    await sql(source.replace(from, to));
    expect(await works()).toBe(true);
  });

  it("while nobody has shown that the providers are independent, nobody new is charged, and nothing is called void", async () => {
    const a = await api();
    await status(a, /^active$/);
    const [paid, open_] = [payment(), payment()];
    for (const p of [paid, open_]) await a.witness.register(p, true);
    await a.witness.close();
    const b = await api(a.store, pinOf(list), { trust: () => ({ charges: false, claims: false }) });
    await status(b, /^active$/);
    await agree(sql, "confirm");
    await expect(b.witness.identity()).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" }); // So nobody is asked to pay.
    await expect(b.witness.decide(open_, "void", null)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(await b.witness.decide(paid, "response", h("x"))).toMatchObject({ decision: "response" }); // Who paid before is still answered.
    expect(await decisions()).toBe(1);
  }, 20_000);

  it("the commands, with a key on another device, and one that signs at once", async () => {
    const file = `file:${server.base}/${name}.db`;
    (await openStore(file)).close();
    const cwd = server.base;
    const run = async (who: string, command: string, args: string[], env: Record<string, string> = {}) => spawnCli(command, args, { WITNESS_OPERATOR_URL: server.url(who, server.port, name), DATABASE_URL: file, ORACLE_PRIVATE_KEY: key(2), ...operatorEnv(who, list), ...env }, cwd);
    const ok = async (...args: Parameters<typeof run>) => {
      const { code, output } = await run(...args);
      if (code) throw new Error(output);
      return output;
    };
    expect(JSON.parse(await ok("alice", "operator", ["list"]))).toMatchObject({ version: 1, hash: pinOf(list).hash, suspended: [], operators: [{ person: "alice" }, { person: "bob" }, { person: "carol" }] });
    // Without a key, the message goes to a file and is signed elsewhere.
    await (await raw()).leave();
    const unsigned = /signed yet\. (\S+approval-confirm-\w+\.json) has/.exec(await ok("alice", "witness", ["confirm"], { OPERATOR_PRIVATE_KEY: "" }))![1] as string;
    const signature = (await ok("alice", "operator", ["sign", unsigned])).trim();
    expect(await run("alice", "operator", ["submit", unsigned, (await ok("bob", "operator", ["sign", unsigned])).trim()])).toMatchObject({ code: 1, output: expect.stringMatching(/not a signature of this message with your key/) });
    const id = /approve (\d+)/.exec(await ok("alice", "operator", ["submit", unsigned, signature]))![1] as string;
    expect(await run("alice", "witness", ["approve", id])).toMatchObject({ code: 1, output: expect.stringMatching(/another person/) });
    expect(await ok("bob", "witness", ["approve", id])).toMatch(/Approved by two enrolled keys: confirm/);
    // In production, a key in the settings is refused.
    expect(await run("alice", "witness", ["confirm"], { NODE_ENV: "production", PUBLIC_API_URL: "https://a.example", DATABASE_URL: "postgres://x.example/a" })).toMatchObject({ code: 1, output: expect.stringMatching(/Sign on a device of your own/) });
    // Someone with Alice's login and another key gets as far as the witness, and Bob's command shows it.
    const m = await message(sql, "confirm");
    const [{ id: forged }] = await sql("SELECT canon_witness.request($1, $2, $3) AS id", [WITNESS_VERSION, JSON.stringify(m), await sign(m, "mallory")], "alice");
    expect(await run("bob", "witness", ["approve", forged])).toMatchObject({ code: 1, output: expect.stringMatching(/signature of whoever asked is not valid/) });
    // Another list, which the second person knows by its hash from elsewhere.
    const next = { ...list, version: 2, previous: pinOf(list).hash, terms: { ...list.terms, vaults: [...list.terms.vaults, small("dave")] } };
    const { writeFileSync } = await import("node:fs");
    const path = `${server.base}/${name}-list.json`;
    writeFileSync(path, JSON.stringify(next, null, 2));
    expect(await run("alice", "operator", ["propose", path])).toMatchObject({ code: 1, output: expect.stringMatching(/canonical form/) });
    expect((await ok("alice", "operator", ["hash", path, "--write"])).trim()).toBe(pinText(next));
    const asked = /approve (\d+)/.exec(await ok("alice", "operator", ["propose", path]))![1] as string;
    expect(await run("bob", "witness", ["approve", asked])).toMatchObject({ code: 1, output: expect.stringMatching(/Compare it with the one that you were given/) });
    expect(await run("bob", "witness", ["approve", asked, "--list", pinText(list)])).toMatchObject({ code: 1 });
    expect(await ok("bob", "witness", ["approve", asked, "--list", pinText(next)])).toMatch(/list 2 is in force/);
    expect(await ok("carol", "operator", ["suspend", "bob"])).toMatch(/bob cannot approve anything/);
    expect(await run("bob", "witness", ["confirm"])).toMatchObject({ code: 1, output: expect.stringMatching(/bob cannot approve anything now/) });
  }, 60_000);

  it("the commands start a witness with its first list", async () => {
    await blank();
    const [{ deployment }] = await sql("SELECT deployment FROM canon_witness.state");
    const cwd = server.base;
    const admin = { WITNESS_ADMIN_URL: server.url("postgres", server.port, name), ORACLE_PRIVATE_KEY: key(2) };
    const ok = async (args: string[], env: Record<string, string> = {}) => {
      const { code, output } = await spawnCli("operator", args, { ...admin, ...env }, cwd);
      if (code) throw new Error(output);
      return output.trim();
    };
    const challenge = await ok(["challenge"]);
    expect(challenge).toMatch(/^0x[0-9a-f]{64}$/);
    const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
    const dir = mkdtempSync(`${server.base}/start-`);
    const operators = [];
    for (const who of ["alice", "bob", "carol"]) {
      const file = `${dir}/${who}.json`;
      const form = await ok(["enrol", who, who, keys[who]!.address, challenge, deployment]);
      writeFileSync(file, form);
      const { digest: _, typedData: __, ...rest } = JSON.parse(form);
      operators.push({ ...rest, from: seconds(), until: seconds() + 80 * DAY, proof: await ok(["sign", file], operatorEnv(who, "")) });
    }
    const path = `${dir}/list.json`;
    writeFileSync(path, JSON.stringify({ ...(await firstList(deployment)), operators }));
    const pin = await ok(["hash", path, "--write"]);
    const [at] = await sql("SELECT seq, head FROM canon_witness.state");
    const draft = `${dir}/start.json`;
    writeFileSync(draft, await ok(["draft", "start", path, deployment, at.seq, at.head]));
    const signatures = await Promise.all(["alice", "bob", "carol"].map(async (who) => `${who}=${await ok(["sign", draft], operatorEnv(who, ""))}`));
    await expect(ok(["establish", draft, path, ...signatures.slice(0, 2)])).rejects.toThrow(/everyone on the first list/);
    expect(await ok(["establish", draft, path, ...signatures])).toContain(`OPERATOR_LIST=${pin}`);
    list = JSON.parse(readFileSync(path, "utf8"));
    expect(await believed(parsePin(pin)!)).toBeNull();
  }, 60_000);
});
