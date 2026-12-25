// A witness of version 1, as schema.sql made it before versions existed, with every kind of record in it.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { entryTypedData, nextHead } from "../../src/witness.js";
import type { Server } from "./cluster.js";
import { historyKey } from "./operators.js";
import { PARTIES, h, standIn, tx } from "./stand-in.js";

export const now = () => Math.floor(Date.now() / 1000);
export const sqlOn = (server: Server, database: string) => async <T = Record<string, any>>(text: string, values: unknown[] = [], login = "postgres"): Promise<T[]> => {
  const client = new pg.Client({ connectionString: server.url(login, server.port, database) });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
};
export type Sql = ReturnType<typeof sqlOn>;

export async function installV1(sql: Sql, standby = false): Promise<void> {
  await sql(readFileSync(new URL("../../witness/schema.sql", import.meta.url), "utf8"));
  await sql("INSERT INTO canon_witness.state (deployment, require_standby) VALUES ($1, $2)", [randomUUID(), standby]);
  const known = (await sql("SELECT rolname FROM pg_roles")).map(({ rolname }) => rolname);
  for (const [login, role] of [["api", "canon_witness_api"], ["alice", "canon_witness_operator"], ["bob", "canon_witness_operator"], ["carol", "canon_witness_operator"]])
    if (!known.includes(login)) await sql(`CREATE ROLE ${login} LOGIN IN ROLE ${role}`);
}

const marks = (n: number) => Array.from({ length: n }, (_, i) => "$" + (i + 1)).join(", ");

/** Speaks to the functions as an API does that knows the whole history. */
export function rawApi(sql: Sql, holder: string = randomUUID()) {
  let epoch = "";
  let signs = false;
  /** Since version 7 the API only proposes, and this has a checker that agrees with everything. */
  let proposes = false;
  const checker = standIn(sql as never);
  /** Signs an entry as the API does since version 6. */
  const proof = async (kind: string, key: string, data: string) => {
    const [at] = await sql("SELECT deployment, seq, head FROM canon_witness.state");
    const next = { seq: Number(at!.seq) + 1, kind, key, data };
    const when = now();
    const typed = entryTypedData({ deployment: at!.deployment, chainId: 4663, seq: next.seq, previous: at!.head, head: nextHead(at!.head, next), at: when, key: historyKey.address.toLowerCase() as `0x${string}` });
    return [when, await historyKey.signTypedData(typed)];
  };
  const change = async (name: string, ...args: unknown[]) => {
    const [at] = await sql("SELECT seq, head FROM canon_witness.state");
    const values = [holder, epoch, at!.seq, at!.head, new Date(Date.now() + 60_000).toISOString(), ...args];
    if (signs) {
      const [key = "", ...rest] = args as string[];
      const data = name === "fence" ? "" : name === "propose" ? rest[0] as string : name === "register" ? `${rest[0]} ${epoch} ${rest[1]}` : name === "register_late" ? [rest[0], epoch, ...rest.slice(1)].join(" ") : `${rest[0]} ${rest[1] ?? ""}`;
      values.push(...(await proof(name === "register_late" ? "late" : name, key, data)));
    }
    return (await sql(`SELECT * FROM canon_witness.${name}(${marks(values.length)})`, values, "api"))[0]!;
  };
  const propose = async (key: string, data: string) => {
    const row = await change("propose", key, data);
    if ((data.startsWith("correct ") ? row.correction_hash : row.decision) || (row.held && row.held !== "closed")) return row;
    await checker.confirm(key);
    return change("propose", key, data);
  };
  return {
    checker, propose: (key: string, data: string) => change("propose", key, data),
    open: async (...more: unknown[]) => {
      const values = [holder, (epoch = randomUUID()), ...more];
      signs = Number(more[0] ?? 1) >= 6;
      proposes = Number(more[0] ?? 1) >= 7;
      if (proposes) await checker.seen();
      if (signs) {
        const [at] = await sql("SELECT seq, head, (SELECT count(*) FROM canon_witness.payments WHERE decision IS NULL AND held IS NULL) AS held FROM canon_witness.state");
        values.push(at!.seq, at!.head, at!.held, ...(await proof("open", epoch, String(at!.held))));
      }
      return (await sql(`SELECT * FROM canon_witness.open(${marks(values.length)})`, values, "api"))[0]!;
    },
    change,
    register: (key: string) => change("register", key, now() + 800, proposes ? `${PARTIES.payer},${PARTIES.asset},${PARTIES.payTo},${key.length}` : `0xpayer,0xusdg,0xvault,${key.length}`, true),
    decide: (key: string, decision: string, hash: string | null = null) => (proposes ? propose(key, `${decision} ${hash === null ? "" : h(hash)}`) : change("decide", key, decision, hash)),
    correct: (key: string) => (proposes ? propose(key, `correct ${tx(key)} ${h(`hash-of-${key}`)}`) : change("correct", key, "0xmoved", `hash-of-${key}`)),
    beat: async () => {
      const [at] = await sql("SELECT seq, head FROM canon_witness.state");
      return sql("SELECT * FROM canon_witness.beat($1, $2, $3, $4)", [holder, epoch, at!.seq, at!.head], "api");
    },
    leave: () => sql("SELECT canon_witness.leave($1, $2)", [holder, epoch], "api"),
  };
}

export async function request(sql: Sql, action: string, target = "", note = ""): Promise<string> {
  const [at] = await sql("SELECT seq, head FROM canon_witness.status()", [], "alice");
  return (await sql("SELECT canon_witness.request($1, $2, $3, $4, $5) AS id", [action, target, at!.seq, at!.head, note], "alice"))[0]!.id;
}
export const approve = (sql: Sql, id: string) => sql("SELECT canon_witness.approve($1)", [id], "bob");
export const confirm = async (sql: Sql) => void (await approve(sql, await request(sql, "confirm")));

/** Every decision, hold, correction, approval and recovery that version 1 can record. */
export async function populate(sql: Sql) {
  const api = rawApi(sql);
  await api.open();
  for (const key of ["response", "corrected", "refund", "refund-approved", "void", "undecided", "released", "late-void"]) await api.register(key);
  await api.decide("response", "response", "hash-1");
  await api.decide("corrected", "response", "hash-2");
  await api.correct("corrected");
  await api.decide("refund", "refund");
  await api.decide("refund-approved", "refund");
  await api.decide("void", "void");
  await approve(sql, await request(sql, "refund", "refund-approved", "0xWallet"));
  await api.open(); // Holds three.
  await api.decide("late-void", "void"); // Allowed for a held one.
  await approve(sql, await request(sql, "release", "released"));
  const early = await request(sql, "confirm");
  await api.open(); // Holds the released one again,
  await approve(sql, early); // so that this frees nothing.
  await confirm(sql);
  await api.register("quarantined");
  await sql("SELECT * FROM canon_witness.quarantine($1)", [JSON.stringify([
    { kind: "register", key: "imported", data: "1800000000 epoch-0 0xpayer,0xusdg,0xvault,7" },
    { kind: "decide", key: "imported", data: "response hash-3" },
    { kind: "register", key: "imported-undecided", data: "1800000000 epoch-0 0xpayer,0xusdg,0xvault,8" },
  ])], "alice");
  // Stands in for the wait. Not zero, so that a lost value shows.
  await sql("UPDATE canon_witness.state SET min_valid_before = $1", [now() - 5]);
  await api.open();
  await api.register("cold");
  await api.open();
  for (const key of ["free", "free-2"]) await api.register(key);
  await request(sql, "refund", "refund", "0xWallet");
  await request(sql, "release", "quarantined");
  await request(sql, "confirm");
  await api.leave();
  return api;
}

/** Every value that an upgrade has to leave as it is, read without any code of CANON's. */
export async function everything(sql: Sql, upTo: string | null = null) {
  const [state] = await sql("SELECT deployment, require_standby, min_valid_before FROM canon_witness.state");
  const history = await sql("SELECT seq, head, kind, key, data, actor, at::text FROM canon_witness.history WHERE seq <= coalesce($1, seq) ORDER BY seq", [upTo]);
  const payments = await sql("SELECT key, epoch, valid_before, terms, held, decision, content_hash, corrected_transaction, correction_hash FROM canon_witness.payments ORDER BY key");
  const approvals = await sql("SELECT id, action, target, detail, requested_by, requested_at::text, approved_by, approved_at::text FROM canon_witness.approvals ORDER BY id");
  return { state, history, payments, approvals };
}
