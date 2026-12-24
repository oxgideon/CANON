/**
 * For the operators of the witness. See The witness in docs/DEPLOYMENT.md. It decides nothing about any payment itself.
 *
 *   witness install [--without-standby]   set up a new, empty witness (with WITNESS_ADMIN_URL)
 *   witness status                 how it is, whether our copy of its history agrees, and what waits for whom
 *   witness held                   list the payments that wait for operators
 *   witness confirm                state that no decision was lost, after a restart of the API or the witness
 *   witness release <key>          state that one held payment was investigated and never decided
 *   witness approve <number>       approve what another person asked for. confirm and release need this
 *   witness quarantine             after a loss: hold everything undecided, and accept no earlier payment
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { loadConfig } from "../config.js";
import { openStore } from "../db/store.js";
import { compareHistories, readEntries } from "../witness.js";

const [command = "status", ...args] = process.argv.slice(2).filter((arg) => arg !== "--");
const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
};
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function run(): Promise<void> {
  const client = new pg.Client({ connectionString: need(command === "install" ? "WITNESS_ADMIN_URL" : "WITNESS_OPERATOR_URL"), connectionTimeoutMillis: 10_000 });
  await client.connect();
  // Postgres reports a commit that may not have reached the standby as a success with a warning.
  let warning: string | undefined;
  client.on("notice", ({ severity, message }) => severity === "WARNING" && (warning = message));
  try {
    if (command === "install") {
      await client.query("BEGIN");
      await client.query(readFileSync(new URL("../../witness/schema.sql", import.meta.url), "utf8"));
      await client.query("INSERT INTO canon_witness.state (deployment, require_standby) VALUES ($1, $2)", [randomUUID(), !args.includes("--without-standby")]);
      await client.query("COMMIT");
      return console.log("Installed. Now create one login for the API in canon_witness_api, and one for each operator in canon_witness_operator.");
    }
    const one = async (sql: string, values: unknown[] = []) => (await client.query(sql, values)).rows[0];
    if (command === "held") return print((await client.query("SELECT * FROM canon_witness.held_payments()")).rows);
    if (command === "approve") return console.log((await one("SELECT canon_witness.approve($1) AS done", [args[0]])).done);

    const store = await openStore(loadConfig({ ...process.env, X402_ENFORCE: "false", WITNESS_DATABASE_URL: undefined }).env.DATABASE_URL);
    try {
      const read = readEntries((text, values) => client.query(text, values));
      const { problem, ...at } = await compareHistories(store, read, false);
      if (command === "status") {
        const pending = (await client.query("SELECT * FROM canon_witness.pending_approvals()")).rows;
        return print({ ...(await one("SELECT * FROM canon_witness.status()")), ourCopy: problem ?? "agrees", pending });
      }
      if (command === "confirm" || command === "release") {
        if (problem) throw new Error(`Refused: ${problem}. Decisions were lost, so use quarantine`);
        const { id } = await one("SELECT canon_witness.request($1, $2, $3, $4) AS id", [command, args[0] ?? "", at.seq, at.head]);
        return console.log(`Another person now has to run: witness approve ${id}`);
      }
      if (command === "quarantine") {
        const { imported, held, min_valid_before } = await one("SELECT * FROM canon_witness.quarantine($1)", [JSON.stringify(await store.witnessedPayments())]);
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
      throw new Error("Usage: witness [install | status | held | confirm | release <key> | approve <number> | quarantine]");
    } finally {
      await store.close();
    }
  } finally {
    await client.end();
    if (warning) throw new Error(`It is not certain that this was saved: ${warning}. Look at the status before trying again`);
  }
}
await run().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
