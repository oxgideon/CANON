// The witness alone, on real Postgres servers: its rules, and how the API's side of it deals with every kind of fault.
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Store, openStore } from "../../src/db/store.js";
import { GENESIS, type Registration, Witness, WITNESS_VERSION, localSigner, nextHead, signedCopy } from "../../src/witness.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS, Server, installWitness } from "./cluster.js";
import { startProxy } from "./proxy.js";
import type { OperatorList } from "@canon/core";
import { agree as together, approve as signed, historyKey, operatorEnv, pinOf, request, start } from "./operators.js";
import { h, standInClient, PARTIES, tx } from "./stand-in.js";
import { rawApi } from "./v1.js";
import { putBack } from "./world.js";

const now = () => Math.floor(Date.now() / 1000);
const payment = (validBefore = now() + 120): Registration => ({ key: `k:${randomUUID()}`, validBefore, ...PARTIES, amountUnits: "5000" });
const until = async (condition: () => boolean | Promise<boolean>, ms = 15_000) => {
  for (const end = Date.now() + ms; !(await condition()); ) {
    if (Date.now() > end) throw new Error("waited too long");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const log = { info() {}, warn() {}, error() {}, fatal() {} } as never;
let list: OperatorList;
const open: { close(): Promise<void> }[] = [];
async function client(url: string, store?: Store, requireStandby = false) {
  const own = store ?? (await openStore(":memory:"));
  const witness = new Witness(url, own, log, requireStandby, { pin: pinOf(list), problem: () => null, trust: () => ({ charges: true, claims: true }), signer: localSigner(historyKey), checker: standInClient((text, values, login) => server.sql(text, values, login)) });
  open.push(witness);
  witness.start();
  return { witness, store: own };
}
const active = ({ witness }: { witness: Witness }) => until(async () =>
  // It hears of the checker a moment later.
  witness.status === "active" && !/checker/.test(await witness.identity().then(() => "", (error: Error) => error.message)));

let server: Server;
describe.skipIf(!HAS_CLUSTERS)("the witness", () => {
  /** Brings the witness back to how it was installed, with no time to wait for old leases. */
  const reset = async () => {
    await server.sql(`TRUNCATE canon_witness.payments, canon_witness.intents, canon_witness.facts, canon_witness.history, canon_witness.approvals, canon_witness.proposals, canon_witness.lists, canon_witness.signatures;
    UPDATE canon_witness.state SET seq = 0, head = '${GENESIS}', epoch = NULL, holder = NULL, lease_until = '-infinity', server = NULL, min_valid_before = 0, checker_seen = now() + interval '1 day', require_standby = false, frozen = false`);
    list = await start((text, values, login) => server.sql(text, values, login));
  };
  beforeAll(async () => {
    server = await Server.create();
    await installWitness(server);
    await reset();
  }, 60_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(open.splice(0).map((c) => c.close()));
    await reset();
  });
  afterAll(() => server?.destroy(), 60_000);

  it("lets a login do only what its functions allow", async () => {
    for (const login of ["api", "alice", "checker"])
      for (const attempt of ["SELECT * FROM canon_witness.payments", "UPDATE canon_witness.state SET seq = 0", "DELETE FROM canon_witness.history", "SELECT canon_witness._append('decide', 'k', 'refund', 'api')", "CREATE TABLE canon_witness.x (a int)"])
        await expect(server.sql(attempt, [], login), `${login}: ${attempt}`).rejects.toThrow(/permission denied/);
    await expect(server.sql("SELECT canon_witness.approve(1, '', '')", [], "api")).rejects.toThrow(/permission denied/);
    for (const attempt of ["SELECT canon_witness.freeze(5)", "SELECT * FROM canon_witness.request(5, '{}', '')", "SELECT canon_witness._import('', 'x')"])
      await expect(server.sql(attempt, [], "api"), attempt).rejects.toThrow(/permission denied/);
    await expect(server.sql("SELECT canon_witness._import('', 'x')", [], "alice")).rejects.toThrow(/permission denied/);
    for (const login of ["postgres", "api", "alice"]) await expect(server.sql("SELECT * FROM canon_witness.quarantine('[]', 3)", [], login)).rejects.toThrow(/does not exist/);
    await expect(server.sql("SELECT * FROM canon_witness.open('a', 'b', 2)", [], "alice")).rejects.toThrow(/permission denied/);
  });

  it("keeps the first decision, refuses what breaks its rules, and copies every entry", async () => {
    const api = await client(server.url("api"));
    await active(api);
    const p = payment();
    const free = { decision: null, contentHash: null, held: null };
    expect(await api.witness.register(p, false)).toBeNull();
    expect(await api.witness.decide(p, "response", h("a"))).toBeNull();
    expect(await api.witness.register(p, true)).toEqual(free);
    expect(await api.witness.register(p, false)).toEqual(free);
    const answers = await Promise.all([api.witness.decide(p, "response", h("a")), api.witness.decide(p, "response", h("b")), api.witness.decide(p, "response", h("c"))]);
    // Which proposal the checker found first is a matter of chance. There is one decision, and everyone hears the same.
    expect(["a", "b", "c"].map(h)).toContain(answers[0]!.contentHash);
    expect(answers).toEqual(Array(3).fill(answers[0]));
    expect(await api.witness.register(p, false)).toEqual(answers[0]);
    await expect(api.witness.register(payment(now() + 1000), true)).rejects.toMatchObject({ code: "PAYMENT_MISMATCH" });
    const q = payment();
    await api.witness.register(q, true);
    expect(await api.witness.decide(q, "response", h("a"))).toMatchObject({ decision: "response" });
    const text = { endpoint: "", attestation: "" };
    // The stand-in saw the payment in the transaction that it makes up from the key.
    const corrected = { transactionHash: tx(q.key), hash: h("h1") };
    expect(await api.witness.correct(q.key, corrected.transactionHash, corrected.hash, text)).toEqual(corrected);
    expect(await api.witness.correct(q.key, tx("other"), h("h2"), text)).toEqual(corrected);
    // Both sides compute the same chain of hashes.
    const history = await server.sql<{ seq: string; head: string; kind: string; key: string; data: string }>("SELECT * FROM canon_witness.history ORDER BY seq");
    let head = GENESIS;
    for (const entry of history) expect((head = nextHead(head, { ...entry, seq: Number(entry.seq) }))).toBe(entry.head);
    expect((await api.store.witnessEntries(0, 100)).map((e) => e.head)).toEqual(history.map((e) => e.head));
    expect(history.map((e) => e.kind)).toEqual(["start", "open", "register", ...Array(new Set(history.filter((e) => e.kind === "propose" && e.key === p.key).map((e) => e.data)).size).fill("propose"), "fact", "decide", "register", "propose", "fact", "decide", "propose", "correct"]);
  });

  it("gives one instance at a time the right to decide, and holds what is open when that changes", async () => {
    const a = await client(server.url("api"));
    await active(a);
    const [open_, decided] = [payment(), payment()];
    for (const p of [open_, decided]) await a.witness.register(p, true);
    await a.witness.decide(decided, "response", h("x"));
    const b = await client(server.url("api"), a.store);
    await until(() => /another instance/.test(b.witness.status));
    await expect(b.witness.identity()).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    await expect(b.witness.decide(open_, "response", h("y"))).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    const { epoch } = await a.witness.identity();
    await a.witness.close();
    await active(b);
    expect((await b.witness.identity()).epoch).not.toBe(epoch);
    expect(await b.witness.decide(open_, "response", h("y"))).toMatchObject({ decision: null, held: "cold start" });
    expect(await b.witness.decide(open_, "refund", null)).toMatchObject({ decision: null, held: "cold start" });
    expect(await b.witness.register(decided, false)).toMatchObject({ decision: "response", contentHash: h("x") });
    // The witness cannot check that the chain never took it, so saying so ends no hold.
    expect(await b.witness.decide(open_, "void", null)).toMatchObject({ decision: null, held: "cold start" });
  });

  it("an instance that was stopped for longer than its lease can decide nothing afterwards", async () => {
    const a = await client(server.url("api"));
    await active(a);
    const p = payment();
    await a.witness.register(p, true);
    const { epoch } = await a.witness.identity();
    // Another instance took over meanwhile, and this one has not noticed.
    await server.sql("UPDATE canon_witness.state SET lease_until = now() - interval '1 second'");
    await rawApi(server.sql.bind(server) as never, "other").open(WITNESS_VERSION);
    await expect(a.witness.decide(p, "response", h("late"))).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(await server.sql("SELECT decision, held FROM canon_witness.payments")).toEqual([{ decision: null, held: "cold start" }]);
    expect((await server.sql("SELECT epoch, holder FROM canon_witness.state"))[0]).toMatchObject({ holder: "other", epoch: expect.not.stringMatching(epoch) });
  });

  it("two people have to confirm, and only for the history and server that they looked at", async () => {
    const a = await client(server.url("api"));
    await active(a);
    const p = payment();
    await a.witness.register(p, true);
    await a.witness.close();
    const b = await client(server.url("api"), a.store);
    await active(b);
    const [{ seq, head }] = (await server.sql("SELECT seq, head FROM canon_witness.status()", [], "alice")) as [{ seq: string; head: string }];
    const sql = (text: string, values?: unknown[], login?: string) => server.sql(text, values, login);
    const ask = (action: string, target = "") => request(sql, action, target, { seq: Number(seq), head: `0x${head}` });
    const approve = (id: string, who: string) => signed(sql, id, who);
    await expect(request(sql, "confirm", "", { seq: Number(seq), head: `0x${"1".repeat(64)}` })).rejects.toThrow(/does not have this history/);
    const id = await ask("confirm");
    await expect(approve(id, "alice")).rejects.toThrow(/another person/);
    await approve(id, "bob");
    await expect(approve(id, "bob")).rejects.toThrow(/nothing with this number/);
    // The running instance reads on, and its epoch continues.
    expect(await b.witness.decide(p, "response", h("z"))).toMatchObject({ decision: "response", contentHash: h("z") });
    // One that was asked for before another cold start does not free what that start held.
    const q = payment();
    await b.witness.register(q, true);
    const early = await ask("confirm");
    await b.witness.close();
    const c = await client(server.url("api"), a.store);
    await active(c);
    await expect(approve(early, "bob")).rejects.toMatchObject({ code: "CW004" });
    expect(await c.witness.register(q, false)).toMatchObject({ held: "cold start" });
    // A release frees one payment and no other.
    const [r1, r2] = [await request(sql, "release", q.key), await ask("release", "unknown").catch((e: Error) => e.message)] as [string, string];
    expect(r2).toMatch(/not held/);
    await approve(r1, "bob");
    expect(await c.witness.decide(q, "response", h("q"))).toMatchObject({ decision: "response" });
  });

  it("a lost message, at any point, neither loses a decision nor makes two, nor ends the epoch", async () => {
    const proxy = await startProxy(server.port);
    const a = await client(server.url("api", proxy.port));
    await active(a);
    const { epoch } = await a.witness.identity();
    let [seen, faults] = [0, 0];
    const outcomes: [string, string][] = [];
    // Every message of a decision in turn is lost, on the way there and on the way back, alone and with those after it.
    for (const [at, width] of Array.from({ length: 30 }, (_, i) => [i % 10, 1 + 2 * Math.floor(i / 10)] as const)) {
      const p = payment();
      seen = 0;
      proxy.fault = () => (seen >= at && seen++ < at + width ? (faults++, "cut") : (seen < at && seen++, "pass"));
      const attempt = async (hash: string) => {
        for (;;) {
          try {
            if (!(await a.witness.register(p, true))) throw new Error("not registered");
            return await a.witness.decide(p, "response", hash);
          } catch (error) {
            if ((error as { code?: string }).code !== "UPSTREAM_UNAVAILABLE") throw error;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
      };
      const [x, y] = await Promise.all([attempt(h("x")), attempt(h("y"))]);
      expect(x).toEqual(y);
      outcomes.push([p.key, x!.contentHash as string]);
    }
    proxy.fault = () => "pass";
    expect(faults).toBeGreaterThan(40);
    const rows = await server.sql<{ key: string; content_hash: string }>("SELECT key, content_hash FROM canon_witness.payments");
    expect(new Map(rows.map((r) => [r.key, r.content_hash]))).toEqual(new Map(outcomes));
    expect((await a.witness.identity()).epoch).toBe(epoch);
    const decisions = await server.sql<{ n: string }>("SELECT count(*) AS n FROM canon_witness.history WHERE kind = 'decide'");
    expect(Number(decisions[0]!.n)).toBe(outcomes.length);
    proxy.close();
  }, 60_000);

  it("a change that arrives after it was given up can no longer be made", async () => {
    const proxy = await startProxy(server.port);
    const a = await client(server.url("api", proxy.port));
    await active(a);
    const p = payment();
    await a.witness.register(p, true);
    const [{ epoch, holder, seq, head }] = (await server.sql("SELECT epoch, holder, seq, head FROM canon_witness.state")) as [Record<string, string>];
    let lost = 0;
    proxy.fault = (from, data) => (from === "client" && data.includes("propose(") && !lost ? (lost++, "cut") : "pass");
    expect(await a.witness.decide(p, "void", null)).toMatchObject({ decision: "void" });
    expect(lost).toBe(1);
    // The lost request now turns up.
    await expect(server.sql("SELECT * FROM canon_witness.propose($1, $2, $3, $4, now() + interval '5 seconds', $5, $7, 1, $6)", [holder, epoch, seq, head, p.key, `0x${"1".repeat(130)}`, `response ${h("late")}`], "api")).rejects.toThrow(/history changed/);
    proxy.close();
  }, 30_000);

  it("stops for good when entries disappear under a running instance", async () => {
    const a = await client(server.url("api"));
    await active(a);
    const p = payment();
    await a.witness.register(p, true);
    await server.dump("early.dump");
    await a.witness.decide(p, "response", h("x"));
    await server.restoreDump("early.dump");
    // The server never stopped, so only the history shows it.
    await expect(a.witness.decide(p, "response", h("second"))).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(a.witness.status).toMatch(/halted/);
    expect(await server.sql("SELECT decision FROM canon_witness.payments")).toEqual([{ decision: null }]);
    // A new instance sees it by our copy.
    await a.witness.close();
    const b = await client(server.url("api"), a.store);
    await until(() => /halted: it has lost decisions/.test(b.witness.status));
  }, 30_000);

  it("notices one lost row, on either side", async () => {
    const a = await client(server.url("api"));
    await active(a);
    const [p, q, r] = [payment(), payment(), payment()];
    for (const x of [p, q, r]) await a.witness.register(x, true);
    for (const x of [q, r]) await a.witness.decide(x, "response", h("x"));
    await server.sql("DELETE FROM canon_witness.payments WHERE key = $1", [p.key]);
    await expect(a.witness.register(p, true)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(a.witness.status).toMatch(/halted/);
    await a.witness.close();
    const b = await client(server.url("api"), a.store);
    await active(b);
    await server.sql("UPDATE canon_witness.payments SET decision = NULL, content_hash = NULL WHERE key = $1", [q.key]);
    await expect(b.witness.decide(q, "response", h("again"))).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    await b.witness.close();
    // Without the history entry the witness cannot tell, but our copy can.
    const c = await client(server.url("api"), a.store);
    await active(c);
    await server.sql("UPDATE canon_witness.payments SET decision = 'refund', content_hash = NULL WHERE key = $1", [r.key]);
    await expect(c.witness.register(r, false)).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(c.witness.status).toMatch(/no longer agrees/);
  }, 30_000);

  it("goes on in the same epoch when our own database fails for a while", async () => {
    const a = await client(server.url("api"));
    await active(a);
    const { epoch } = await a.witness.identity();
    const p = payment();
    await a.witness.register(p, true);
    const copy = vi.spyOn(a.store, "copyWitness").mockRejectedValue(new Error("disk full"));
    await expect(a.witness.decide(p, "response", h("x"))).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    copy.mockRestore();
    await active(a);
    // The first text was only proposed. The second is the one that was decided, and there is no other.
    expect(await a.witness.decide(p, "response", h("y"))).toMatchObject({ contentHash: h("y") });
    expect(await a.witness.decide(p, "response", h("x"))).toMatchObject({ contentHash: h("y") });
    expect((await a.witness.identity()).epoch).toBe(epoch);
    expect((await a.store.witnessedAbout(p.key)).map((e) => e.kind)).toEqual(["register", "propose", "propose", "fact", "decide"]);
  }, 30_000);

  it("a clock that jumps, as in a restored machine, forces a cold start", async () => {
    const a = await client(server.url("api"));
    await active(a);
    const p = payment();
    await a.witness.register(p, true);
    const { epoch } = await a.witness.identity();
    const real = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => real() - 20_000);
    await until(async () => (await a.witness.identity().catch(() => ({ epoch }))).epoch !== epoch);
    expect(await a.witness.decide(p, "response", h("x"))).toMatchObject({ decision: null, held: "cold start" });
  }, 30_000);

  it("refuses to work while its clock and ours differ by more than 30 seconds", async () => {
    const real = Date.now.bind(Date);
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + 31_000);
    const a = await client(server.url("api"));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await expect(a.witness.identity()).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(a.witness.status).toMatch(/clock/);
    spy.mockRestore();
    await active(a);
  }, 30_000);

  it("an import puts back what we know, holds the rest, and accepts nothing that could be from before", async () => {
    const a = await client(server.url("api"));
    await active(a);
    const [decided, lost, undecided] = [payment(), payment(), payment()];
    await a.witness.register(undecided, true);
    await server.dump("before.dump");
    for (const p of [decided, lost]) await a.witness.register(p, true);
    await a.witness.decide(decided, "response", h("x"));
    await a.witness.close();
    await server.restoreDump("before.dump");
    const known = await signedCopy((after) => a.store.witnessEntries(after, 5_000));
    const sql = (text: string, values?: unknown[], login?: string) => server.sql(text, values, login);
    const ask = (records: string) => request(sql, "import", createHash("sha256").update(records).digest("hex"), { payload: records });
    const put = async () => signed(sql, await ask(known.text));
    await expect(ask(known.text)).rejects.toThrow(/freeze it first/);
    await server.sql("SELECT canon_witness.freeze($1)", [WITNESS_VERSION], "alice");
    const at = now();
    expect(await put()).toBe("3 records put back, 2 payments held");
    const min = async () => Number((await server.sql<{ m: string }>("SELECT min_valid_before AS m FROM canon_witness.state"))[0]!.m);
    expect((await min()) - at).toBeGreaterThanOrEqual(960);
    expect((await min()) - at).toBeLessThanOrEqual(963);
    expect(await put()).toMatch(/^0 records/); // Again changes nothing that was decided.
    const contradiction = `decide\t${decided.key}\trefund `;
    await expect(ask(contradiction)).rejects.toThrow(/decided twice/);
    const agree = (action: string) => together(sql, action);
    await agree("resume");
    const b = await client(server.url("api"), a.store);
    await active(b);
    await expect(b.witness.identity()).rejects.toMatchObject({ message: expect.stringMatching(/unavailable until/) });
    expect(await b.witness.register(decided, false)).toMatchObject({ decision: "response", contentHash: h("x") });
    for (const p of [lost, undecided]) for (const d of ["refund", "void"] as const) expect(await b.witness.decide(p, d, null)).toMatchObject({ decision: null, held: "quarantine" });
    // One second either side of the boundary. A longer validity than 900 seconds never works.
    await server.sql("UPDATE canon_witness.state SET min_valid_before = $1", [now() + 800]);
    const edge = await min();
    for (const early of [edge - 1, edge]) await expect(b.witness.register(payment(early), true)).rejects.toMatchObject({ code: "PAYMENT_MISMATCH" });
    expect(await b.witness.register(payment(edge + 1), true)).toMatchObject({ decision: null });
    // Confirming does not free what an import holds.
    await agree("confirm");
    expect(await b.witness.register(lost, false)).toMatchObject({ held: "quarantine" });
  }, 40_000);

  it("the commands do the same for people", async () => {
    const file = `file:${server.base}/api.db`;
    const store = await openStore(file);
    open.push({ close: () => store.close() });
    const a = await client(server.url("api"), store);
    await active(a);
    const p = payment();
    await a.witness.register(p, true);
    await server.dump("cli.dump");
    await a.witness.decide(p, "response", h("x"));
    await a.witness.close();
    const as = (who: string, ...args: string[]) => spawnCli("witness", args, { WITNESS_OPERATOR_URL: server.url(who), DATABASE_URL: file, ...operatorEnv(who, list) });
    expect(JSON.parse((await as("alice", "status")).output)).toMatchObject({ ourCopy: "agrees", seq: "6", undecided: "0", pending: [] });
    const asked = await as("alice", "confirm");
    const id = /approve (\d+)/.exec(asked.output)?.[1] as string;
    expect(await as("alice", "approve", id)).toMatchObject({ code: 1, output: expect.stringMatching(/another person/) });
    expect(await as("bob", "approve", id)).toMatchObject({ code: 0, output: expect.stringMatching(/confirm: 0/) });
    await server.restoreDump("cli.dump");
    expect((await as("alice", "status")).output).toMatch(/has lost decisions/);
    expect(await as("alice", "confirm")).toMatchObject({ code: 1, output: expect.stringMatching(/Use freeze, and then import/) });
    expect(await putBack(server.url, file, list, false)).toMatch(/1 records put back, 0 payments held/);
    expect(JSON.parse((await as("alice", "status")).output)).toMatchObject({ frozen: true, ourCopy: expect.stringMatching(/an import put back all/) });
    const go = /approve (\d+)/.exec((await as("alice", "resume")).output)?.[1] as string;
    expect(await as("bob", "approve", go)).toMatchObject({ code: 0 });
    const b = await client(server.url("api"), store);
    await active(b);
    expect(await b.witness.register(p, false)).toMatchObject({ decision: "response", contentHash: h("x") });
  }, 60_000);
});
