// Version 4 of the witness: who can stop, go on, put records back and give up a response, and what no single login can do.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { OperatorList } from "@canon/core";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openStore } from "../../src/db/store.js";
import { WITNESS_VERSION, examine, migrate } from "../../src/witness-schema.js";
import { GENESIS, readerOf, signedCopy } from "../../src/witness.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS, Server } from "./cluster.js";
import { agree as together, approve, history, keys, operatorEnv, request, start } from "./operators.js";
import { PARTIES, h } from "./stand-in.js";
import { installV1, now, rawApi, sqlOn } from "./v1.js";

type Entry = { kind: string; key: string; data: string };
const DECISIONS = "SELECT key, decision, content_hash, closed, corrected_transaction FROM canon_witness.payments ORDER BY key";

describe.skipIf(!HAS_CLUSTERS)("stopping the witness, and putting records back", () => {
  let server: Server;
  let name: string;
  let n = 0;
  let list: OperatorList;
  const sql = <T = Record<string, any>>(text: string, values?: unknown[], login?: string) => sqlOn(server, name)<T>(text, values, login);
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
    await server.sql("CREATE DATABASE v4");
    name = "v4";
    await installV1(sql as never);
    await as((client) => migrate(client, "upgrade", {}));
  }, 60_000);
  /** Each test has a witness of its own, with nothing in it. */
  beforeEach(async () => {
    name = `t${++n}`;
    await server.sql(`CREATE DATABASE ${name} TEMPLATE v4`);
    await sql("UPDATE canon_witness.state SET server = canon_witness._server()");
    list = await start(sql as never);
  });
  afterAll(() => server?.destroy(), 60_000);

  const at = async () => (await sql<{ seq: string; head: string }>("SELECT seq, head FROM canon_witness.status()", [], "alice"))[0]!;
  const freeze = (who = "alice") => sql("SELECT canon_witness.freeze($1, 'test')", [WITNESS_VERSION], who);
  const propose = async (records: string, who = "alice") => {
    const { digest } = { digest: createHash("sha256").update(records).digest("hex") };
    return { id: await request(sql as never, "import", digest, { payload: records, who }), digest };
  };
  const agree = (action: string, target = "") => together(sql as never, action, target);
  const api = async () => {
    const own = rawApi(sql as never);
    await own.open(WITNESS_VERSION);
    return own;
  };
  const snapshot = async () => JSON.stringify([await sql("SELECT * FROM canon_witness.state"), await sql("SELECT * FROM canon_witness.payments ORDER BY key"), await sql("SELECT count(*), max(head) FROM canon_witness.history")]);
  const problems = async () => (await as((client) => examine(client))).problems;
  /** As the API would never have it: nobody signed this. */
  const text = (...entries: Entry[]) => entries.map(({ kind, key, data }) => `${kind}\t${key}\t${data}`).join("\n");
  const registered = (key: string, data = "1800000000 epoch-0 0xpayer,0xusdg,0xvault,5"): Entry => ({ kind: "register", key, data });

  it("one login stops everything, and can neither create nor change a decision", async () => {
    const own = await api();
    for (const key of ["answered", "refund-me", "open"]) await own.register(key);
    await own.decide("answered", "response", "h");
    const before = await sql(DECISIONS);
    // Everything that one operator can call, with everything that they could want.
    await freeze();
    expect(await sql("SELECT held FROM canon_witness.payments WHERE key = 'open'")).toEqual([{ held: "frozen" }]);
    const { id, digest } = await propose(text(registered("forged"), { kind: "decide", key: "forged", data: "refund " }));
    await expect(approve(sql as never, id, "alice", `0x${digest}`)).rejects.toMatchObject({ code: "CW009" });
    for (const [action, target] of [["resume", ""], ["release", "open"], ["refund", "answered"], ["close", "open"]] as const) {
      const asked = await request(sql as never, action, target).catch(() => null);
      if (asked) await expect(approve(sql as never, asked, "alice")).rejects.toMatchObject({ code: "CW009" });
    }
    for (const attempt of ["propose('a','b',1,'c',now(),'open','refund ',1,'x')", "confirm(7,1,'c','open',1,1,'x')", "state_fact(7,1,'c','open','paid_final','x',1,'x')", "record_late(7,1,'c','k',1,'t','0x',1,1,'0x',1,'0x')", "adopt(7,1,'c',1,'x')", "register('a','b',1,'c',now(),'k',1,'t',true,1,'x')", "_import('', 'alice')", "_append('decide','open','refund ','api')"])
      await expect(sql(`SELECT * FROM canon_witness.${attempt}`, [], "alice"), attempt).rejects.toThrow(/permission denied/);
    expect(await sql(DECISIONS)).toEqual(before);
    // Stopping twice says so, and adds nothing.
    const { seq } = await at();
    await freeze("bob");
    expect((await at()).seq).toBe(seq);
    expect(await problems()).toEqual([]);
  });

  it("while it is stopped, no API can begin, go on or decide, and only two operators end that", async () => {
    const own = await api();
    await own.register("open");
    await freeze();
    await expect(own.decide("open", "response", "h")).rejects.toMatchObject({ code: "CW002" });
    await expect(own.beat()).rejects.toMatchObject({ code: "CW002" });
    await expect(own.open(WITNESS_VERSION)).rejects.toMatchObject({ code: "CW014" });
    await expect(request(sql as never, "confirm")).rejects.toMatchObject({ code: "CW014" });
    await agree("resume");
    await own.open(WITNESS_VERSION); // A new epoch, which holds it once more.
    expect(await own.decide("open", "response", "h")).toMatchObject({ decision: null, held: "cold start" });
    await agree("confirm");
    expect(await own.decide("open", "response", "h")).toMatchObject({ decision: "response" });
    await expect(request(sql as never, "resume")).rejects.toThrow(/nothing is stopped/);
    // A confirmation that was asked for before the stop does not end it.
    const early = await request(sql as never, "confirm");
    await freeze();
    await expect(approve(sql as never, early)).rejects.toMatchObject({ code: "CW014" });
    expect(await problems()).toEqual([]);
  });

  it("an approval holds for exactly the history that was looked at", async () => {
    await freeze();
    const [first, second] = [await request(sql as never, "resume"), await propose(text(registered("a")))];
    const { id, digest } = await propose(text(registered("b")));
    await approve(sql as never, id, "bob", `0x${digest}`);
    // Each of these was right when it was asked for.
    await expect(approve(sql as never, first)).rejects.toMatchObject({ code: "CW004" });
    await expect(approve(sql as never, second.id, "bob", `0x${second.digest}`)).rejects.toMatchObject({ code: "CW004" });
    await agree("resume");
    await expect(propose(text(registered("a")))).rejects.toMatchObject({ code: "CW014" });
    // The same for one payment, whose hold was looked into before something else happened to it.
    await agree("release", "b");
    const own = await api();
    const early = await request(sql as never, "release", "b");
    await agree("release", "b");
    await expect(approve(sql as never, early)).rejects.toMatchObject({ code: "CW004" });
    await own.leave();
    expect(await problems()).toEqual([]);
  });

  it("a forged import needs a second person who has the same forgery", async () => {
    const file = `file:${server.base}/${name}.db`;
    const store = await openStore(file);
    const genuine = [registered("paid"), { kind: "propose", key: "paid", data: "response h" }, { kind: "decide", key: "paid", data: "response h", actor: "checker" }];
    await store.copyWitness(await history(list.deployment, genuine));
    const run = (who: string, db: string, ...args: string[]) => spawnCli("witness", args, { WITNESS_OPERATOR_URL: server.url(who, server.port, name), DATABASE_URL: db, ...operatorEnv(who, list) });
    await freeze();
    // Prepared by one operator: a payment that never was, with a decision for a refund.
    const forged = `${server.base}/${name}.txt`;
    const forgery = [...genuine, registered("never"), { kind: "propose", key: "never", data: "refund " }, { kind: "decide", key: "never", data: "refund ", actor: "checker" }];
    // By a key of their own for the API, for the checker, or for both, and by nobody.
    for (const [account, unsigned, checker] of [[keys.mallory, 0], [undefined, 0, keys.mallory], [keys.mallory, 0, keys.mallory], [undefined, 6]] as const) {
      writeFileSync(forged, (await signedCopy(readerOf(await history(list.deployment, forgery, account, unsigned, checker)))).text);
      expect(await run("alice", ":memory:", "import", "--from", forged)).toMatchObject({ code: 1, output: expect.stringMatching(/no key that operators approved for the (API|checker) signed them|the API never signed/) });
    }
    // Without the commands, one operator gets this far. The other sees that their own copy has nothing of it.
    const id = await request(sql as never, "import", createHash("sha256").update(text(...forgery)).digest("hex"), { payload: text(...forgery) });
    const before = await snapshot();
    expect(await run("bob", file, "approve", id)).toMatchObject({ code: 1, output: expect.stringMatching(/your own look gives something else/) });
    await expect(approve(sql as never, id, "bob", `0x${"0".repeat(64)}`)).rejects.toMatchObject({ code: "CW015" }); // Nor with a hash of something else.
    expect(await snapshot()).toBe(before);
    // What both of them have is put back, from the database or from a file that was kept.
    const kept = `${server.base}/${name}-kept.txt`;
    writeFileSync(kept, (await run("alice", file, "records")).output);
    const honest = /approve (\d+)/.exec((await run("alice", file, "import")).output)![1] as string;
    expect(await run("bob", ":memory:", "approve", honest, "--from", kept)).toMatchObject({ code: 0, output: expect.stringMatching(/2 records put back, 0 payments held/) });
    expect(await sql("SELECT key, decision FROM canon_witness.payments")).toEqual([{ key: "paid", decision: "response" }]);
    expect(await problems()).toEqual([]);
    await store.close();
  }, 30_000);

  it("a contradiction anywhere, even in the last of 10,000 records, puts back none of them", async () => {
    const own = await api();
    for (const key of ["answered", "corrected", "refunded", "open"]) await own.register(key);
    await own.decide("answered", "response", "h");
    await own.decide("corrected", "response", "h");
    await own.correct("corrected");
    const tx = `0x${"a".repeat(64)}`;
    await own.checker.late("late", now() - 5000, "0xpayer,0xusdg,0xvault,5", [tx, 1, 77, tx]);
    await freeze();
    const known = await sql<Entry>("SELECT kind, key, data FROM canon_witness.history WHERE kind IN ('register', 'late', 'correct')");
    const data = (kind: string, key: string) => known.find((e) => e.kind === kind && e.key === key)!.data;
    const many = Array.from({ length: 10_000 }, (_, i) => `register\tbulk-${i}\t1800000000 epoch-0 0xpayer,0xusdg,0xvault,5`).join("\n");
    const conflicts: [string, string, RegExp][] = [
      ["another decision", "decide\tanswered\trefund ", /decided twice/],
      ["another text", "decide\tanswered\tresponse other", /decided twice/],
      ["another correction", "correct\tcorrected\t0xelse hash-of-corrected", /corrected twice/],
      ["a correction without a response", "correct\topen\t0xmoved h", /no response to correct/],
      ["other terms", `register\tanswered\t${data("register", "answered").replace(PARTIES.payTo, "0xelse")}`, /other terms/],
      ["another epoch", `register\tanswered\t${data("register", "answered").replace(/ \S+ /, " epoch-x ")}`, /other terms/],
      ["a late one as an ordinary one", "register\tlate\t1800000000 epoch-0 0xpayer,0xusdg,0xvault,5", /other terms/],
      ["other evidence", `late\tlate\t${data("late", "late").replace(" 77 ", " 78 ")}`, /other evidence/],
      ["one transfer for two payments", `late\tlate-2\t${data("late", "late")}`, /paid for another call/],
      ["a late one that is void", "decide\tlate\tvoid ", /contradicts its record/],
      ["a decision about nothing", "decide\tunknown\trefund ", /not on record/],
      ["an unknown kind", "grant\topen\tx", /not a record/],
      ["a decision that does not exist", "decide\topen\tapproved ", /not a record/],
      ["a response without a text", "decide\topen\tresponse ", /not a record/],
      ["a field too many", "decide\topen\trefund \tx", /not a record/],
      ["an empty line", "", /not a record/],
    ];
    const before = await snapshot();
    for (const [what, line, why] of conflicts) {
      await expect(propose(line === "" ? "\n" : line), what).rejects.toThrow(why);
      expect(await snapshot(), what).toBe(before);
    }
    await expect(propose(`${many}\ndecide\tanswered\trefund `)).rejects.toThrow(/decided twice/);
    // Without the check when it is proposed, the approval would still undo all of it.
    const { id } = await propose(many);
    await sql("UPDATE canon_witness.proposals SET records = records || E'\\ndecide\\tanswered\\trefund ' WHERE id = $1", [id]);
    await expect(approve(sql as never, id)).rejects.toThrow(/decided twice/);
    expect(await snapshot()).toBe(before);
  }, 60_000);

  it("two people give up a response, and only then can the API decide for a refund before 30 days are over", async () => {
    const own = await api();
    for (const key of ["closed", "old", "young", "held", "undone"]) await own.register(key);
    for (const key of ["closed", "young"]) await expect(own.decide(key, "refund")).rejects.toMatchObject({ code: "CW013" });
    const asked = await request(sql as never, "close", "closed");
    await expect(approve(sql as never, asked, "alice")).rejects.toMatchObject({ code: "CW009" });
    await approve(sql as never, asked);
    expect(await own.propose("closed", `response ${h("h")}`)).toMatchObject({ decision: null, held: "closed" });
    expect(await own.decide("closed", "refund")).toMatchObject({ decision: "refund", held: null });
    // By the witness's clock, whatever the API or its database says.
    await sql("UPDATE canon_witness.history SET at = now() - interval '29 days 23 hours' WHERE key = 'old'");
    await expect(own.decide("old", "refund")).rejects.toMatchObject({ code: "CW013" });
    await sql("UPDATE canon_witness.history SET at = now() - interval '30 days 1 second' WHERE key = 'old'");
    expect(await own.decide("old", "refund")).toMatchObject({ decision: "refund" });
    // One that was decided on meanwhile, or is held, or is not known, cannot be closed.
    const late = await request(sql as never, "close", "young");
    await own.decide("young", "response", "h");
    await expect(approve(sql as never, late)).rejects.toMatchObject({ code: "CW004" });
    for (const key of ["young", "closed", "unknown"]) await expect(request(sql as never, "close", key)).rejects.toThrow(/closed already|not on record/);
    // The payment is undone after all, so nothing is owed.
    await agree("close", "undone");
    await own.checker.never("undone");
    expect(await own.decide("undone", "void")).toMatchObject({ decision: "void" });
    await own.open(WITNESS_VERSION);
    await expect(request(sql as never, "close", "held")).rejects.toThrow(/is held/);
    for (const [decision, hash] of [["void", null], ["refund", null], ["response", "h"]] as const) expect(await own.decide("held", decision, hash)).toMatchObject({ decision: null, held: "cold start" });
    expect(await problems()).toEqual([]);
  });

  it("a decision and a stop that race end in one of the two", async () => {
    const seen = { decided: 0, held: 0 };
    for (let i = 0; i < 60; i++) {
      const own = await api();
      await own.register(`r${i}`);
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      await own.propose(`r${i}`, `response ${h("h")}`);
      await own.checker.paid(`r${i}`);
      const [decided] = await Promise.all([own.checker.force(`r${i}`).then(() => true, () => false), pause(i % 30).then(() => freeze())]);
      const [row] = await sql("SELECT decision, held FROM canon_witness.payments WHERE key = $1", [`r${i}`]);
      expect(row).toEqual(row!.decision ? { decision: "response", held: null } : { decision: null, held: "frozen" });
      if (decided) expect(row!.decision).toBe("response");
      seen[row!.decision ? "decided" : "held"]++;
      await agree("resume");
    }
    expect(Math.min(seen.decided, seen.held), JSON.stringify(seen)).toBeGreaterThan(0);
    expect(await problems()).toEqual([]);
  }, 60_000);

  it("the check of every record finds a stop, a closing or an import that nobody asked for", async () => {
    const own = await api();
    for (const key of ["a", "b"]) await own.register(key);
    await agree("close", "a");
    await freeze();
    const { id, digest } = await propose(text(registered("c")));
    await approve(sql as never, id, "bob", `0x${digest}`);
    expect(await problems()).toEqual([]);
    for (const [change, back, found] of [
      ["UPDATE canon_witness.state SET frozen = false", "UPDATE canon_witness.state SET frozen = true", /not stopped/],
      ["UPDATE canon_witness.payments SET closed = true WHERE key = 'b'", "UPDATE canon_witness.payments SET closed = false WHERE key = 'b'", /payment b: closed/],
      ["UPDATE canon_witness.payments SET held = NULL WHERE key = 'c'", "UPDATE canon_witness.payments SET held = 'quarantine' WHERE key = 'c'", /payment c: held/],
      ["UPDATE canon_witness.proposals SET records = 'x'", `UPDATE canon_witness.proposals SET records = '${text(registered("c"))}'`, /proposal/],
      ["UPDATE canon_witness.approvals SET target = 'x' WHERE action = 'close'", "UPDATE canon_witness.approvals SET target = 'a' WHERE action = 'close'", /close/],
    ] as const) {
      await sql(change);
      expect((await problems()).join("\n"), change).toMatch(found);
      await sql(back);
    }
    expect(await problems()).toEqual([]);
    // The owner writes records straight into the history.
    await sql("SELECT canon_witness._import($1, 'alice')", [text(registered("d"))]);
    expect((await problems()).join("\n")).toMatch(/without an import/);
  });

  /** Each attack is refused, and works once the one rule against it is taken away. Or the tests above would prove nothing. */
  it.each<[string, [string, string, string][], () => Promise<unknown>]>([
    ["nothing is decided while a payment is held", [["propose", "p.held IS NULL AND", "true AND"], ["confirm", "(p.held IS NOT NULL AND NOT (what = 'void' AND i.origin = 'operators'))", "false"]], async () => {
      const own = await api();
      await own.register("k");
      await own.open(WITNESS_VERSION);
      await own.propose("k", "void ");
      await own.checker.never("k");
      return own.checker.force("k");
    }],
    ["a refund waits 30 days", [["_overdue", "interval '30 days'", "interval '0 days'"]], async () => {
      const own = await api();
      await own.register("k");
      return (await own.decide("k", "refund")).decision === "refund";
    }],
    ["what was given up is not answered", [["propose", "AND NOT (what = 'response' AND p.closed)", ""], ["confirm", "NOT p.closed AND never", "never"]], async () => {
      const own = await api();
      await own.register("k");
      await agree("close", "k");
      await own.propose("k", `response ${h("h")}`);
      await own.checker.paid("k");
      return own.checker.force("k");
    }],
    ["nothing begins while it is stopped", [["open", "IF s.frozen THEN", "IF false THEN"]], async () => {
      await freeze();
      return Boolean(await api());
    }],
    ["the second person has the same records", [["approve", "p_content IS DISTINCT FROM a.message->>'content'", "false"]], async () => {
      await freeze();
      return Boolean(await approve(sql as never, (await propose(text(registered("k")))).id, "bob", "0xother"));
    }],
    ["the history is the one that was looked at", [["_fits", "AND s.seq <> p_seq", "AND false"]], async () => {
      await freeze();
      const early = await request(sql as never, "resume");
      const { id, digest } = await propose(text(registered("k")));
      await approve(sql as never, id, "bob", `0x${digest}`);
      return Boolean(await approve(sql as never, early));
    }],
    ["nothing happened to the payment since", [["_fits", "IN ('release', 'close', 'void', 'disprove') AND EXISTS", "IS NULL AND EXISTS"]], async () => {
      const own = await api();
      await own.register("k");
      await own.open(WITNESS_VERSION);
      const early = await request(sql as never, "release", "k");
      await agree("release", "k");
      return Boolean(await approve(sql as never, early));
    }],
    ["what an import leaves undecided is held", [["approve", "SET held = 'quarantine'", "SET held = held"]], async () => {
      await freeze();
      const { id, digest } = await propose(text(registered("k")));
      await approve(sql as never, id, "bob", `0x${digest}`);
      await agree("resume");
      const [row] = await sql("SELECT held FROM canon_witness.payments");
      return row!.held === null;
    }],
  ])("the rule that %s is what stops the attack", async (_, rules, attack) => {
    const works = () => attack().catch((error) => {
      if (/^CW/.test(error.code)) return false;
      throw error;
    });
    const clean = async () => {
    await sql("TRUNCATE canon_witness.payments, canon_witness.intents, canon_witness.facts, canon_witness.history, canon_witness.approvals, canon_witness.proposals, canon_witness.lists, canon_witness.signatures");
    await sql("UPDATE canon_witness.state SET seq = 0, head = $1, epoch = NULL, holder = NULL, lease_until = '-infinity', frozen = false", [GENESIS]);
    await start(sql as never);
    };
    expect(await works()).toBe(false);
    await clean();
    for (const [i, [fn, from, to]] of rules.entries()) {
      // Where two rules guard against the same, either of them is enough.
      if (i) {
        expect(await works()).toBe(false);
        await clean();
      }
      const [{ source }] = (await sql("SELECT pg_get_functiondef(oid) AS source FROM pg_proc WHERE proname = $1 AND pronamespace = 'canon_witness'::regnamespace ORDER BY pronargs DESC", [fn])) as [{ source: string }];
      expect(source.split(from)).toHaveLength(2);
      await sql(source.replace(from, to));
    }
    expect(await works()).toBe(true);
  });

  it("two things keep one login from approving what it asked for, and either is enough", async () => {
    await freeze();
    const id = await request(sql as never, "resume");
    const [{ source }] = (await sql("SELECT pg_get_functiondef('canon_witness.approve'::regproc) AS source")) as [{ source: string }];
    await sql(source.replace("a.requested_by = session_user OR a.signatures ? p_person", "false"));
    const alone = () => approve(sql as never, id, "alice");
    await expect(alone()).rejects.toMatchObject({ code: "23514" });
    await sql(source);
    const [{ name: check }] = (await sql("SELECT conname AS name FROM pg_constraint WHERE conrelid = 'canon_witness.approvals'::regclass AND contype = 'c'")) as [{ name: string }];
    await sql(`ALTER TABLE canon_witness.approvals DROP CONSTRAINT ${check}`);
    await expect(alone()).rejects.toMatchObject({ code: "CW009" });
    await sql(source.replace("a.requested_by = session_user OR a.signatures ? p_person", "false"));
    await alone();
  });

  it("goes back to version 4 only while there is no list of operators, because version 4 knows no signatures", async () => {
    await expect(as((client) => migrate(client, "downgrade", { check: true }))).rejects.toThrow(/may not understand|does not know/);
    await server.sql("CREATE DATABASE unused TEMPLATE v4");
    name = "unused";
    await expect(as((client) => migrate(client, "downgrade", { check: true }))).resolves.toMatchObject({ from: WITNESS_VERSION, to: 1 });
  });
});
