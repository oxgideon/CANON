// Version 6: the API signs its history. What a changed database, a forged import, a lost key or a stolen one can still do.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { type OperatorList, listText } from "@canon/core";
import pg from "pg";
import { hashTypedData } from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { type Store, type WitnessEntry, openStore } from "../../src/db/store.js";
import { WITNESS_VERSION, examine, migrate } from "../../src/witness-schema.js";
import { type CopyFile, GENESIS, Proofs, Witness, compareCopy, entryTypedData, localSigner, nextHead, openSession, readCopy, readEntries, readerOf, remoteSigner, signedCopy, verifyCopy } from "../../src/witness.js";
import { spawnCli } from "./cli.js";
import { HAS_CLUSTERS, Server } from "./cluster.js";
import { HISTORY_KEY, agree, change, establish, firstList, history, historyKey, keys, message, operatorEnv, pinOf, pinText, request, approve, sign, start } from "./operators.js";
import { PARTIES, h, standInClient } from "./stand-in.js";
import { installV1, now, rawApi, sqlOn } from "./v1.js";
import { until } from "./world.js";

const lines: string[] = [];
const say = (...args: unknown[]) => void lines.push(JSON.stringify(args, (_, value) => (value instanceof Error ? `${value.message} ${value.stack}` : typeof value === "bigint" ? String(value) : value)));
const log = { info: say, warn: say, error: say, fatal: say } as never;
const small = (name: string) => keys[name]!.address.toLowerCase() as `0x${string}`;
const payment = (key: string = randomUUID()) => ({ key, validBefore: now() + 600, ...PARTIES, amountUnits: "5" });

describe.skipIf(!HAS_CLUSTERS)("the signed history", () => {
  let server: Server;
  let name: string;
  let list: OperatorList;
  let n = 0;
  const open: { close(): unknown }[] = [];
  const sql = <T = any>(text: string, values?: unknown[], login?: string) => sqlOn(server, name)<T>(text, values, login);
  const as = async <T>(work: (client: pg.Client) => Promise<T>, login = "postgres") => {
    const client = new pg.Client({ connectionString: server.url(login, server.port, name) });
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  };
  const blank = async () => {
    name = `t${++n}`;
    await server.sql(`CREATE DATABASE ${name} TEMPLATE v6`);
    await sql("UPDATE canon_witness.state SET server = canon_witness._server(), checker_seen = now() + interval '1 day'");
  };
  beforeAll(async () => {
    server = await Server.create();
    await server.sql("CREATE DATABASE v5");
    name = "v5";
    await installV1(sql as never);
    // As version 5 was released: every upgrade but the last.
    for (const file of readdirSync(new URL("../../witness/upgrades", import.meta.url)).sort().filter((file) => file < "0006")) await sql(readFileSync(new URL(`../../witness/upgrades/${file}`, import.meta.url), "utf8"));
    await server.sql("CREATE DATABASE v6 TEMPLATE v5");
    name = "v6";
    await as((client) => migrate(client, "upgrade", {}));
  }, 60_000);
  beforeEach(async () => {
    await blank();
    list = await start(sql);
  });
  afterEach(async () => {
    await Promise.all(open.splice(0).map((o) => o.close()));
    delete process.env.OPERATOR_COPY;
  });
  afterAll(() => server?.destroy(), 60_000);

  const rules = { problem: () => null, trust: () => ({ charges: true, claims: true }) };
  const api = async (store?: Store, signer = localSigner(historyKey), pin = pinOf(list)) => {
    const own = store ?? (await openStore(":memory:"));
    const witness = new Witness(server.url("api", server.port, name), own, log, false, { ...rules, pin, signer, checker: standInClient(sql) });
    open.push(witness);
    witness.start();
    return { witness, store: own };
  };
  const status = ({ witness }: Awaited<ReturnType<typeof api>>, expected: RegExp) => until(() => witness.status, (s) => expected.test(s));
  const free = () => sql("UPDATE canon_witness.state SET lease_until = '-infinity'");
  const query = (text: string, values?: unknown[]) => sql(text, values, "alice");
  const believed = (pin = pinOf(list)) => openSession(query, pin).then(() => null, (error: Error) => error.message);
  const entries = () => sql<WitnessEntry>("SELECT seq::int AS seq, head, kind, key, data, actor FROM canon_witness.entries(0, 100000)");
  const decisions = async () => Number((await sql("SELECT count(*) AS n FROM canon_witness.payments WHERE decision IS NOT NULL"))[0].n);
  const standing = async () => (await sql("SELECT key, decision, held FROM canon_witness.payments ORDER BY key")).map(Object.values);
  const problems = async () => (await as((client) => examine(client))).problems;
  const freeze = () => sql("SELECT canon_witness.freeze($1, 'a reason\twith a tab\nand a line')", [WITNESS_VERSION], "alice");
  /** What the owner of the database can do: change anything, and make the hashes add up again. */
  const rewrite = async (edit: string) => {
    await sql(edit);
    let head = GENESIS;
    for (const row of await sql("SELECT seq::int AS seq, kind, key, data FROM canon_witness.history ORDER BY seq")) await sql("UPDATE canon_witness.history SET head = $2 WHERE seq = $1", [row.seq, (head = nextHead(head, row))]);
    await sql("UPDATE canon_witness.state SET head = $1, seq = (SELECT max(seq) FROM canon_witness.history)", [head]);
  };
  /** Three payments, one of them answered, and an approval by operators in between. */
  const busy = async () => {
    const a = await api();
    await status(a, /^active$/);
    const all = [payment("one"), payment("two"), payment("three")] as const;
    for (const p of all) await a.witness.register(p, true);
    await a.witness.decide(all[0], "response", h("text"));
    await agree(sql, "close", "two");
    await a.witness.ready();
    await until(async () => (await a.witness.decide(all[1], "refund", null))?.decision, (d) => d === "refund");
    return { ...a, all };
  };

  it("has a valid signature for everything that the API added, and nothing else", async () => {
    const { witness, store } = await busy();
    const made = await entries();
    expect(made.filter(({ actor }) => actor.startsWith("api")).map(({ kind }) => kind)).toEqual(["open", "register", "register", "register", "propose", "propose"]);
    expect(made.filter(({ actor }) => actor.startsWith("checker")).map(({ kind }) => kind)).toEqual(["fact", "decide", "fact", "decide"]);
    for (const { kind, actor } of made) expect(/^(api|checker) \d+ 0x[0-9a-f]{130}$/.test(actor), kind).toBe(["open", "register", "propose", "fact", "decide"].includes(kind));
    expect(await believed()).toBeNull();
    expect(await problems()).toEqual([]);
    // Our own copy has the signatures as well, so that it can prove what it says after a loss.
    expect(await store.witnessEntries(0, 100)).toEqual(made);
    await witness.close();
  });

  it.each<[string, () => Promise<unknown>]>([
    ["another decision", () => rewrite("UPDATE canon_witness.history SET data = 'refund ' WHERE kind = 'decide' AND key = 'one'")],
    ["another text", () => rewrite("UPDATE canon_witness.history SET data = 'response other' WHERE kind = 'decide' AND key = 'one'")],
    ["other terms", () => rewrite("UPDATE canon_witness.history SET data = replace(data, '0xa1a1', '0xd4d4') WHERE kind = 'register' AND key = 'three'")],
    ["another payment", () => rewrite("UPDATE canon_witness.history SET key = 'other' WHERE key = 'three'")],
    ["another number of held payments", () => rewrite("UPDATE canon_witness.history SET data = '7' WHERE kind = 'open'")],
    ["an entry that is gone", () => rewrite(`ALTER TABLE canon_witness.signatures DROP CONSTRAINT signatures_seq_fkey; ${["history", "signatures", "approvals"].map((t) => `${t === "approvals" ? "" : `DELETE FROM canon_witness.${t} WHERE seq = 5; `}UPDATE canon_witness.${t} SET seq = -seq WHERE seq > 5; UPDATE canon_witness.${t} SET seq = -seq - 1 WHERE seq < 0`).join("; ")}`)],
    ["two entries in another order", () => rewrite("UPDATE canon_witness.history h SET key = o.key, data = o.data FROM canon_witness.history o WHERE (h.seq = 4 AND o.seq = 5) OR (h.seq = 5 AND o.seq = 4)")],
    ["a decision that the API never proposed", () => rewrite("INSERT INTO canon_witness.history (seq, head, kind, key, data, actor) SELECT max(seq) + 1, '', 'decide', 'three', 'refund ', 'api' FROM canon_witness.history")],
    ["one that says an operator made it", () => rewrite("INSERT INTO canon_witness.history (seq, head, kind, key, data, actor) SELECT max(seq) + 1, '', 'decide', 'three', 'refund ', 'alice' FROM canon_witness.history")],
    ["one with the signature of another entry", () => rewrite("INSERT INTO canon_witness.history (seq, head, kind, key, data, actor) SELECT max(seq) + 1, '', 'decide', 'three', 'refund ', 'api' FROM canon_witness.history; INSERT INTO canon_witness.signatures SELECT max(h.seq), max(s.at), max(s.signature) FROM canon_witness.history h, canon_witness.signatures s WHERE s.seq = 7")],
    ["an entry of the API without its signature", () => sql("DELETE FROM canon_witness.signatures WHERE seq = (SELECT max(seq) FROM canon_witness.signatures)")],
    ["the newest signature with another time", () => sql("UPDATE canon_witness.signatures SET at = at + 1 WHERE seq = (SELECT max(seq) FROM canon_witness.signatures)")],
    ["an entry of the API that is said to be an operator's", () => sql("DELETE FROM canon_witness.signatures WHERE seq = 5; UPDATE canon_witness.history SET actor = 'alice' WHERE seq = 5")],
    ["an epoch that nobody opened", () => rewrite("INSERT INTO canon_witness.history (seq, head, kind, key, data, actor) SELECT max(seq) + 1, '', 'open', 'x', '0', 'api' FROM canon_witness.history")],
  ])("is not believed with %s, by anyone who never saw the genuine one", async (_, edit) => {
    const { witness } = await busy();
    await witness.close();
    await free();
    await edit();
    expect(await believed()).toMatch(/cannot be believed|does not add up/);
    const decided = await decisions();
    const fresh = await api(); // It has no copy of its own to compare with.
    await status(fresh, /^halted: its history (cannot be believed|does not add up)/);
    await expect(fresh.witness.decide(payment("three"), "response", h("x"))).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect(await decisions()).toBe(decided);
  }, 20_000);

  it("shows a cut-off end only to whoever has a copy, and then nothing but an import can be approved", async () => {
    const { witness, store } = await busy();
    const file = `${server.base}/${name}.json`;
    const run = (who: string, args: string[], env = {}) => spawnCli("witness", args, { WITNESS_OPERATOR_URL: server.url(who, server.port, name), DATABASE_URL: ":memory:", ...operatorEnv(who, list), ...env });
    await witness.close();
    expect(await run("alice", ["export", file])).toMatchObject({ code: 0 });
    // The witness goes back to before the last decision. Everything that is left is genuine.
    await sql("DELETE FROM canon_witness.signatures WHERE seq = 13; DELETE FROM canon_witness.history WHERE seq = 13; UPDATE canon_witness.payments SET decision = NULL WHERE key = 'two'; INSERT INTO canon_witness.intents SELECT 'two', CASE kind WHEN 'close' THEN 'operators' ELSE 'api' END, 'refund ', seq FROM canon_witness.history WHERE key = 'two' AND kind IN ('close', 'propose')");
    await sql("UPDATE canon_witness.state SET seq = 12, head = (SELECT head FROM canon_witness.history WHERE seq = 12), lease_until = '-infinity'");
    expect(await believed()).toBeNull();
    expect(await problems()).toEqual([]);
    process.env.OPERATOR_COPY = file;
    const session = await openSession(query, pinOf(list));
    expect(session.lost).toMatch(/lost or changed, from entry 13 on/);
    for (const action of ["confirm", "release", "refund", "close", "resume", "disprove", "list"]) expect(() => session.message(action, "k"), action).toThrow(/has entries that the witness has lost/);
    delete process.env.OPERATOR_COPY;
    expect(await run("alice", ["compare", file])).toMatchObject({ code: 1, output: expect.stringMatching(/"missing": \[\s*"decide two"\s*\][\s\S]*Run `witness freeze` now/) });
    // Nor can one who has it be made to approve what another asks for, who has none.
    const asked = /approve (\d+)/.exec((await run("alice", ["confirm"])).output)![1] as string;
    expect(await run("bob", ["approve", asked], { OPERATOR_COPY: file })).toMatchObject({ code: 1, output: expect.stringMatching(/has entries that the witness has lost/) });
    expect((await sql("SELECT count(*)::int AS n FROM canon_witness.history WHERE kind = 'confirm'"))[0].n).toBe(0);
    // The same end is put back from the copy, by two people who both have it, and then everything can go on.
    await freeze();
    const id = /approve (\d+)/.exec((await run("alice", ["import", "--from", file], { OPERATOR_COPY: file })).output)![1] as string;
    expect(await run("bob", ["approve", id, "--from", file], { OPERATOR_COPY: file })).toMatchObject({ code: 0, output: expect.stringMatching(/1 records put back/) });
    process.env.OPERATOR_COPY = file;
    expect((await openSession(query, pinOf(list))).lost).toBeNull();
    delete process.env.OPERATOR_COPY;
    await agree(sql, "resume");
    const next = await api(store);
    await status(next, /^active$/);
    expect(await standing()).toEqual([["one", "response", null], ["three", null, "quarantine"], ["two", "refund", null]]);
    expect(await problems()).toEqual([]);
  }, 60_000);

  it("a forged import fails even with two operators and both of their keys", async () => {
    const { witness, store } = await busy();
    await witness.close();
    const genuine = await signedCopy(readerOf(await store.witnessEntries(0, 100)));
    const never = [{ kind: "register", key: "never", data: "1800000000 epoch 0xpayer,0xusdg,0xvault,5" }, { kind: "decide", key: "never", data: "refund " }];
    const put = async (text: string) => {
      const digest = createHash("sha256").update(text).digest("hex");
      await approve(sql, await request(sql, "import", digest, { payload: text }), "bob");
    };
    const template = name;
    const forgeries: [string, string][] = [
      ["no signature", never.map(({ kind, key, data }) => `${kind}\t${key}\t${data}`).join("\n")],
      ["no signature, and says so", `copy\t0\t0\n${never.map(({ kind, key, data }) => `${kind}\t${key}\t${data}`).join("\n")}`],
      ["the signature of the genuine copy", genuine.text.replace(/\n/, `\n${never.map(({ kind, key, data }) => `${kind}\t${key}\t${data}`).join("\n")}\n`)],
      ["the same, with the right length", genuine.text.replace(/^copy\t(\d+)/, (_, size) => `copy\t${Number(size) + 2}`).concat("\n", never.map(({ kind, key, data }) => `${kind}\t${key}\t${data}`).join("\n"))],
      ["the key of an operator", (await signedCopy(readerOf(await history(list.deployment, never, keys.alice!)))).text],
      ["the API's key, for another deployment", (await signedCopy(readerOf(await history("other", never)))).text],
    ];
    await free();
    for (const [what, text] of forgeries) {
      name = `${template}x`;
      await server.sql(`DROP DATABASE IF EXISTS ${name}`);
      await server.sql(`CREATE DATABASE ${name} TEMPLATE ${template}`);
      await freeze();
      const session = await openSession(query, pinOf(list));
      expect(await session.also.importProblem(text, session.list), what).toMatch(/never signed|no key that operators approved/);
      await put(text); // Straight into the witness, past the commands.
      expect(await believed(), what).toMatch(/cannot be believed.*(never signed|no key that operators approved)/);
      const [next, fresh] = [await api(store), await api()];
      for (const one of [next, fresh]) await until(() => one.witness.status, (s) => /^(halted|waiting: an operator)/.test(s));
      await agree(sql, "resume");
      for (const one of [next, fresh]) await status(one, /^halted: its history cannot be believed/);
      await Promise.all(open.splice(0).map((o) => o.close()));
    }
    // What was put back has to be in the copy that was signed.
    name = template;
    await freeze();
    await put(genuine.text);
    expect(await believed()).toBeNull();
    await rewrite("INSERT INTO canon_witness.history (seq, head, kind, key, data, actor) SELECT seq + 1, '', kind, key, data, actor FROM canon_witness.history WHERE kind = 'import'; UPDATE canon_witness.history SET kind = 'decide', key = 'three', data = 'refund ', actor = 'bob' WHERE seq = (SELECT max(seq) - 1 FROM canon_witness.history)");
    await sql("UPDATE canon_witness.approvals SET seq = seq + 1 WHERE action = 'import'");
    expect(await believed()).toMatch(/something else was put back|history had changed/);
  }, 90_000);

  it("a witness that is gone for good gets everything back from a signed copy, and nothing from an unsigned one", async () => {
    const { witness, store } = await busy();
    await witness.close();
    const genuine = await signedCopy(readerOf(await store.witnessEntries(0, 100)));
    const { deployment } = list;
    const replace = async (terms = {}) => {
      await blank();
      await sql("UPDATE canon_witness.state SET deployment = $1", [deployment]);
      list = await firstList(deployment, terms);
      if (terms && "historyKey" in terms) delete list.terms.historyKey;
      await freeze();
      await establish(sql, list);
    };
    const put = async (text: string) => {
      await approve(sql, await request(sql, "import", createHash("sha256").update(text).digest("hex"), { payload: text }));
      await agree(sql, "resume");
      await sql("UPDATE canon_witness.state SET min_valid_before = 0");
    };
    // A list without a key could hide that the API used to sign. Our own copy shows that it did.
    await replace({ historyKey: undefined });
    const unsigned = genuine.text.replace(/^copy\t.*/, "copy\t0\t0") + "\nregister\tnever\t1800000000 epoch 0xpayer,0xusdg,0xvault,5\ndecide\tnever\trefund ";
    await put(unsigned);
    await status(await api(store), /^halted: its history cannot be believed.*never signed/);
    await replace();
    await put(genuine.text);
    const next = await api(store);
    await status(next, /^active$/);
    expect(await standing()).toEqual([["one", "response", null], ["three", null, "quarantine"], ["two", "refund", null]]);
  }, 60_000);

  it("a copy proves itself without a database, and every change to it is found", async () => {
    const { witness } = await busy();
    await witness.close();
    await freeze();
    const text = (await signedCopy(readerOf(await entries()))).text;
    await approve(sql, await request(sql, "import", createHash("sha256").update(text).digest("hex"), { payload: text }));
    const path = `${server.base}/${name}.json`;
    // On a device of one's own: written first, and signed there.
    const run = (args: string[], env: Record<string, string> = {}) => spawnCli("witness", args, { NODE_ENV: "test", OPERATOR_LIST: pinText(list), ...env });
    const login = { WITNESS_OPERATOR_URL: server.url("bob", server.port, name), DATABASE_URL: ":memory:" };
    expect((await run(["export", path], login)).output).toMatch(/Sign its `typedData`/);
    expect(await run(["verify", path])).toMatchObject({ code: 1, output: expect.stringMatching(/no operator on the newest list signed/) });
    const { typedData } = readCopy(path);
    expect(await run(["export", path, "--signature", await keys.alice!.signTypedData(typedData as never)])).toMatchObject({ code: 1 });
    expect(await run(["export", path, "--signature", await keys.bob!.signTypedData(typedData as never)])).toMatchObject({ code: 0 });
    const shown = await run(["verify", path]);
    expect(shown.code, shown.output).toBe(0);
    expect(JSON.parse(shown.output)).toMatchObject({ person: "bob", signedByApi: 6, signedByChecker: 4, unsigned: "entries 1 to 2, adopted at baseline" });
    expect((await run(["export", path], login)).output).toMatch(/EEXIST/); // Never over an older copy.

    const good = readCopy(path);
    const digest = (copy: CopyFile["copy"]) => `0x${createHash("sha256").update(JSON.stringify(copy)).digest("hex")}` as const;
    const edits: [string, (copy: CopyFile["copy"]) => void][] = [
      ["an entry", (c) => void (c.entries[4]!.data = "refund ")],
      ["a signature of the API", (c) => void (c.entries[2]!.actor = c.entries[3]!.actor)],
      ["who made an entry", (c) => void (c.entries[2]!.actor = "bob")],
      ["an entry less", (c) => void c.entries.pop()],
      ["the end", (c) => void (c.entries.pop(), (c.seq = c.entries.length), (c.head = c.entries.at(-1)!.head))],
      ["an approval", (c) => void (c.approvals[1]!.signatures.bob = c.approvals[1]!.signatures.alice!)],
      ["an approval less", (c) => void c.approvals.pop()],
      ["a list", (c) => void (c.lists[0]![1] = c.lists[0]![1].replace('"5000"', '"1"'))],
      ["an import", (c) => void (c.imports[0]![1] += "\n")],
      ["an import less", (c) => void c.imports.pop()],
      ["the deployment", (c) => void (c.deployment = "other")],
      ["the chain", (c) => void (c.chainId = 1)],
      ["the time", (c) => void (c.at += 1)],
      ["the person", (c) => void (c.person = "alice")],
    ];
    await verifyCopy(good, pinOf(list));
    for (const [what, edit] of edits) {
      const bad = structuredClone(good);
      edit(bad.copy);
      writeFileSync(`${path}.bad`, JSON.stringify(bad));
      expect(() => readCopy(`${path}.bad`), what).toThrow(/changed since/);
      // Whoever changes it can also make its digest fit, and cannot sign it.
      await expect(verifyCopy({ ...bad, digest: digest(bad.copy) }, pinOf(list)), what).rejects.toThrow(/Refused/);
    }
    // One whose heading says something else than its entries, signed as it is.
    for (const [change, why] of [[{ seq: 3 }, /not complete/], [{ head: "1".repeat(64) }, /not complete/], [{ deployment: "other" }, /another deployment/], [{ chainId: 1 }, /another deployment/]] as const) {
      const made = { ...good.copy, ...change } as CopyFile["copy"];
      const typed = good.typedData as any;
      const signature = await keys.bob!.signTypedData({ ...typed, domain: { ...typed.domain, chainId: made.chainId }, message: { ...typed.message, deployment: made.deployment, seq: String(made.seq), head: `0x${made.head}`, digest: digest(made) } });
      await expect(verifyCopy({ ...good, copy: made, digest: digest(made), signature }, pinOf(list)), JSON.stringify(change)).rejects.toThrow(why);
    }
    // Even an operator who signs a changed copy is found out, unless they cut off its end. Only another copy shows that.
    for (const [what, edit] of edits.filter(([what]) => /entry$|entry less|API|made|approval|import|list/.test(what))) {
      const bad = structuredClone(good);
      edit(bad.copy);
      const made = { ...bad.copy, seq: bad.copy.entries.length, head: bad.copy.entries.at(-1)!.head };
      const typed = { ...(good.typedData as any), message: { ...(good.typedData as any).message, seq: String(made.seq), head: `0x${made.head}`, digest: digest(made) } };
      const result = await verifyCopy({ ...bad, copy: made, digest: digest(made), signature: await keys.bob!.signTypedData(typed) }, pinOf(list)).then(() => "valid", () => "refused");
      expect(result, what).toBe(what === "an entry less" ? "valid" : "refused");
    }
  }, 60_000);

  it("a comparison finds what is missing, changed and extra", async () => {
    const make = (...more: { kind: string; key: string; data: string }[]) => history("d", [{ kind: "register", key: "a", data: "1 e t" }, { kind: "register", key: "b", data: "1 e t" }, ...more]);
    const read = (list: WitnessEntry[]) => readerOf(list);
    const ours = await make({ kind: "decide", key: "a", data: "response x" }, { kind: "decide", key: "b", data: "refund " });
    expect(await compareCopy(ours, read(ours))).toEqual({ agreesUntil: 4, missing: [], changed: [], newer: 0, extra: [] });
    expect(await compareCopy(ours.slice(0, 3), read(ours))).toEqual({ agreesUntil: 3, missing: [], changed: [], newer: 1, extra: [] });
    expect(await compareCopy(ours, read(ours.slice(0, 3)))).toMatchObject({ agreesUntil: 3, missing: ["decide b"], changed: [] });
    const theirs = await make({ kind: "decide", key: "a", data: "refund " }, { kind: "register", key: "c", data: "1 e t" });
    expect(await compareCopy(ours, read(theirs))).toEqual({ agreesUntil: 2, missing: ["decide b"], changed: ["decide a"], newer: 2, extra: ["register c"] });
  });

  it("records nothing while the key cannot be used, or is another one, and goes on afterwards", async () => {
    let answer: "sign" | "fail" | "wrong" | "silent" | "after" = "sign";
    const asked: string[] = [];
    const service = createServer((request, response) => {
      let body = "";
      request.on("data", (data) => (body += data)).on("end", async () => {
        asked.push(String(request.headers.authorization));
        if (answer === "fail") return void response.writeHead(503).end();
        if (answer === "silent") return;
        const { typedData } = JSON.parse(body);
        const signature = await (answer === "wrong" ? keys.mallory! : historyKey).signTypedData(typedData);
        if (answer === "after") return void request.socket.destroy(); // Signed, and the reply never arrives.
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ signature }));
      });
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const a = await api(undefined, remoteSigner(`http://127.0.0.1:${(service.address() as { port: number }).port}/sign`, "token"));
    await status(a, /^active$/);
    const [p, q] = [payment(), payment()];
    await a.witness.register(p, true);
    const before = await entries();
    for (answer of ["fail", "wrong", "after", "silent"] as const) {
      await expect(a.witness.decide(p, "response", h("x")), answer).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
      expect(await entries(), answer).toEqual(before);
    }
    answer = "sign";
    expect(await a.witness.decide(p, "response", h("x"))).toMatchObject({ decision: "response" });
    expect(await a.witness.register(q, true)).toMatchObject({ decision: null });
    expect(new Set(asked)).toEqual(new Set(["Bearer token"]));
    expect(await believed()).toBeNull();
    // Nor does it begin.
    await a.witness.close();
    const count = (await entries()).length;
    answer = "fail";
    const b = await api(a.store, remoteSigner(`http://127.0.0.1:${(service.address() as { port: number }).port}/sign`, "token"));
    await status(b, /cannot be used: the signing service answered 503/);
    expect((await entries()).length).toBe(count);
    answer = "sign";
    await status(b, /^active$/);
    service.closeAllConnections();
    service.close();
  }, 40_000);

  it("operators change the key, and the old one signs nothing from then on, even if the change was only half done", async () => {
    const { witness, store, all } = await busy();
    const old = list;
    const terms = { ...list.terms, historyKey: small("dave") };
    const { seq } = (await entries()).at(-1)!;
    list = await change(sql, () => ({ terms }));
    // The API still has the old key, and finds out by itself.
    await expect(until(async () => (await witness.decide(all[2], "response", h("x")).then(() => "decided", (e) => e.code)) as string, (s) => s === "decided", 5_000)).rejects.toThrow(/waited too long/);
    expect(witness.status).toMatch(/not the one that the operators approved/);
    expect(await decisions()).toBe(2);
    await witness.close();
    await status(await api(store), /not the one that the operators approved/);
    // Whoever stole the old key and has the API's login gets something into the database, and nobody believes it.
    const template = name;
    name = `${template}s`;
    await Promise.all(open.splice(0).map((o) => o.close()));
    await server.sql(`CREATE DATABASE ${name} TEMPLATE ${template}`);
    await free();
    await sql("UPDATE canon_witness.payments SET held = NULL");
    await rawApi(sql as never).open(WITNESS_VERSION);
    expect(await believed()).toMatch(/the signature of the API is not valid/);
    name = template;
    // With the new key it goes on, and what the old one signed stays valid.
    const next = await api(store, localSigner(keys.dave!));
    await status(next, /^active$/);
    await agree(sql, "confirm");
    await until(() => next.witness.decide(all[2], "response", h("x")).then((s) => s?.decision, () => null), (d) => d === "response");
    expect(await believed()).toBeNull();
    expect(await believed(pinOf(old))).toBeNull();
    // A copy that the old key signed can be put back, up to where it was replaced.
    const { also, list: current } = await openSession(query, pinOf(list));
    const before = await signedCopy(readerOf((await entries()).slice(0, seq)));
    expect(await also.importProblem(before.text, current)).toBeNull();
    const longer = [...(await entries()).slice(0, seq).map(({ kind, key, data, actor }) => ({ kind, key, data, actor: actor.split(" ")[0] as string })), ...Array.from({ length: 9 }, (_, i) => ({ kind: "register", key: `x${i}`, data: "1 e t" }))];
    expect(await also.importProblem((await signedCopy(readerOf(await history(list.deployment, longer)))).text, current)).toMatch(/no key that operators approved/);
    // The API cannot go back to signing nothing.
    await expect((async () => {
      const { historyKey: _, ...without } = terms;
      const session = await openSession(query, pinOf(list));
      const { listProblem } = await import("@canon/core");
      return listProblem({ ...list, version: 3, previous: pinOf(list).hash, terms: without }, session.list, "list", now());
    })()).resolves.toMatch(/has to go on signing/);
  }, 60_000);

  it("the witness takes no entry without a signature, and no epoch that says something else than it does", async () => {
    const own = rawApi(sql as never);
    await own.open(WITNESS_VERSION);
    await own.register("k");
    const [at] = await sql("SELECT seq, head, holder, epoch FROM canon_witness.state");
    const call = (values: unknown[]) => sql(`SELECT * FROM canon_witness.propose(${[at.holder, at.epoch, at.seq, at.head, new Date(Date.now() + 9_000).toISOString(), "k", `response ${h("x")}`, ...values].map((_, i) => `$${i + 1}`)})`, [at.holder, at.epoch, at.seq, at.head, new Date(Date.now() + 9_000).toISOString(), "k", `response ${h("x")}`, ...values], "api");
    for (const bad of [[null, `0x${"1".repeat(130)}`], [1, null], [1, ""], [1, "0x11"], [1, `0x${"1".repeat(130)} `]]) await expect(call(bad), String(bad)).rejects.toMatchObject({ code: "CW018" });
    await free();
    const opening = (seq: unknown, head: unknown, held: unknown) => sql("SELECT * FROM canon_witness.open('h', $1, $2, $3, $4, $5, 1, $6)", [randomUUID(), WITNESS_VERSION, seq, head, held, `0x${"1".repeat(130)}`], "api");
    for (const wrong of [[at.seq, at.head, 0], [at.seq, at.head, 2], [at.seq, at.head, null], [Number(at.seq) - 1, at.head, 1], [at.seq, "other", 1]]) await expect(opening(...(wrong as [unknown, unknown, unknown])), String(wrong)).rejects.toMatchObject({ code: "CW018" });
    expect(await sql("SELECT held FROM canon_witness.payments")).toEqual([{ held: null }]);
    await opening(at.seq, at.head, 1);
    expect(await sql("SELECT held FROM canon_witness.payments")).toEqual([{ held: "cold start" }]);
    // The database cannot tell that nobody made that signature. Everyone else can.
    expect(await believed()).toMatch(/the signature of the API is not valid/);
  });

  it("an upgrade leaves what is there unsigned, and the API waits until two operators approve its key", async () => {
    name = `u${++n}`;
    await server.sql(`CREATE DATABASE ${name} TEMPLATE v5`);
    await sql("UPDATE canon_witness.state SET server = canon_witness._server()");
    const [{ deployment }] = await sql("SELECT deployment FROM canon_witness.state");
    list = await firstList(deployment);
    delete list.terms.historyKey;
    const m = await message(sql, "start", "1", { content: pinOf(list).hash });
    await sql("SELECT canon_witness.establish(5, $1, $2, $3)", [JSON.stringify(m), JSON.stringify(Object.fromEntries(await Promise.all(["alice", "bob", "carol"].map(async (who) => [who, await sign(m, who)])))), listText(list)]);
    const old = rawApi(sql as never);
    await old.open(5);
    for (const key of ["answered", "open"]) await old.register(key);
    await old.decide("answered", "response", h("x"));
    await old.leave();
    const records = async () => JSON.stringify([await sql("SELECT seq, head, kind, key, data, actor, at FROM canon_witness.history WHERE seq <= 5 ORDER BY seq"), await sql("SELECT key, decision, content_hash, terms, epoch FROM canon_witness.payments WHERE key IN ('answered', 'open') ORDER BY key")]);
    const before = await records();
    // There and back, as long as nobody used it.
    await as((client) => migrate(client, "upgrade", {}));
    await as((client) => migrate(client, "downgrade", {}));
    expect(await records()).toBe(before);
    await as((client) => migrate(client, "upgrade", {}));
    expect(await records()).toBe(before);
    await agree(sql, "confirm");
    await expect(rawApi(sql as never).open(5)).rejects.toMatchObject({ code: "CW011" });
    await expect(rawApi(sql as never).open(WITNESS_VERSION)).rejects.toMatchObject({ code: "CW018" });
    const a = await api();
    await status(a, /have approved no key/);
    const pin = pinOf(list);
    const { terms } = list;
    list = await change(sql, () => ({ terms: { ...terms, historyKey: historyKey.address.toLowerCase() as `0x${string}` } }));
    await status(a, /^active$/); // The list follows from the one that it knows.
    expect(await sql("SELECT key, decision, held FROM canon_witness.payments ORDER BY key")).toEqual([{ key: "answered", decision: "response", held: null }, { key: "open", decision: null, held: "cold start" }]);
    await a.witness.register(payment(), true);
    expect(await believed(pin)).toBeNull();
    expect(await problems()).toEqual([]);
    const proofs = new Proofs(async () => null);
    const { checkOperators } = await import("../../src/authority.js");
    await checkOperators(query, readEntries(async (text, values) => ({ rows: await query(text, values) })), 5_000, GENESIS, proofs);
    expect(proofs).toMatchObject({ baseline: Number((await sql("SELECT max(seq) AS seq FROM canon_witness.history WHERE kind = 'list'"))[0].seq), signed: { api: 2, checker: 0 } });
    await expect(as((client) => migrate(client, "downgrade", {}))).rejects.toThrow(/only go forward/);
    await expect(sql(readFileSync(new URL("../../witness/downgrades/0006_signed_history.sql", import.meta.url), "utf8"))).rejects.toThrow(/does not know the signatures/);
    expect(await records()).toBe(before);
  }, 60_000);

  it("believes no signature from before a key was approved, no gap before an import, and no other text than was put back", async () => {
    const signer = { ...list, terms: { ...list.terms, historyKey: small("dave") } };
    const operators = (current: OperatorList) => ({ current }) as never;
    const entry = (seq: number, kind: string, key: string, data: string, actor = "api") => ({ seq, head: String(seq).repeat(64).slice(0, 64), kind, key, data, actor });
    const check = { kind: "check", key: "", data: "", actor: "checker" };
    const signed = `api 7 0x${"1".repeat(130)}`;
    expect(await new Proofs(async () => null).before(entry(3, "open", "e", "0", signed), GENESIS, operators(list))).toMatch(/had not approved a key/);
    const genuine = await signedCopy(readerOf(await history(list.deployment, [{ kind: "register", key: "k", data: "1 e t" }, check], keys.dave!)));
    const longer = await signedCopy(readerOf(await history(list.deployment, [{ kind: "register", key: "k", data: "1 e t" }, { kind: "register", key: "l", data: "1 e t" }, check], keys.dave!)));
    const digest = createHash("sha256").update(genuine.text).digest("hex");
    const after = async (text: string, between: WitnessEntry[] = [], first = entry(3, "register", "k", "1 e t")) => {
      const proofs = new Proofs(async () => text);
      proofs.after(entry(2, "list", "1", ""), operators(signer));
      for (const one of [first, ...between, entry(5, "import", digest, "", "alice")]) {
        const problem = await proofs.before(one, GENESIS, operators(signer));
        if (problem) return problem;
      }
      return proofs.end();
    };
    expect(await after(genuine.text)).toBeNull();
    expect(await after(longer.text)).toMatch(/nobody can show what was put back/);
    expect(await after(genuine.text, [entry(4, "release", "k", "", "alice")])).toMatch(/entry 3: the API did not sign it, and no import put it back/);
    // The text is genuine, and what is in the history is not what it says.
    for (const other of [entry(3, "register", "l", "1 e t"), entry(3, "register", "k", "2 e t"), entry(3, "decide", "k", "1 e t")]) expect(await after(genuine.text, [], other)).toMatch(/something else was put back/);
    // Nor does the API do what only operators can.
    for (const kind of ["release", "confirm", "close", "resume"]) expect(await after(genuine.text, [], entry(3, kind, "k", "")), kind).toMatch(/only operators can do that/);
  });

  it("each of the two signs only what is its own to do, and the checker decides only what somebody proposed", async () => {
    const operators = (wanted?: string) => ({ current: list, wanted: () => wanted }) as never;
    const by = (who: string) => `${who} 7 0x${"1".repeat(130)}`;
    const entry = (seq: number, kind: string, data: string, actor: string) => ({ seq, head: String(seq).repeat(64).slice(0, 64), kind, key: "k", data, actor });
    const follow = async (entries: WitnessEntry[], wanted?: string) => {
      const proofs = new Proofs(async () => null);
      proofs.after(entry(1, "list", "", ""), operators());
      for (const one of entries) {
        const problem = await proofs.before(one, GENESIS, operators(wanted));
        if (problem) return problem;
      }
      return null;
    };
    for (const kind of ["open", "fence", "register", "propose"]) expect(await follow([entry(2, kind, "", by("checker"))]), kind).toMatch(/not for the checker to do/);
    for (const kind of ["check", "fact"]) expect(await follow([entry(2, kind, "", by("api"))]), kind).toMatch(/not for the API to do/);
    const [proposed, decided] = [entry(2, "propose", "refund ", by("api")), (data: string, kind = "decide") => entry(3, kind, data, by("checker"))];
    expect(await follow([proposed, decided("refund ")])).toBeNull();
    expect(await follow([decided("refund ")], "refund ")).toBeNull();
    for (const [entries, wanted] of [[[decided("refund ")]], [[proposed, decided("void ")]], [[proposed, decided("x y", "correct")]], [[proposed, decided("refund "), decided("refund ")]], [[decided("refund ")], "void "]] as [WitnessEntry[], string?][])
      expect(await follow(entries, wanted), JSON.stringify(entries.map(({ data }) => data))).toMatch(/nobody had proposed it/);

    // The same in a copy that is put back, after the last entry that the API signed.
    const proofs = new Proofs(async () => null);
    proofs.after(entry(1, "list", "", ""), operators());
    const copy = async (...entries: { kind: string; key: string; data: string; actor?: string }[]) => proofs.importProblem((await signedCopy(readerOf(await history(list.deployment, entries)))).text, list);
    const [register, propose, decide] = [{ kind: "register", key: "k", data: "1 e t" }, { kind: "propose", key: "k", data: "refund " }, { kind: "decide", key: "k", data: "refund ", actor: "checker" }];
    expect(await copy(register, propose, decide)).toBeNull();
    expect(await copy(register, decide)).toMatch(/nobody had proposed/);
    expect(await copy(register, propose, { ...decide, data: "void " })).toMatch(/nobody had proposed/);
    // What nobody signed can stand between two entries that somebody else did.
    const [check, open] = [{ kind: "check", key: "", data: "", actor: "checker" }, { kind: "open", key: "e", data: "1" }];
    expect(await copy(register, check)).toBeNull();
    expect(await copy(register)).toMatch(/records were put back that the checker never signed/);
    expect(await copy(register, { ...register, key: "l", actor: "alice" }, check)).toMatch(/records were put back that the API never signed/);
    expect(await copy(register, propose, check, { ...decide, actor: "alice" }, open)).toMatch(/records were put back that the checker never signed/);
  });

  it("a signature is for one entry, at one place, of one deployment, by one key", async () => {
    const base = { deployment: "d", chainId: 4663, seq: 5, previous: "1".repeat(64), head: "2".repeat(64), at: 7, key: small("alice") };
    const digests = [{}, { deployment: "e" }, { chainId: 1 }, { seq: 6 }, { previous: "3".repeat(64) }, { head: "3".repeat(64) }, { at: 8 }, { key: small("bob") }].map((change) => hashTypedData(entryTypedData({ ...base, ...change })));
    expect(new Set(digests).size).toBe(digests.length);
  });

  it("the key is nowhere but in the settings", async () => {
    const { store } = await busy();
    const found: string[] = [];
    const tables = await sql("SELECT relname FROM pg_class WHERE relnamespace = 'canon_witness'::regnamespace AND relkind = 'r'");
    const everything = [...(await Promise.all(tables.map(async ({ relname }) => JSON.stringify(await sql(`SELECT * FROM canon_witness.${relname}`))))), JSON.stringify(await store.witnessEntries(0, 1_000)), ...lines];
    for (const text of everything) if (text.toLowerCase().includes(HISTORY_KEY.slice(2).toLowerCase())) found.push(text.slice(0, 80));
    expect(found).toEqual([]);
  });
});

const production = {
  KEEPER_URLS: "https://one.example.net,https://two.example.org", CHECKER_URL: "https://checker.example.net", CHECKER_TOKEN: "t".repeat(32), FREE_SIGNER_PRIVATE_KEY: `0x${"4".repeat(64)}`,
  NODE_ENV: "production", ORACLE_PRIVATE_KEY: `0x${"2".repeat(64)}`, PUBLIC_API_URL: "https://api.example.com", X402_ENFORCE: "true", X402_PAY_TO: `0x${"5".repeat(40)}`, X402_FACILITATOR_URL: "https://facilitator.example.com",
  DATABASE_URL: "postgres://api@db.example.com/canon", WITNESS_DATABASE_URL: "postgres://api@witness.example.org/canon", OPERATOR_LIST: `1:0x${"1".repeat(64)}`,
};
it("production has no key for the history of its own, and needs a service that does", () => {
  const own = `0x${"3".repeat(64)}`;
  loadConfig({ ...production, HISTORY_SIGNER_URL: "https://signer.example.net" });
  for (const [change, why] of [
    [{}, /HISTORY_SIGNER_URL or HISTORY_PRIVATE_KEY: set exactly one/], [{ HISTORY_PRIVATE_KEY: own }, /HISTORY_PRIVATE_KEY: refused in production/], [{ HISTORY_PRIVATE_KEY: own, HISTORY_SIGNER_URL: "https://signer.example.net" }, /refused in production/],
    [{ HISTORY_PRIVATE_KEY: own, X402_ENFORCE: "false", WITNESS_DATABASE_URL: undefined }, /refused in production/], [{ HISTORY_SIGNER_URL: "http://signer.example.net" }, /https URL is required/],
  ] as const) {
    const attempt = () => loadConfig({ ...production, ...change } as never);
    expect(attempt).toThrow(why);
    expect(attempt).not.toThrow(own.slice(2));
  }
  expect(() => loadConfig({ NODE_ENV: "test", HISTORY_PRIVATE_KEY: own, ORACLE_PRIVATE_KEY: own })).toThrow(/a key of its own/);
});

it("nothing that CANON says calls a signature of the API a proof that somebody paid", () => {
  const source = new URL("../../src/", import.meta.url);
  for (const file of readdirSync(source, { recursive: true }) as string[])
    if (file.endsWith(".ts"))
      for (const [sentence] of readFileSync(new URL(file, source), "utf8").matchAll(/[^.\n]*signature[^.\n]*\b(prov|proof)[^.\n]*\b(paid|payment)[^.\n]*/gi)) expect(sentence, file).toMatch(/\bno proof\b|\bnot\b|never/i);
});
