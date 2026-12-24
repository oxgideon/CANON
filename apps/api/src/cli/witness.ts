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
 *   witness confirm                state that no decision was lost, after a restart of the API or the witness
 *   witness release <key>          state that one held payment was investigated, and was never answered or refunded
 *   witness approve <number>       approve what another person asked for. confirm and release need this
 *   witness quarantine             after a loss: hold everything undecided, and accept no earlier payment
 */
import pg from "pg";
import { loadConfig } from "../config.js";
import { openStore } from "../db/store.js";
import { WITNESS_VERSION, aboutWitness, compareHistories, readEntries } from "../witness.js";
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
const primary = () => openStore(loadConfig({ ...process.env, DATABASE_URL: need("DATABASE_URL"), X402_ENFORCE: "false", WITNESS_DATABASE_URL: undefined }).env.DATABASE_URL);
const ADMIN = ["install", "digest", "upgrade", "downgrade"];
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function run(): Promise<void> {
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
    if (command === "approve") return console.log((await one("SELECT canon_witness.approve($1) AS done", [args[0]])).done);

    const store = await primary();
    try {
      const read = readEntries((text, values) => client.query(text, values));
      const { problem, ...at } = await compareHistories(store, read, false);
      if (command === "status") {
        const pending = (await client.query("SELECT * FROM canon_witness.pending_approvals()")).rows;
        return print({ ...(await aboutWitness((text) => client.query(text))), ...(await one("SELECT * FROM canon_witness.status()")), ourCopy: problem ?? "agrees", pending });
      }
      if (command === "confirm" || command === "release") {
        if (problem) throw new Error(`Refused: ${problem}. Decisions were lost, so use quarantine`);
        const { id } = await one("SELECT canon_witness.request($1, $2, $3, $4) AS id", [command, args[0] ?? "", at.seq, at.head]);
        return console.log(`Another person now has to run: witness approve ${id}`);
      }
      if (command === "quarantine") {
        const { imported, held, min_valid_before } = await one("SELECT * FROM canon_witness.quarantine($1, $2)", [JSON.stringify(await store.witnessedPayments()), WITNESS_VERSION]);
        // If this stops halfway, the API refuses to start, and quarantine can simply be run again.
        await store.startWitnessCopy(async (save) => {
          for (let after = 0; ; ) {
            const entries = await read(after);
            await save(entries);
            if (!entries.length) return;
            after = (entries.at(-1) as { seq: number }).seq;
          }
        });
        return console.log(`${imported} records put back, ${held} payments held. No payment is accepted before ${new Date((Number(min_valid_before) - 120) * 1000).toISOString()}. Restart the API.`);
      }
      throw new Error("Usage: witness [install | digest | upgrade | downgrade | status | held | confirm | release <key> | approve <number> | quarantine]");
    } finally {
      await store.close();
    }
  } finally {
    await client.end();
    if (warning) throw new Error(`It is not certain that this was saved: ${warning}. Look at the status before trying again`);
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
      if (replaces) console.log("It takes no payment before an operator has run: witness quarantine");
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
