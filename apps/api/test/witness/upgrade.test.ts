// Upgrading a witness that already has records: nothing is lost, whatever goes wrong, and versions never mix.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Store, openStore } from "../../src/db/store.js";
import { refundNonce } from "../../src/refunds.js";
import { WITNESS_VERSION, examine, fingerprint, migrate } from "../../src/witness-schema.js";
import { Witness, localSigner } from "../../src/witness.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS, Server } from "./cluster.js";
import { startProxy } from "./proxy.js";
import { standIn, standInClient } from "./stand-in.js";
import { putBack } from "./world.js";
import { agree, approve as signed, historyKey, newest, pinOf, start } from "./operators.js";
import { type Sql, confirm as confirmOld, everything, installV1, populate, rawApi, request, sqlOn } from "./v1.js";

const log = { info() {}, warn() {}, error() {}, fatal() {} } as never;
/** What operators do after the upgrade: three of them sign the first list, and two of them look and confirm. */
const confirm = async (sql: Sql) => {
  if (!(await newest(sql))) await start(sql);
  await agree(sql, "confirm");
};
const until = async (condition: () => boolean | Promise<boolean>, ms = 15_000) => {
  for (const end = Date.now() + ms; !(await condition()); await new Promise((resolve) => setTimeout(resolve, 50))) if (Date.now() > end) throw new Error("waited too long");
};

describe.skipIf(!HAS_CLUSTERS)("upgrading the witness", () => {
  let server: Server;
  let original: Awaited<ReturnType<typeof everything>>;
  let v1: string;
  let n = 0;
  const open: { close(): unknown }[] = [];
  beforeAll(async () => {
    server = await Server.create();
    await server.sql("CREATE DATABASE v1");
    const sql = sqlOn(server, "v1");
    await installV1(sql);
    await populate(sql);
    original = await everything(sql);
    v1 = await as("v1", fingerprint);
  }, 60_000);
  afterEach(async () => void (await Promise.all(open.splice(0).map((o) => o.close()))));
  afterAll(() => server?.destroy(), 60_000);

  /** The same records in a database of their own. */
  const copy = async () => {
    const name = `copy_${++n}`;
    await server.sql(`CREATE DATABASE ${name} TEMPLATE v1`);
    return { name, sql: sqlOn(server, name) };
  };
  const as = async <T>(database: string, work: (client: pg.Client) => Promise<T>, { login = "postgres", port = server.port } = {}): Promise<T> => {
    const client = new pg.Client({ connectionString: server.url(login, port, database) });
    client.on("error", () => {});
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end().catch(() => {});
    }
  };
  const upgrade = (database: string, options = {}, more = {}) => as(database, (client) => migrate(client, "upgrade", options), more);
  const downgrade = (database: string, options = {}) => as(database, (client) => migrate(client, "downgrade", options));
  const cli = (database: string, args: string[], more: Record<string, string> = {}) => spawnCli("witness", args, { WITNESS_ADMIN_URL: server.url("postgres", server.port, database), DATABASE_URL: ":memory:", ...more });
  const version = async (sql: Sql) => Number((await sql("SELECT version FROM canon_witness.state"))[0]!.version);
  const isUntouched = async (name: string, sql: Sql) => {
    expect(await everything(sql)).toEqual(original);
    expect(await as(name, fingerprint)).toBe(v1);
  };
  /** All of the new version, and every earlier value as it was. */
  const isUpgraded = async (name: string, sql: Sql) => {
    const { history, ...rest } = await everything(sql, original.history.at(-1)!.seq);
    expect({ history, ...rest }).toEqual(original);
    expect(await version(sql)).toBe(WITNESS_VERSION);
    const { problems, schema } = await as(name, (client) => examine(client));
    expect([problems, schema]).toEqual([[], "as released"]);
  };
  const witness = async (name: string, store?: Store) => {
    const own = store ?? (await openStore(":memory:"));
    const list = await newest(sqlOn(server, name)).catch(() => null);
    const client = new Witness(server.url("api", server.port, name), own, log, false, { pin: list ? pinOf(list) : { version: 1, hash: `0x${"0".repeat(64)}` }, problem: () => null, trust: () => ({ charges: true, claims: true }), signer: localSigner(historyKey), checker: standInClient(sqlOn(server, name) as never) });
    open.push(client);
    client.start();
    return client;
  };

  it("version 1 is what it always was", () => {
    // Every upgrade starts from this file. Changing it would make new witnesses differ from the ones that exist.
    expect(createHash("sha256").update(readFileSync(new URL("../../witness/schema.sql", import.meta.url))).digest("hex")).toBe("55039156c7c6d73a86d5e9be9ccd4e608f67f74ce63ddacd66eda12eaa2e6e98");
    expect(original.payments.map((p) => p.decision)).toEqual(expect.arrayContaining(["response", "refund", "void", null]));
    expect(original.payments.map((p) => p.held)).toEqual(expect.arrayContaining(["cold start", "quarantine", null]));
  });

  it("the whole procedure, as an operator runs it, keeps every record", async () => {
    const { name, sql } = await copy();
    const before = await cli(name, ["digest"]);
    expect(before.code).toBe(0);
    const { digest, version: from, problems } = JSON.parse(before.output);
    expect([from, problems]).toEqual([1, []]);
    expect(await cli(name, ["upgrade", "--check"])).toMatchObject({ code: 0, output: expect.stringMatching(/nothing was changed/i) });
    await isUntouched(name, sql);
    expect(await cli(name, ["upgrade"])).toMatchObject({ code: 1, output: expect.stringMatching(/--digest/) });
    expect(await cli(name, ["upgrade", "--digest", "0".repeat(64)])).toMatchObject({ code: 1, output: expect.stringMatching(/not the records/) });
    await isUntouched(name, sql);
    expect(await cli(name, ["upgrade", "--digest", digest])).toMatchObject({ code: 0, output: expect.stringMatching(/witness confirm/) });
    await isUpgraded(name, sql);
    const [state] = await sql("SELECT deployment FROM canon_witness.state");
    expect(refundNonce(state!.deployment, "refund-approved")).toBe(refundNonce(original.state!.deployment, "refund-approved"));
    expect((await sql("SELECT kind, data, actor FROM canon_witness.history ORDER BY seq DESC LIMIT 1"))[0]).toEqual({ kind: "upgrade", data: `1 ${WITNESS_VERSION} ${digest}`, actor: "postgres" });
    // Again changes nothing.
    const after = await everything(sql);
    expect(await cli(name, ["upgrade", "--digest", digest])).toMatchObject({ code: 1, output: expect.stringMatching(/already/) });
    expect(await everything(sql)).toEqual(after);
  }, 60_000);

  it("a new witness and an upgraded one are the same", async () => {
    await server.sql("CREATE DATABASE fresh");
    expect((await cli("fresh", ["install", "--without-standby"])).code).toBe(0);
    const { name } = await copy();
    await upgrade(name);
    expect(await as("fresh", fingerprint)).toBe(await as(name, fingerprint));
    // It has no earlier version to go back to.
    await expect(downgrade("fresh")).rejects.toThrow(/no upgrade to undo/);
  }, 30_000);

  it("a failure at any statement leaves the old version whole", async () => {
    let failures = 0;
    for (let at = 1; ; at++) {
      const { name, sql } = await copy();
      await sql("CREATE TABLE public.steps (n int); INSERT INTO public.steps VALUES (0)");
      // Counts, and fails at one of them. The count survives in the message.
      await sql(`CREATE FUNCTION public.fail() RETURNS event_trigger LANGUAGE plpgsql AS $$ DECLARE i int; BEGIN UPDATE public.steps SET n = n + 1 RETURNING n INTO i; IF i = ${at} THEN RAISE EXCEPTION 'injected at %', i; END IF; END $$`);
      await sql("CREATE EVENT TRIGGER fail ON ddl_command_end EXECUTE FUNCTION public.fail()");
      const result = await upgrade(name).then(() => "done", (error: Error) => error.message);
      if (result === "done") {
        await isUpgraded(name, sql);
        break;
      }
      expect(result).toBe(`injected at ${at}`);
      await isUntouched(name, sql);
      failures++;
    }
    expect(failures).toBeGreaterThanOrEqual(5);
  }, 120_000);

  it.each([
    ["lifts a hold", "UPDATE canon_witness.payments SET held = NULL"],
    ["rewrites a decision", "UPDATE canon_witness.payments SET decision = 'refund', content_hash = NULL WHERE key = 'response'"],
    ["drops an old approval", "DELETE FROM canon_witness.approvals WHERE approved_by IS NULL"],
    ["changes when something happened", "UPDATE canon_witness.history SET at = now() WHERE seq = 1"],
    ["changes the identity", "UPDATE canon_witness.state SET deployment = 'other'"],
    ["forgets which payments are too old", "UPDATE canon_witness.state SET min_valid_before = 0"],
  ])("an upgrade that %s undoes itself", async (_, damage) => {
    const { name, sql } = await copy();
    await sql(`CREATE FUNCTION public.harm() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN ${damage}; END $$`);
    await sql("CREATE EVENT TRIGGER harm ON ddl_command_end WHEN TAG IN ('GRANT') EXECUTE FUNCTION public.harm()");
    await expect(upgrade(name)).rejects.toThrow(/not the same afterwards/);
    await isUntouched(name, sql);
  });

  it("a connection that is lost at any message leaves one version or the other, and running it again finishes", async () => {
    const proxy = await startProxy(server.port);
    open.push(proxy);
    const seen = { old: 0, new: 0 };
    for (const side of ["client", "server"] as const)
      for (let at = 1; ; at++) {
        const { name, sql } = await copy();
        let messages = 0;
        proxy.fault = (from) => (from === side && ++messages === at ? "cut" : "pass");
        const done = await upgrade(name, {}, { port: proxy.port }).then(() => true, () => false);
        const reached = messages >= at;
        proxy.fault = () => "pass";
        await until(async () => !(await server.sql("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name])).length);
        const [{ has }] = (await sql("SELECT to_regprocedure('canon_witness.about()') IS NOT NULL AS has")) as [{ has: boolean }];
        if (has) await isUpgraded(name, sql);
        else await isUntouched(name, sql);
        seen[has ? "new" : "old"]++;
        if (!has) {
          await upgrade(name);
          await isUpgraded(name, sql);
        }
        if (done || !reached) break;
      }
    // At least once the commit was made and nobody heard.
    expect(seen.old).toBeGreaterThan(5);
    expect(seen.new).toBeGreaterThan(1);
  }, 180_000);

  it("refuses while an API has its lease, for any other login, and twice at once", async () => {
    const { name, sql } = await copy();
    const api = rawApi(sql);
    await api.open();
    await expect(upgrade(name)).rejects.toThrow(/still decides payments/);
    await api.leave();
    for (const login of ["api", "alice"]) {
      await expect(upgrade(name, {}, { login })).rejects.toThrow(/owner|permission denied/);
      for (const attempt of ["SELECT canon_witness._server()", "ALTER TABLE canon_witness.state ADD COLUMN x int", "DROP FUNCTION canon_witness.beat"])
        await expect(sql(attempt, [], login), `${login}: ${attempt}`).rejects.toThrow(/permission denied|must be owner/);
    }
    const both = await Promise.allSettled([upgrade(name), upgrade(name)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await sql("SELECT count(*) AS n FROM canon_witness.history WHERE kind = 'upgrade'"))[0]!.n).toBe("1");
    for (const login of ["api", "alice"]) for (const attempt of ["UPDATE canon_witness.state SET version = 1", "SELECT * FROM canon_witness.state"]) await expect(sql(attempt, [], login)).rejects.toThrow(/permission denied/);
    await expect(sql("SELECT * FROM canon_witness.open('a', 'b', 2)", [], "alice")).rejects.toThrow(/permission denied/);
  }, 30_000);

  const LAST = "(SELECT max(seq) FROM canon_witness.history)";
  it.each([
    ["an edited entry", "UPDATE canon_witness.history SET data = 'refund ' WHERE key = 'response' AND kind = 'decide'", /history/],
    ["an entry that is gone", "DELETE FROM canon_witness.history WHERE key = 'response' AND kind = 'decide'", /history/],
    ["the last entries gone", `DELETE FROM canon_witness.history WHERE seq = ${LAST}`, /history/],
    ["an actor that was changed to look like an operator", "UPDATE canon_witness.history SET actor = 'bob' WHERE kind = 'open'", /opened by/],
    ["a decision that was changed", "UPDATE canon_witness.payments SET decision = 'refund', content_hash = NULL WHERE key = 'response'", /payment response/],
    ["a decision that is gone", "UPDATE canon_witness.payments SET decision = NULL WHERE key = 'refund'", /payment refund/],
    ["a payment that is gone", "DELETE FROM canon_witness.payments WHERE key = 'void'", /payment void/],
    ["a payment without a history", "INSERT INTO canon_witness.payments (key, epoch, valid_before, terms) VALUES ('new', 'e', 1, 't')", /payment new/],
    ["a hold that was lifted", "UPDATE canon_witness.payments SET held = NULL WHERE key = 'quarantined'", /payment quarantined/],
    ["other terms", "UPDATE canon_witness.payments SET terms = 'x' WHERE key = 'free'", /payment free/],
    ["a correction that is gone", "UPDATE canon_witness.payments SET corrected_transaction = NULL, correction_hash = NULL WHERE key = 'corrected'", /payment corrected/],
    ["an approval that is gone", "DELETE FROM canon_witness.approvals WHERE action = 'refund' AND approved_by IS NOT NULL", /approval/],
    ["an approval that nobody recorded", "UPDATE canon_witness.approvals SET approved_by = 'bob', approved_at = now() WHERE action = 'release' AND approved_by IS NULL", /approval/],
    ["a function that was changed", "CREATE OR REPLACE FUNCTION canon_witness.payment(p_key text) RETURNS TABLE (key text, epoch text, valid_before bigint, terms text, held text, decision text, content_hash text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT p.key, p.epoch, 0::bigint, p.terms, p.held, p.decision, p.content_hash FROM canon_witness.payments p WHERE p.key = p_key $$", /schema/],
    ["a right that was given away", "GRANT EXECUTE ON FUNCTION canon_witness.approve TO canon_witness_api", /schema/],
  ])("reports %s, repairs nothing, and does not upgrade", async (_, damage, problem) => {
    const { name, sql } = await copy();
    await sql(damage);
    const damaged = await everything(sql);
    const { problems, schema } = await as(name, (client) => examine(client));
    expect([...problems, schema === "as released" ? "" : `schema: ${schema}`].join("\n")).toMatch(problem);
    await expect(upgrade(name)).rejects.toThrow(problem);
    await expect(upgrade(name, { check: true })).rejects.toThrow(problem);
    expect(await everything(sql)).toEqual(damaged);
    expect((await sql("SELECT to_regprocedure('canon_witness.about()') AS f"))[0]!.f).toBeNull();
  }, 30_000);

  it("does not upgrade a witness that lacks what our copy has", async () => {
    const { name, sql } = await copy();
    const store = await openStore(":memory:");
    open.push(store);
    await store.copyWitness([...original.history.map((h) => ({ ...h, seq: Number(h.seq) })), { seq: original.history.length + 1, head: "f".repeat(64), kind: "decide", key: "free", data: "refund ", actor: "api" }] as never);
    await expect(upgrade(name, { store })).rejects.toThrow(/lost decisions/);
    await isUntouched(name, sql);
  }, 30_000);

  it("an API of version 1 can change nothing afterwards, even one that was running", async () => {
    const { name, sql } = await copy();
    const old = rawApi(sql);
    await old.open();
    await old.register("in flight");
    await sql("UPDATE canon_witness.state SET lease_until = '-infinity'"); // It hangs, for longer than its lease.
    await upgrade(name);
    const before = await everything(sql);
    const attempts = [() => old.beat(), () => old.register("late"), () => old.decide("in flight", "refund"), () => old.open()];
    for (const attempt of attempts) await expect(attempt()).rejects.toThrow(/restarted|does not exist/);
    expect(await everything(sql)).toEqual(before);
    // The lease and the epoch are over for good, so it stays out after operators confirmed as well.
    await confirm(sql);
    const confirmed = await everything(sql);
    for (const attempt of attempts) await expect(attempt()).rejects.toThrow(/another instance|does not exist/);
    expect(await everything(sql)).toEqual(confirmed);
  }, 30_000);

  it("this API takes no payments with an older or a newer witness, and changes nothing there", async () => {
    for (const [prepare, expected] of [
      [async () => {}, /waiting: .*version 1/],
      [async (name: string, sql: Sql) => {
        await upgrade(name);
        await confirm(sql);
        await sql("UPDATE canon_witness.state SET version = 99");
      }, /waiting: .*version 99/],
    ] as const) {
      const { name, sql } = await copy();
      await prepare(name, sql);
      const before = await everything(sql);
      const api = await witness(name);
      await until(() => expected.test(api.status));
      await expect(api.identity()).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(await everything(sql)).toEqual(before);
    }
    // The witness refuses as well, without relying on the API to look.
    const { name, sql } = await copy();
    await upgrade(name);
    await confirm(sql);
    for (const other of [1, WITNESS_VERSION - 1, WITNESS_VERSION + 1, null]) await expect(rawApi(sql).open(other)).rejects.toMatchObject({ code: "CW011" });
    await rawApi(sql).open(WITNESS_VERSION);
  }, 60_000);

  it("the new API waits for two logins, and then finds every decision", async () => {
    const { name, sql } = await copy();
    const stale = (await sql("SELECT id FROM canon_witness.approvals WHERE action = 'confirm' AND approved_by IS NULL"))[0]!.id;
    await upgrade(name);
    await expect(rawApi(sql).open(WITNESS_VERSION)).rejects.toMatchObject({ code: "CW016" }); // Nobody can approve anything yet.
    await start(sql);
    const api = await witness(name);
    await until(() => /restarted/.test(api.status));
    // Asked for before the upgrade, so nobody signed it.
    await expect(signed(sql, stale)).rejects.toThrow(/nothing with this number/);
    await confirm(sql);
    await until(() => api.status === "active");
    const about = async (key: string) => {
      const [on = { valid_before: "1", terms: ",,," }] = await sql("SELECT valid_before, terms FROM canon_witness.payments WHERE key = $1", [key]);
      const [payer, asset, payTo, amountUnits] = on.terms.split(",") as [string, string, string, string];
      return api.register({ key, validBefore: Number(on.valid_before), payer, asset, payTo, amountUnits }, false);
    };
    expect(await about("response")).toEqual({ decision: "response", contentHash: "hash-1", held: null });
    expect(await about("refund")).toMatchObject({ decision: "refund" });
    expect(await about("quarantined")).toMatchObject({ decision: null, held: "quarantine" });
    expect(await about("free")).toMatchObject({ decision: null, held: "cold start" });
    expect(await about("unknown")).toBeNull();
    await expect(api.register({ key: "response", validBefore: 1, payer: "", asset: "", payTo: "", amountUnits: "" }, false)).rejects.toMatchObject({ code: "PAYMENT_HELD" });
  }, 30_000);

  it("can be undone until the API writes something, and never after", async () => {
    const { name, sql } = await copy();
    await upgrade(name);
    await expect(downgrade(name, { check: true })).resolves.toMatchObject({ to: 1 });
    expect(await version(sql)).toBe(WITNESS_VERSION);
    await downgrade(name);
    expect(await everything(sql, original.history.at(-1)!.seq)).toEqual(original);
    expect(await as(name, fingerprint)).toBe(v1);
    await expect(downgrade(name)).rejects.toThrow(/no upgrade to undo/);
    // Version 1 goes on where it was, once two logins agree.
    const old = rawApi(sql);
    await expect(old.open()).rejects.toThrow(/restarted/);
    await confirmOld(sql);
    await old.open();
    await old.register("after the downgrade");
    await old.decide("after the downgrade", "response", "hash-9");
    await old.leave();
    // And the upgrade works again.
    await upgrade(name);
    await confirm(sql);
    expect((await as(name, (client) => examine(client))).problems).toEqual([]);
    await rawApi(sql).open(WITNESS_VERSION);
    await sql("UPDATE canon_witness.state SET lease_until = '-infinity'");
    const before = await everything(sql);
    await expect(downgrade(name)).rejects.toThrow(/only go forward/);
    expect(await everything(sql)).toEqual(before);
  }, 30_000);

  it("installs over nothing that existed, and keeps the identity of a witness that is truly gone", async () => {
    const { name, sql } = await copy();
    await upgrade(name);
    await confirm(sql);
    const file = `file:${server.base}/install.db`;
    const store = await openStore(file);
    open.push(store);
    const first = await witness(name, store);
    await until(() => first.status === "active");
    // Without anything that the checker signed, a copy could not show that nobody decided alone. So it signs when it begins.
    await standIn(sql as never).adopt();
    for (let kinds: string[] = []; !kinds.includes("check"); kinds = (await store.witnessEntries(0, 5_000)).map(({ kind }) => kind)) await first.ready().catch(() => {});
    await first.close();
    const primary = { DATABASE_URL: file };
    // A new one, although this database was used with another.
    for (const db of ["replaced", "elsewhere"]) await server.sql(`CREATE DATABASE ${db}`);
    expect(await cli("replaced", ["install", "--without-standby"], { DATABASE_URL: "" })).toMatchObject({ code: 1, output: expect.stringMatching(/Set DATABASE_URL/) });
    expect(await cli("replaced", ["install", "--without-standby"], primary)).toMatchObject({ code: 1, output: expect.stringMatching(/used with a witness/) });
    expect(await cli("replaced", ["install", "--without-standby", "--replace-lost", "another-id"], primary)).toMatchObject({ code: 1, output: expect.stringMatching(/belongs to/) });
    expect((await sqlOn(server, "replaced")("SELECT to_regnamespace('canon_witness') AS n"))[0]!.n).toBeNull();
    // Someone installs one without telling. The API notices, and starts no epoch there.
    expect((await cli("elsewhere", ["install", "--without-standby"])).code).toBe(0);
    const stranger = await witness("elsewhere", store);
    await until(() => /halted/.test(stranger.status));
    expect(stranger.status).toMatch(/another witness/);
    expect((await everything(sqlOn(server, "elsewhere"))).history).toEqual([]);
    // The real way: the same identity, and nothing is accepted before an import.
    expect(await cli("replaced", ["install", "--without-standby", "--replace-lost"], primary)).toMatchObject({ code: 0, output: expect.stringMatching(/witness import/) });
    const replaced = sqlOn(server, "replaced");
    expect((await everything(replaced)).state!.deployment).toBe(original.state!.deployment);
    await expect(rawApi(replaced).open(WITNESS_VERSION)).rejects.toMatchObject({ code: "CW014" });
    await putBack((login) => server.url(login, server.port, "replaced"), file, await start(replaced));
    expect((await as("replaced", (client) => examine(client))).problems).toEqual([]);
    const next = await witness("replaced", store);
    await until(() => next.status === "active");
    const kept = (rows: any[]) => rows.map(({ key, decision, content_hash }) => ({ key, decision, content_hash }));
    expect(kept((await everything(replaced)).payments)).toEqual(kept(original.payments));
  }, 60_000);

  it("reaches the standby, and refuses without one", async () => {
    const main = await Server.create(["synchronous_standby_names=*"]);
    open.push({ close: () => main.destroy() });
    const standby = await main.clone("standby", { standby: true });
    await standby.start();
    const sql = sqlOn(main, "postgres");
    await installV1(sql, true);
    await populate(sql);
    const before = await everything(sql);
    const url = { WITNESS_ADMIN_URL: main.url(), DATABASE_URL: ":memory:" };
    const { digest } = JSON.parse((await spawnCli("witness", ["digest"], url)).output);
    await standby.stop();
    await until(async () => !(await sql("SELECT 1 FROM pg_stat_replication")).length);
    expect(await spawnCli("witness", ["upgrade", "--digest", digest], url)).toMatchObject({ code: 1, output: expect.stringMatching(/standby/) });
    // On the real server, nobody can call it a rehearsal.
    expect(await spawnCli("witness", ["upgrade", "--rehearsal", "--digest", digest], url)).toMatchObject({ code: 1, output: expect.stringMatching(/not a copy/) });
    expect(await everything(sql)).toEqual(before);
    await standby.start();
    await until(async () => !!(await sql("SELECT 1 FROM pg_stat_replication WHERE sync_state = 'sync'")).length);
    expect(await spawnCli("witness", ["upgrade", "--digest", digest], url)).toMatchObject({ code: 0 });
    await main.kill();
    await standby.promote();
    const promoted = sqlOn(standby, "postgres");
    expect(await everything(promoted, before.history.at(-1)!.seq)).toEqual(before);
    expect(await version(promoted)).toBe(WITNESS_VERSION);
    await standby.stop("immediate");
  }, 90_000);

  it.each([["before", "client"], ["after", "server"]] as const)("a server that dies just %s it commits has one whole version", async (_, side) => {
    const main = await Server.create(["fsync=on"]);
    open.push({ close: () => main.destroy() });
    const sql = sqlOn(main, "postgres");
    await installV1(sql);
    await populate(sql);
    const before = await everything(sql);
    const proxy = await startProxy(main.port);
    open.push(proxy);
    let killed: Promise<void> | null = null;
    let committing = false;
    proxy.fault = (from, data) => {
      if (from === "client" && data.includes("COMMIT")) committing = true;
      if (!committing || from !== side) return "pass";
      killed ??= main.kill();
      return "cut";
    };
    const client = new pg.Client({ connectionString: main.url("postgres", proxy.port) });
    client.on("error", () => {});
    await client.connect();
    await expect(migrate(client, "upgrade", {})).rejects.toThrow();
    await killed;
    await main.start();
    expect(await everything(sql, before.history.at(-1)!.seq)).toEqual(before);
    const [{ has }] = (await sql("SELECT to_regprocedure('canon_witness.about()') IS NOT NULL AS has")) as [{ has: boolean }];
    expect(has).toBe(side === "server");
    const check = new pg.Client({ connectionString: main.url() });
    await check.connect();
    expect(await examine(check)).toMatchObject({ version: has ? WITNESS_VERSION : 1, schema: "as released", problems: [] });
    await check.end();
  }, 60_000);

  it("a copy of the real witness can be used to rehearse both ways", async () => {
    // A copy starts another server process, which is how the command knows it from the original.
    const { name, sql } = await copy();
    await sql("UPDATE canon_witness.state SET require_standby = true, server = 'another server'");
    const { digest } = JSON.parse((await cli(name, ["digest"])).output);
    expect(await cli(name, ["upgrade", "--digest", digest])).toMatchObject({ code: 1, output: expect.stringMatching(/standby/) });
    expect(await cli(name, ["upgrade", "--rehearsal", "--digest", digest])).toMatchObject({ code: 0 });
    const down = await cli(name, ["downgrade", "--rehearsal"]);
    expect(down).toMatchObject({ code: 0, output: expect.stringMatching(/version 1[^]*release that needs version 1/) });
    expect(JSON.parse((await cli(name, ["digest", "--until", String(original.history.length)])).output)).toMatchObject({ version: 1, digest, problems: [] });
    expect(await request(sql, "refund", "refund", "0xWallet").catch((e: Error) => e.message)).toMatch(/standby/); // Still insists on one.
  }, 60_000);
});
