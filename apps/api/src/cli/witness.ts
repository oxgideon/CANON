/**
 * For the operators of the witness. See The witness in docs/DEPLOYMENT.md. It decides nothing about any payment itself.
 *
 * With WITNESS_ADMIN_URL, the owner's login, and DATABASE_URL:
 *   witness install [--without-standby]   set up a new, empty witness. Refuses if this database was used with one
 *   witness install --replace-lost [id]   the same for one that is gone for good. Keeps its identity, and then needs quarantine
 *   witness digest [--until <entry>]      check every record against the history, and give the digest of all of them
 *   witness upgrade --check               do the whole upgrade, and undo it
 *   witness upgrade --digest <digest>     upgrade, if the records are exactly the ones that were rehearsed with
 *   witness downgrade [--check]           undo the last upgrade, as long as no API has used it
 *     --rehearsal                         for a copy of the witness, which has no standby
 *
 * With WITNESS_OPERATOR_URL, each operator's own login, and DATABASE_URL:
 *   witness status                 how it is, whether our copy of its history agrees, and what waits for whom
 *   witness held                   list the payments that wait for operators. One that is `unregistered` comes with evidence
 *   witness freeze [reason]        stop all payments and hold everything undecided. One person can do this, and it only stops
 *   witness confirm                state that no decision was lost, after a restart of the API or the witness
 *   witness release <key>          state that one held payment was investigated, and was never answered or refunded
 *   witness records                print what our copy of the history would put back after a loss
 *   witness import [--from <file>] ask to put lost records back, from our copy or from what `records` printed earlier
 *   witness resume                 ask to end a stop, once nothing is missing
 *   witness approve <number>       approve what another person asked for. All of the above but freeze need this
 *     --from <file>                for an import: your own copy, if it is not the one in DATABASE_URL
 */
import { readFileSync } from "node:fs";
import { createChain, useEnvironmentProxy } from "@canon/core";
import pg from "pg";
import { loadConfig } from "../config.js";
import { openStore } from "../db/store.js";
import { Refunds } from "../refunds.js";
import { WITNESS_VERSION, aboutWitness, canonicalRecords, compareHistories, importedSince, readEntries } from "../witness.js";
import { examine, install, migrate } from "../witness-schema.js";

const [command = "status", ...args] = process.argv.slice(2).filter((arg) => arg !== "--");
const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
};
const flag = (name: string) => args.includes(`--${name}`);
/** What follows a flag, if anything does. */
const after = (name: string) => (flag(name) ? args[args.indexOf(`--${name}`) + 1]?.replace(/^--.*/, "") || undefined : undefined);
const settings = () => loadConfig({ ...process.env, DATABASE_URL: need("DATABASE_URL"), X402_ENFORCE: "false", WITNESS_DATABASE_URL: undefined });
const ADMIN = ["install", "digest", "upgrade", "downgrade"];
/** Operators need no more than a login to the primary database that can read. */
const primary = () => openStore(settings().env.DATABASE_URL, { readOnly: !ADMIN.includes(command) });
/** The records of a file made by `witness records`, or of our copy. */
async function records() {
  const file = after("from");
  if (flag("from") && !file) throw new Error("Name the file after --from");
  if (file) {
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => line.split("\t"));
    if (lines.some((parts) => parts.length !== 3)) throw new Error("This file was not made by `witness records`");
    return canonicalRecords(lines.map(([kind, key, data]) => ({ kind, key, data }) as { kind: string; key: string; data: string }));
  }
  const store = await primary();
  try {
    return canonicalRecords(await store.witnessedPayments());
  } finally {
    await store.close();
  }
}
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function run(): Promise<void> {
  if (command === "records") return process.stdout.write(`${(await records()).text}\n`) as unknown as void;
  const client = new pg.Client({ connectionString: need(ADMIN.includes(command) ? "WITNESS_ADMIN_URL" : "WITNESS_OPERATOR_URL"), connectionTimeoutMillis: 10_000 });
  await client.connect();
  // Postgres reports a commit that may not have reached the standby as a success with a warning.
  let warning: string | undefined;
  client.on("notice", ({ severity, message }) => severity === "WARNING" && (warning = message));
  try {
    if (ADMIN.includes(command)) return await administer(client);
    // Looking works with any version. Changing needs the one that this software was made for.
    if (!["status", "held"].includes(command)) {
      const { version } = await aboutWitness((text) => client.query(text));
      if (version !== WITNESS_VERSION) throw new Error(`Refused: the witness has version ${version}, and this software needs version ${WITNESS_VERSION}`);
    }
    const one = async (sql: string, values: unknown[] = []) => (await client.query(sql, values)).rows[0];
    if (command === "held") return print((await client.query("SELECT * FROM canon_witness.held_payments()")).rows);
    if (command === "freeze") return console.log(`Stopped. ${(await one("SELECT canon_witness.freeze($1, $2) AS n", [WITNESS_VERSION, args.join(" ")])).n} more payments are held. Nothing is registered or decided until one operator has run \`witness resume\`, and another has approved it.`);
    if (command === "approve") return console.log((await one("SELECT canon_witness.approve($1, $2) AS done", [args[0], await examined(client, args[0])])).done);
    if (command === "import") {
      const { text, digest } = await records();
      const at = await one("SELECT seq, head FROM canon_witness.status()");
      const { id, digest: theirs } = await one("SELECT * FROM canon_witness.propose_import($1, $2, $3, $4)", [WITNESS_VERSION, at.seq, at.head, text]);
      if (theirs !== digest) throw new Error("The witness computed another digest than this command");
      return console.log(`${text ? text.split("\n").length : 0} records, digest ${digest}. They contradict nothing at the witness. Another person now has to run, with a copy of their own: witness approve ${id}`);
    }

    const store = await primary();
    try {
      const read = readEntries((text, values) => client.query(text, values));
      const { problem, ...at } = await compareHistories(store, read, false);
      const restored = problem !== null && (await importedSince(store, read, at));
      if (command === "status") {
        const pending = (await client.query("SELECT * FROM canon_witness.pending_approvals()")).rows;
        return print({ ...(await aboutWitness((text) => client.query(text))), ...(await one("SELECT * FROM canon_witness.status()")), ourCopy: restored ? "an import put back all that our copy has. The API begins a new copy when it starts" : (problem ?? "agrees"), pending });
      }
      if (["confirm", "release", "resume"].includes(command)) {
        if (problem && !restored) throw new Error(`Refused: ${problem}. Decisions were lost, so do not go on. Use freeze, and then import`);
        const now = await one("SELECT seq, head FROM canon_witness.status()");
        if (!restored && (Number(now.seq) !== at.seq || now.head !== at.head)) throw new Error("Refused: the history changed meanwhile. Run this again");
        const { id } = await one("SELECT canon_witness.request($1, $2, $3, $4) AS id", [command, args[0] ?? "", now.seq, now.head]);
        return console.log(`Another person now has to run: witness approve ${id}`);
      }
      throw new Error("Usage: witness [install | digest | upgrade | downgrade | status | held | freeze | confirm | release <key> | records | import | resume | approve <number>]");
    } finally {
      await store.close();
    }
  } finally {
    await client.end();
    if (warning) throw new Error(`It is not certain that this was saved: ${warning}. Look at the status before trying again`);
  }
}
/** What the second person has to see for themselves before they approve. Returns the digest of their own records for an import. */
async function examined(client: pg.Client, id: string | undefined): Promise<string | null> {
  const [asked] = (await client.query("SELECT * FROM canon_witness.pending_approvals() WHERE id = $1", [id])).rows as { action: string; target: string; detail: string }[];
  if (asked?.action === "import") return (await records()).digest;
  if (asked?.action !== "refund" && asked?.action !== "close") return null;
  const config = settings();
  if (config.env.OUTBOUND_USE_ENV_PROXY) useEnvironmentProxy();
  const wallet = asked.detail.split(" ")[3];
  if (asked.action === "refund" && wallet?.toLowerCase() !== config.env.REFUND_WALLET_ADDRESS?.toLowerCase()) throw new Error(`Refused: this asks to pay from ${wallet}, and your REFUND_WALLET_ADDRESS is ${config.env.REFUND_WALLET_ADDRESS ?? "not set"}`);
  const store = await primary();
  try {
    const refunds = new Refunds(config, createChain(config.chain), store, async (text, values) => (await client.query(text, values)).rows as never);
    const { payer, vault, amountUnits, transactionHash } = await refunds.original(asked.target);
    console.log(`The chain shows this payment: ${amountUnits} units from ${payer} to the vault ${vault}, in ${transactionHash}`);
    return null;
  } finally {
    await store.close();
  }
}
/** What only the owner of the witness can do. */
async function administer(client: pg.Client): Promise<void> {
  if (command === "digest") {
    const until = after("until");
    const found = await examine(client, until === undefined ? {} : { until: Number(until) });
    print(found);
    if (found.problems.length || found.schema !== "as released") throw new Error("Something is wrong with the witness. Repair nothing before you know why");
    return;
  }
  const store = await primary();
  try {
    if (command === "install") {
      const [known, used] = [await store.witnessDeployment(), await store.usedWitness()];
      const lost = flag("replace-lost");
      const given = after("replace-lost");
      if ((known || used) && !lost) throw new Error("Refused: this database was used with a witness, which holds decisions about payments. Upgrade or repair that one. Only if it is gone for good, use --replace-lost");
      if (known && given && given !== known) throw new Error(`Refused: this database belongs to the witness ${known}`);
      const replaces = lost ? (known ?? given ?? null) : null;
      if (lost && !replaces) throw new Error("Refused: this database does not know the identity of the lost witness. Add it after --replace-lost: `witness status` showed it as `deployment`");
      await install(client, { requireStandby: !flag("without-standby"), replaces });
      if (replaces) await store.witnessDeployment(replaces);
      console.log("Installed. Now create one login for the API in canon_witness_api, and one for each operator in canon_witness_operator.");
      if (replaces) console.log("It is stopped, and takes no payment before operators have run: witness import, and then witness resume");
      return;
    }
    const [check, rehearsal, digest] = [flag("check"), flag("rehearsal"), after("digest")];
    if (command === "upgrade" && !check && !digest) throw new Error("Rehearse on a copy first. Then give the digest of its records: witness upgrade --digest <digest>");
    const done = await migrate(client, command as "upgrade" | "downgrade", { digest, check, rehearsal, store });
    if (check) return console.log(`This would work: from version ${done.from} to version ${done.to}. Nothing was changed. The digest of the records is ${done.digest}`);
    console.log(`The witness now has version ${done.to}. Every record from before is the same as it was: ${done.digest}`);
    console.log(`Every API is refused until one operator has run \`witness confirm\`, and another has approved it${done.to === WITNESS_VERSION ? "" : `. Use the commands and the API of the release that needs version ${done.to}`}.`);
  } finally {
    await store.close();
  }
}

await run().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
