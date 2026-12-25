import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ClientBase } from "pg";
import { type OperatorList, contentHash, listText, parseList } from "@canon/core";
import type { Store } from "./db/store.js";
import { GENESIS, WITNESS_VERSION, compareHistories, nextHead, readEntries } from "./witness.js";

export { WITNESS_VERSION };

/**
 * The versions of the witness's database. Version 1 is witness/schema.sql, and never changes. Each later one is a file
 * in witness/upgrades, with its undoing in witness/downgrades, so that a new witness and an upgraded one are the same.
 * `schema` is the fingerprint of all that is in it except the records.
 */
const VERSIONS: Record<number, { file: string; schema: string }> = {
  1: { file: "schema.sql", schema: "964a9e795f3482c96d3ded112df0ad152289324f9447c29fe613569d13006f27" },
  2: { file: "0002_version.sql", schema: "e20af19042e1db81a5be1b51cda2aef45639363b7b1b486858e86250e8c06ee3" },
  3: { file: "0003_late_registration.sql", schema: "141ae4de5d8310b70da81773a821dbfe338fbf4fc4760c6979d56285737d39b0" },
  4: { file: "0004_freeze.sql", schema: "26e6d53ae215b8ed5be9555842d24a03d195387c315400c82da227149af87d1c" },
  5: { file: "0005_operator_signatures.sql", schema: "78fbb34748819f644054f22b531c4ad97d02bb4a05e5c0535b50925b1994b037" },
  6: { file: "0006_signed_history.sql", schema: "1c2bfc6db395ee5ca15bae8c709027f4a7947cb78a1c7bc74ccff499efac21b0" },
  7: { file: "0007_checker.sql", schema: "a8604a13bdbde5da55726265b74513d28b0aec7f84fa5864fe9478c8132d9fb4" },
};
const read = (path: string) => readFileSync(new URL(`../witness/${path}`, import.meta.url), "utf8");
const upgradeTo = (version: number) => read(`upgrades/${VERSIONS[version]!.file}`);
const downgradeFrom = (version: number) => read(`downgrades/${VERSIONS[version]!.file}`);

type Row = Record<string, string | null>;
const one = async (client: ClientBase, sql: string, values: unknown[] = []): Promise<Row> => (await client.query(sql, values)).rows[0] as Row;

/** Everything that rules what the records mean and who can change them. */
export async function fingerprint(client: ClientBase): Promise<string> {
  const { rows } = await client.query(`
    SELECT line FROM (
      SELECT concat_ws(' ', 'function', p.proname, pg_get_function_identity_arguments(p.oid), pg_get_function_result(p.oid), l.lanname, p.prosecdef, p.provolatile, p.proconfig::text, md5(p.prosrc),
        has_function_privilege('canon_witness_api', p.oid, 'EXECUTE'), has_function_privilege('canon_witness_operator', p.oid, 'EXECUTE'),
        EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0), p.proowner = n.nspowner) AS line
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang WHERE n.nspname = 'canon_witness'
      -- What the checker may do. Before version 7 that is nothing, whether or not this server has such a role.
      UNION ALL SELECT concat_ws(' ', 'checker', p.proname, pg_get_function_identity_arguments(p.oid)) FROM pg_proc p, pg_roles r WHERE p.pronamespace = 'canon_witness'::regnamespace AND r.rolname = 'canon_witness_checker' AND has_function_privilege(r.oid, p.oid, 'EXECUTE')
      UNION ALL SELECT concat_ws(' ', 'checker', c.relname) FROM pg_class c, pg_roles r WHERE c.relnamespace = 'canon_witness'::regnamespace AND c.relkind IN ('r', 'v', 'm', 'p', 'f') AND r.rolname = 'canon_witness_checker' AND has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
      UNION ALL SELECT concat_ws(' ', 'table', c.relname, c.relkind, r.name, has_table_privilege(r.name, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'))
        FROM pg_class c, (VALUES ('canon_witness_api'), ('canon_witness_operator')) r (name) WHERE c.relnamespace = 'canon_witness'::regnamespace AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
      UNION ALL SELECT concat_ws(' ', 'column', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity)
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = 'canon_witness'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
      UNION ALL SELECT concat_ws(' ', 'constraint', conrelid::regclass, conname, contype) FROM pg_constraint WHERE connamespace = 'canon_witness'::regnamespace AND contype IN ('p', 'u', 'c', 'f')
      UNION ALL SELECT concat_ws(' ', 'index', c.relname, i.indisunique, i.indisvalid, i.indpred IS NOT NULL) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relnamespace = 'canon_witness'::regnamespace
      UNION ALL SELECT concat_ws(' ', 'trigger', tgrelid::regclass, tgname) FROM pg_trigger JOIN pg_class c ON c.oid = tgrelid WHERE c.relnamespace = 'canon_witness'::regnamespace AND NOT tgisinternal
    ) lines ORDER BY line COLLATE "C"`);
  return createHash("sha256").update(rows.map(({ line }) => line).join("\n")).digest("hex");
}

/** Reads any number of rows, a page at a time. Needs a transaction. Name the table in ORDER BY: a bare name is the text that was selected. */
async function* rowsOf(client: ClientBase, sql: string, values: unknown[] = []): AsyncGenerator<Row> {
  await client.query(`DECLARE canon_rows NO SCROLL CURSOR FOR ${sql}`, values);
  for (;;) {
    const { rows } = await client.query("FETCH 5000 FROM canon_rows");
    yield* rows as Row[];
    if (rows.length < 5000) break;
  }
  await client.query("CLOSE canon_rows");
}

/** Which columns the records of a version have. An upgrade may add some, and has to leave the others as they are. */
const PAYMENT_COLUMNS = ["key", "epoch", "valid_before", "terms", "held", "decision", "content_hash", "corrected_transaction", "correction_hash"];
/** Since version 3. The digest covers them through the history, so that it stays the same across versions. */
const LATE_COLUMNS = ["late_transaction", "late_log_index", "late_block", "late_block_hash"];
/** Since version 4. */
const CLOSED_COLUMNS = ["closed"];
/** Since version 5. */
const DISPROVED_COLUMNS = ["disproved"];
const columnsOf = (version: number) => [...PAYMENT_COLUMNS, ...(version >= 3 ? LATE_COLUMNS : []), ...(version >= 4 ? CLOSED_COLUMNS : []), ...(version >= 5 ? DISPROVED_COLUMNS : [])];

export interface Examination {
  version: number;
  /** Of every record up to an entry, by its value. The same records have the same digest in any copy and any version. */
  digest: string;
  /** Where the records contradict each other. Nothing here is ever repaired by a command: people have to find out why. */
  problems: string[];
  schema: string;
  seq: number;
  head: string;
  records: { history: number; payments: number; undecided: number; held: number; approvals: number };
}

/**
 * Follows the whole history, and compares what it says with every record. The hashes have no key, so this finds loss,
 * damage and careless edits. Someone who owns the database could write a history that adds up.
 */
async function inspect(client: ClientBase, { until = Number.MAX_SAFE_INTEGER } = {}): Promise<Examination> {
  await client.query("SET LOCAL TimeZone = 'UTC'; SET LOCAL DateStyle = 'ISO'");
  const { has } = (await one(client, "SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'canon_witness.state'::regclass AND attname = 'version' AND NOT attisdropped) AS has")) as unknown as { has: boolean };
  const version = has ? Number((await one(client, "SELECT version FROM canon_witness.state")).version) : 1;
  const schema = (await fingerprint(client)) === VERSIONS[version]?.schema ? "as released" : `not that of version ${version} as it was released`;
  const problems: string[] = [];
  const problem = (text: string) => void (problems.length < 100 && problems.push(text));
  const hash = createHash("sha256");
  const add = (...values: unknown[]) => hash.update(`${JSON.stringify(values)}\n`);

  const state = await one(client, "SELECT deployment, require_standby::text, min_valid_before::text, seq::text, head, epoch FROM canon_witness.state");
  add("state", state.deployment, state.require_standby, state.min_valid_before);

  const approvals: Row[] = [];
  for await (const a of rowsOf(client, "SELECT id::text, action, target, detail, requested_by, requested_at::text, approved_by, approved_at::text FROM canon_witness.approvals a ORDER BY a.id")) {
    add("approval", ...Object.values(a));
    approvals.push(a);
  }
  // What came with signatures. The digest covers it, and does not change for records from before.
  const signed = new Map<string, Row>();
  const lists = new Map<string, OperatorList>();
  if (version >= 5) {
    for await (const a of rowsOf(client, "SELECT id::text, request_id, message::text, signatures::text, seq::text, void::text FROM canon_witness.approvals a WHERE request_id IS NOT NULL ORDER BY a.id")) {
      add("signed", ...Object.values(a));
      signed.set(a.id!, a);
    }
    for await (const l of rowsOf(client, "SELECT version::text, hash, document FROM canon_witness.lists l ORDER BY l.version")) {
      add("list", ...Object.values(l));
      try {
        const list = parseList(l.document!);
        if (contentHash(l.document!) !== l.hash || String(list.version) !== l.version) throw new Error("it has another hash or version");
        lists.set(l.version!, list);
      } catch (error) {
        problem(`list ${l.version} of the operators: ${(error as Error).message}`);
      }
    }
  }
  /** Approvals that a revocation took the effect from. */
  const voided = new Set<string>();
  let current = 0;
  const unused = new Map<string, Row[]>();
  for (const a of approvals) if (a.approved_by) unused.set(`${a.action} ${a.target}`, [...(unused.get(`${a.action} ${a.target}`) ?? []), a]);

  const expected = new Map<string, Row>();
  const undecided = new Map<string, Row>();
  const free = (...reasons: string[]) => {
    let n = 0;
    for (const p of undecided.values()) if (p.held && reasons.includes(p.held)) (p.held = null), n++;
    return n;
  };
  /** What waits for the checker, by the side that proposed it, and what the checker found. Both as the history has them. */
  const intents = new Map<string, Map<string, { data: string; seq: number }>>();
  const facts = new Map<string, Map<string, { data: string; seq: number }>>();
  const intend = (key: string, origin: string, data: string, seq: number) => intents.set(key, (intents.get(key) ?? new Map()).set(origin, { data, seq }));
  /** The last entry after which the API could still decide alone. */
  const alone = version < 7 ? Number.MAX_SAFE_INTEGER : Number((await one(client, "SELECT max(seq)::text AS seq FROM canon_witness.history WHERE kind = 'upgrade' AND split_part(data, ' ', 2) = '7'")).seq ?? 0);
  let frozen = false;
  /** Records that an operator's login wrote. Only an import, or a quarantine of an earlier version, explains them. */
  let putBack = 0;
  let epoch: string | null = null;
  const at = { seq: 0, head: GENESIS };
  let broken = false;
  for await (const row of rowsOf(client, `SELECT h.seq::text, h.head, h.kind, h.key, h.data, h.actor, h.at::text${version >= 6 ? ", s.at::text AS signed_at, s.signature FROM canon_witness.history h LEFT JOIN canon_witness.signatures s ON s.seq = h.seq" : " FROM canon_witness.history h"} ORDER BY h.seq`)) {
    const { kind, key, data, actor } = row as Record<string, string>;
    const [seq, where] = [Number(row.seq), `history entry ${row.seq}`];
    const { signed_at: signedAt = null, signature = null, ...unsigned } = row;
    if (seq <= until) {
      add("entry", ...Object.values(unsigned));
      if (signature) add("signature", row.seq, signedAt, signature);
    }
    if (!broken && (seq !== at.seq + 1 || row.head !== nextHead(at.head, { seq, kind: kind!, key: key!, data: data! }))) problem(`${where}: the history does not add up from here on`), (broken = true);
    [at.seq, at.head] = [seq, row.head as string];
    const p = expected.get(key!);
    const [first = "", second = ""] = data!.split(" ");
    const isApi = actor === "api";
    // Whether a signature is genuine, `witness export` and `witness verify` check.
    const isChecker = actor === "checker";
    const mustSign = isChecker || (isApi && Boolean(lists.get(String(current))?.terms.historyKey));
    if (mustSign !== (signature !== null)) problem(`${where}: ${signature ? "it has a signature, and should have none" : `the ${isChecker ? "checker" : "API"} did not sign it`}`);
    if (["register", "late", "decide", "correct"].includes(kind!)) isApi || isChecker ? putBack && problem(`${where}: records were put back without an import`) : putBack++;
    if (seq > alone && isApi && ["late", "decide", "correct"].includes(kind!)) problem(`${where}: the API did this alone, and it takes the checker`);
    if (kind === "propose" && !isApi) problem(`${where}: ${actor} made a proposal for the API`);
    if (["fact", "check"].includes(kind!) !== isChecker && !(isChecker && ["late", "decide", "correct"].includes(kind!))) problem(`${where}: ${actor} did what only the checker does, or the other way round`);
    if (["open", "fence"].includes(kind!) && !isApi) problem(`${where}: ${kind === "open" ? "an epoch was opened by" : `${kind} by`} ${actor}, and only the API can do that`);
    if (kind === "open") {
      if (frozen) problem(`${where}: an epoch was opened while everything was stopped`);
      let n = 0;
      for (const u of undecided.values()) if (u.held === null) (u.held = "cold start"), n++;
      if (String(n) !== data) problem(`${where}: it held ${data} payments, and should have held ${n}`);
      epoch = key!;
    } else if (kind === "register" || kind === "late") {
      if (p) problem(`${where}: payment ${key} was registered before`);
      if ((isApi && second !== epoch) || (isChecker && second !== "checker")) problem(`${where}: payment ${key} names another epoch`);
      const made: Row = { key: key!, epoch: second, valid_before: first, terms: data!.slice(first.length + second.length + 2), held: null, decision: null, content_hash: null, corrected_transaction: null, correction_hash: null, late_transaction: null, late_log_index: null, late_block: null, late_block_hash: null, closed: "false", disproved: "false" };
      if (kind === "late") {
        const [terms, ...proof] = made.terms!.split(" ");
        if (proof.length !== LATE_COLUMNS.length) problem(`${where}: the evidence for payment ${key} is not complete`);
        Object.assign(made, { terms, held: "unregistered" }, Object.fromEntries(LATE_COLUMNS.map((c, i) => [c, proof[i] ?? null])));
      }
      expected.set(key!, made);
      undecided.set(key!, made);
    } else if (kind === "decide") {
      if (!p || p.decision) problem(`${where}: payment ${key} was ${p ? "decided before" : "never registered"}`);
      else {
        if (isApi && p.held && first !== "void") problem(`${where}: payment ${key} was decided while it was held`);
        if (isChecker) {
          const proposed = [...(intents.get(key!) ?? [])].filter(([origin, i]) => i.data === data && (!p.held || (origin === "operators" && first === "void")) && !(frozen && origin === "api"));
          if (!proposed.length) problem(`${where}: the checker decided something about payment ${key} that nobody had proposed, or while it was held`);
          const found = facts.get(key!);
          const [, , payTo, units] = p.terms!.split(",");
          const paid = (found?.get("paid_final") ?? (first === "response" ? found?.get("paid_seen") : undefined))?.data;
          const never = found?.has("never_paid_final");
          if (!(first === "void" ? never : paid && !never && (first !== "response" || paid.startsWith(`${payTo} ${units} `)))) problem(`${where}: the facts about payment ${key} do not support this decision`);
        }
        intents.delete(key!);
        if (first === "response" && p.closed === "true") problem(`${where}: a response was decided on for payment ${key}, and it was given up`);
        if (first === "void" && p.late_transaction) problem(`${where}: payment ${key} was called void, and there is evidence that it was made`);
        Object.assign(p, { decision: first, content_hash: second || null, held: null });
        undecided.delete(key!);
      }
    } else if (kind === "correct") {
      if (p?.decision !== "response" || p.correction_hash) problem(`${where}: payment ${key} could not be corrected`);
      else {
        if (isChecker && (intents.get(key!)?.get("api")?.data !== `correct ${data}` || facts.get(key!)?.get("paid_final")?.data.split(" ")[2] !== first)) problem(`${where}: nobody had proposed this correction, or the facts do not support it`);
        intents.delete(key!);
        Object.assign(p, { corrected_transaction: first, correction_hash: second });
      }
    } else if (kind === "propose") {
      if (!p || (first === "correct" ? p.decision !== "response" || p.correction_hash : p.decision || p.held)) problem(`${where}: nothing could be proposed for payment ${key}`);
      intend(key!, "api", data!, seq);
    } else if (kind === "fact") {
      const known = facts.get(key!) ?? new Map<string, { data: string; seq: number }>();
      if (!p || known.has(first) || known.has("never_paid_final") && first.startsWith("paid_") || known.has("paid_final") && first === "never_paid_final") problem(`${where}: this fact contradicts what was on record about payment ${key}`);
      facts.set(key!, known.set(first, { data: data!.slice(first.length + 1), seq }));
    } else if (kind === "check") {
      // Nothing changes: the checker had read everything before this.
    } else if (["confirm", "release", "refund", "resume", "close", "void", "import", "disprove", "list", "start", "recover"].includes(kind!)) {
      const queue = unused.get(`${kind} ${key}`) ?? [];
      const i = queue.findIndex((a) => a.approved_by === actor && data!.startsWith(`${a.requested_by} `) && a.requested_by !== actor);
      if (i < 0) problem(`${where}: there is no approval for this ${kind}`);
      else if ((current || kind === "start") && signed.get(queue[i]!.id!)?.seq !== row.seq) problem(`${where}: nobody signed this ${kind}`);
      const n = Number(i < 0 ? NaN : data!.slice(queue[i]!.requested_by!.length + 1).split(" ")[0]);
      if (i >= 0) queue.splice(i, 1);
      let freed = 0;
      if (["resume", "import"].includes(kind!) && !frozen) problem(`${where}: ${kind} needs everything to be stopped, and it was not`);
      if (kind === "resume") (freed = free("frozen", "cold start")), (frozen = false);
      if (kind === "close") {
        if (!p || p.decision || p.held || (p.closed === "true" && intents.get(key!)?.get("operators")?.data !== "void ")) problem(`${where}: payment ${key} could not be closed`);
        else (p.closed = "true"), (freed = 1), intend(key!, "operators", "refund ", seq);
      }
      if (kind === "void") {
        if (!p || p.decision || p.late_transaction) problem(`${where}: payment ${key} could not be called void`);
        else (freed = 1), intend(key!, "operators", "void ", seq);
      }
      if (kind === "import") {
        freed = putBack;
        putBack = 0;
        for (const u of undecided.values()) if (u.held !== "unregistered") u.held = "quarantine";
        const says = Number(data!.split(" ").at(-1));
        if (says !== undecided.size) problem(`${where}: it held ${says} payments, and should have held ${undecided.size}`);
      }
      if (kind === "confirm" && n !== 0) freed = free("cold start");
      if (kind === "release" && p && !p.decision) (p.held = null), (freed = 1);
      if (kind === "disprove") {
        if (p?.decision !== "void" || p.disproved === "true") problem(`${where}: payment ${key} was not called void`);
        else (p.disproved = "true"), (freed = 1);
      }
      if (["list", "start", "recover"].includes(kind!)) {
        const list = lists.get(key!);
        if (key !== String(++current) || !list || contentHash(listText(list)) !== data!.split(" ").at(-1)) problem(`${where}: this is not list ${current} of the operators`);
        const now = list?.revoked.filter((r) => r.version === list.version) ?? [];
        for (const r of now)
          for (const a of approvals) {
            const s = signed.get(a.id!);
            if (!s?.seq || voided.has(a.id!) || Number(s.seq) <= r.seq || Number(s.seq) >= seq || !Object.hasOwn(JSON.parse(s.signatures!), r.person)) continue;
            voided.add(a.id!);
            const about = expected.get(a.target!);
            if (intents.get(a.target!)?.get("operators")?.seq === Number(s.seq)) intents.get(a.target!)?.delete("operators");
            if (a.action === "close" && about && !about.decision) about.closed = "false";
            if (a.action === "disprove" && about) about.disproved = "false";
          }
        if (now.length) for (const u of undecided.values()) if (u.held === null || u.held === "cold start" || u.held === "frozen") (u.held = "revoked"), freed++;
      }
      if (kind === "refund" && p?.decision !== "refund" && p?.disproved !== "true") problem(`${where}: no refund was decided for payment ${key}`);
      if (i >= 0 && n !== freed) problem(`${where}: it says ${n}, and should say ${freed}`);
    } else if (kind === "suspend") {
      if (data !== String(current) || !lists.get(data)?.operators.some(({ person }) => person === key)) problem(`${where}: ${key} is not on list ${current} of the operators`);
    } else if (kind === "freeze") {
      let n = 0;
      for (const u of undecided.values()) if (u.held === null) (u.held = "frozen"), n++;
      if (String(n) !== first) problem(`${where}: it held ${first} payments, and should have held ${n}`);
      [epoch, frozen] = [null, true];
    } else if (kind === "quarantine") {
      if (first !== String(putBack)) problem(`${where}: it put back ${first} records, and the history has ${putBack}`);
      putBack = 0;
      for (const u of undecided.values()) if (u.held !== "unregistered") u.held = "quarantine";
      if (second !== String(undecided.size)) problem(`${where}: it held ${second} payments, and should have held ${undecided.size}`);
      epoch = null;
    } else if (kind === "upgrade" || kind === "downgrade") epoch = null;
    else if (kind !== "fence") problem(`${where}: nothing is known about the kind ${kind}`);
  }
  if (String(at.seq) !== state.seq || at.head !== state.head) problem(`the history ends at entry ${at.seq}, and the witness says ${state.seq}`);
  if (putBack) problem("records were put back without an import");
  if (version >= 4) {
    const stopped = (await one(client, "SELECT frozen::text FROM canon_witness.state")).frozen;
    if (stopped !== String(frozen)) problem(`the witness is ${stopped === "true" ? "" : "not "}stopped, and the history says otherwise`);
    for await (const r of rowsOf(client, "SELECT id::text, records FROM canon_witness.proposals p ORDER BY p.id")) {
      add("proposal", r.id, r.records);
      const asked = approvals.find((a) => a.id === r.id);
      const digest = createHash("sha256").update(r.records as string).digest("hex");
      const content = asked?.action === "list" ? (JSON.parse(signed.get(asked.id!)?.message ?? "{}") as { content?: string }).content : `0x${asked?.target}`;
      if (!["import", "list"].includes(asked?.action ?? "") || content !== `0x${digest}`) problem(`proposal ${r.id} is not what was asked for`);
    }
  }
  if (lists.size !== current) problem(`the history has ${current} lists of operators, and there are ${lists.size}`);
  for (const [id, s] of signed) if ((s.void === "true") !== voided.has(id)) problem(`approval ${id} ${s.void === "true" ? "does not count" : "counts"}, and the history says otherwise`);
  if (version >= 7)
    for (const [table, column, known] of [["intents", "origin", intents], ["facts", "kind", facts]] as const) {
      const left = new Map<string, string>([...known].flatMap(([key, about]) => [...about].map(([kind, { data, seq }]) => [`${key} ${kind}`, `${data}|${seq}`] as const)));
      for await (const r of rowsOf(client, `SELECT key || ' ' || ${column} AS name, data || '|' || seq AS value FROM canon_witness.${table} t ORDER BY t.seq`)) {
        if (left.get(r.name!) !== r.value) problem(`${table}, ${r.name}: it is ${r.value}, and the history says ${left.get(r.name!) ?? "nothing about it"}`);
        left.delete(r.name!);
      }
      for (const name of left.keys()) problem(`${table}, ${name}: the history has it, and its record is gone`);
    }
  if (state.epoch !== epoch) problem("the current epoch is not the one that the history opened last");
  for (const left of unused.values()) for (const a of left) problem(`approval ${a.id} (${a.action} ${a.target}) is not in the history`);

  const counts = { history: at.seq, payments: 0, undecided: 0, held: 0, approvals: approvals.length };
  const columns = columnsOf(version);
  for await (const row of rowsOf(client, `SELECT ${columns.map((c) => `${c}::text`)} FROM canon_witness.payments p ORDER BY p.key COLLATE "C"`)) {
    add("payment", ...PAYMENT_COLUMNS.map((c) => row[c]));
    counts.payments++;
    if (!row.decision) counts.undecided++, row.held && counts.held++;
    const says = expected.get(row.key!);
    expected.delete(row.key!);
    const differs = says ? columns.filter((c) => says[c] !== row[c]) : [];
    if (!says) problem(`payment ${row.key}: the history does not know it`);
    else if (differs.length) problem(`payment ${row.key}: ${differs.map((c) => `${c} is ${row[c]}, and the history says ${says[c]}`).join("; ")}`);
  }
  for (const key of expected.keys()) problem(`payment ${key}: the history has it, and its record is gone`);
  return { version, digest: hash.digest("hex"), problems, schema, ...at, records: counts };
}

/** Reads everything at one moment, and changes nothing. */
export async function examine(client: ClientBase, options: { until?: number } = {}): Promise<Examination> {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    return await inspect(client, options);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

export interface Migration {
  /** What `examine` gave for the copy that this was rehearsed with. Refuses if the records are not exactly those. */
  digest?: string | undefined;
  /** Does everything, and then undoes it. */
  check?: boolean;
  /** For a copy: needs no standby. */
  rehearsal?: boolean;
  /** The primary database, whose copy of the history has to agree. */
  store?: Store;
}

const refuse = (why: string): never => {
  throw new Error(`Refused, and nothing was changed: ${why}`);
};

/**
 * Moves the witness to the newest version, or back over the last upgrade. All of it is one transaction, which ends in
 * a rollback unless every earlier record is found again afterwards, value by value.
 */
export async function migrate(client: ClientBase, direction: "upgrade" | "downgrade", { digest, check = false, rehearsal = false, store }: Migration): Promise<{ from: number; to: number; digest: string }> {
  await client.query("BEGIN");
  try {
    const { owner } = (await one(client, "SELECT nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AS owner FROM pg_namespace WHERE nspname = 'canon_witness'")) as unknown as { owner?: boolean } ?? {};
    if (owner === undefined) refuse("there is no witness here");
    if (!owner) refuse("only the owner of the witness can do this. Functions made by anyone else would run with other rights");
    await client.query("SET LOCAL lock_timeout = '20s'; SET LOCAL synchronous_commit = on; LOCK TABLE canon_witness.state, canon_witness.payments, canon_witness.history, canon_witness.approvals IN ACCESS EXCLUSIVE MODE");
    const before = await inspect(client);
    const from = before.version;
    let to = WITNESS_VERSION;
    if (direction === "downgrade") {
      const last = await one(client, "SELECT seq::text, kind, data FROM canon_witness.history h WHERE kind IN ('upgrade', 'downgrade') ORDER BY h.seq DESC LIMIT 1");
      if (last?.kind !== "upgrade") refuse("there is no upgrade to undo");
      to = Number(last.data!.split(" ")[0]);
      const since = await one(client, "SELECT count(*)::text AS n FROM canon_witness.history WHERE seq > $1 AND kind NOT IN ('confirm', 'release', 'refund')", [last.seq]);
      if (since.n !== "0") refuse(`version ${from} has recorded ${since.n} entries since the upgrade, which version ${to} may not understand. From here you can only go forward`);
    } else if (from === to) refuse(`the witness already has version ${to}`);
    else if (from > to) refuse(`the witness has version ${from}, which is newer than this software`);

    if (before.schema !== "as released") refuse(`its schema is ${before.schema}`);
    if (before.problems.length) refuse(`its records contradict each other, and people have to find out why:\n${before.problems.join("\n")}`);
    if (digest !== undefined && digest !== before.digest) refuse(`these are not the records that were rehearsed with. Their digest is ${before.digest}`);
    const now = (await one(client, `SELECT server IS NOT DISTINCT FROM canon_witness._server() AS original, lease_until > clock_timestamp() AS leased,
      require_standby AND (current_setting('synchronous_standby_names') = '' OR NOT EXISTS (SELECT 1 FROM pg_stat_replication WHERE sync_state IN ('sync', 'quorum'))) AS alone FROM canon_witness.state`)) as unknown as Record<string, boolean>;
    if (now.leased) refuse("an API still decides payments. Stop it first");
    if (rehearsal && now.original) refuse("this is not a copy: it is the server that the operators confirmed last");
    if (now.alone && !rehearsal && !check) refuse("the witness has no synchronous standby, so the change could be lost");
    if (store) {
      const { problem } = await compareHistories(store, readEntries((text, values) => client.query(text, values)), false);
      if (problem) refuse(problem);
    }

    // Whoever held the lease was made for the version before, so its epoch ends. This also holds whatever it had open.
    await client.query("UPDATE canon_witness.state SET holder = NULL, epoch = NULL, lease_until = '-infinity'");
    if (direction === "upgrade") for (let v = from + 1; v <= to; v++) await client.query(upgradeTo(v));
    else {
      for (let v = from; v > to; v--) await client.query(downgradeFrom(v));
      await client.query("UPDATE canon_witness.state SET server = 'downgraded' WHERE server IS NOT NULL");
    }
    await client.query("SELECT canon_witness._append($1, '', $2, session_user)", [direction, `${from} ${to} ${before.digest}`]);

    const after = await inspect(client, { until: before.seq });
    if (after.version !== to || after.schema !== "as released") refuse(`the result is not version ${to} as it was released`);
    if (after.digest !== before.digest || after.problems.length || after.seq !== before.seq + 1) refuse(`the records are not the same afterwards:\n${after.problems.join("\n")}`);
    await client.query(check ? "ROLLBACK" : "COMMIT");
    return { from, to, digest: before.digest };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** Sets up a new witness: version 1 and then every upgrade, exactly as one that has been there from the beginning. */
export async function install(client: ClientBase, { requireStandby, replaces }: { requireStandby: boolean; replaces: string | null }): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(read(VERSIONS[1]!.file));
    await client.query("INSERT INTO canon_witness.state (deployment, require_standby) VALUES ($1, $2)", [replaces ?? randomUUID(), requireStandby]);
    for (let v = 2; v <= WITNESS_VERSION; v++) await client.query(upgradeTo(v));
    // Stopped until operators have put back what is known: its history is gone, and payments from before could pass for new ones.
    if (replaces) {
      await client.query("UPDATE canon_witness.state SET server = 'replaced', frozen = true, min_valid_before = ceil(extract(epoch FROM clock_timestamp()))::bigint + 960");
      await client.query("SELECT canon_witness._append('freeze', '', '0 this replaces a witness that was lost', session_user)");
    }
    if ((await fingerprint(client)) !== VERSIONS[WITNESS_VERSION]!.schema) refuse("the result is not the schema that was released. Only Postgres 16 was tested");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
