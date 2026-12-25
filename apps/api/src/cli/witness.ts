/**
 * For the operators of the witness. See The witness in docs/DEPLOYMENT.md. It decides nothing about any payment itself.
 *
 * With WITNESS_ADMIN_URL, the owner's login, and DATABASE_URL:
 *   witness install [--without-standby]   set up a new, empty witness. Refuses if this database was used with one
 *   witness install --replace-lost [id]   the same for one that is gone for good. Keeps its identity, and then needs an import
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
 *   witness import [--from <file>] ask to put lost records back, from our copy, from what `records` printed, or from an export
 *   witness export <file>          check everything, and write a copy of it that you sign. `--signature <signature>` adds yours
 *   witness compare <file>         what an export has that the witness has not, and the other way round
 *   witness resume                 ask to end a stop, once nothing is missing
 *   witness disprove <key>         state that a payment which was called void was made, so that it can be refunded
 *   witness void <key>             state that a payment can never be made any more, as two providers of your own show
 *                                  (RPC_URL and RPC_URL_SECOND). It is void once the payment checker finds the same
 *   witness approve <number>       approve what another person asked for. All of the above but freeze need this
 *     --list <version>:<hash>      for a list of operators: the one that you were given, by its hash
 *     --from <file>                for an import: your own copy, if it is not the one in DATABASE_URL
 *
 * With OPERATOR_LIST only, and no database:
 *   witness verify <file>          check an export: every approval, and every signature of the API and the payment checker
 *
 * With OPERATOR_COPY, the path of your own newest export, nothing but an import can be approved while the witness has less.
 * An API's signature shows that it proposed an entry. It is no proof that anyone paid.
 *
 * All of these but status, held, freeze and records also need OPERATOR_LIST, and a signature with your own key. Without
 * one, they print the message to sign on your device, and `operator submit` hands it in. See Operators in the same guide.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { ZERO_HASH, contentHash, createChain, listProblem, parseList, useEnvironmentProxy } from "@canon/core";
import pg from "pg";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type OperatorSession, type Pending, type Pin, operatorKey, parsePin, signOrSave } from "../authority.js";
import { loadConfig } from "../config.js";
import { openStore } from "../db/store.js";
import { Refunds, evidenceContent } from "../refunds.js";
import { WITNESS_VERSION, aboutWitness, compareCopy, compareHistories, importedSince, makeCopy, openSession, readCopy, readEntries, readerOf, signedCopy, verifyCopy } from "../witness.js";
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
/** What a file made by `witness records` or `witness export` would put back, or our copy. */
async function records() {
  const file = after("from");
  if (flag("from") && !file) throw new Error("Name the file after --from");
  if (file) {
    const text = readFileSync(file, "utf8").replace(/\n$/, "");
    if (text.startsWith("{")) return signedCopy(readerOf(readCopy(file).copy.entries));
    const lines = text.split("\n").map((line) => line.split("\t"));
    if (lines[0]?.[0] !== "copy" || lines.some((parts) => parts.length !== 3)) throw new Error("This file was not made by `witness records` or `witness export`");
    return { text, digest: contentHash(text).slice(2), records: lines.filter(([kind]) => ["register", "late", "decide", "correct"].includes(kind as string)).length };
  }
  const store = await primary();
  try {
    return await signedCopy((after) => store.witnessEntries(after, 5_000));
  } finally {
    await store.close();
  }
}
/** Refuses what the API would not believe either. */
async function signedRecords(session: OperatorSession) {
  const found = await records();
  const problem = await session.also.importProblem(found.text, session.list);
  if (problem) throw new Error(`Refused: ${problem}`);
  return found;
}
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function run(): Promise<void> {
  const account = operatorKey(process.env, privateKeyToAccount);
  if (command === "records") return process.stdout.write(`${(await records()).text}\n`) as unknown as void;
  if (command === "verify") return print(await verifyCopy(readCopy(path()), known()));
  if (command === "export" && flag("signature")) {
    const file = { ...readCopy(path()), signature: after("signature") ?? null };
    await verifyCopy(file, known());
    writeFileSync(path(), JSON.stringify(file), { mode: 0o600 });
    return console.log(`Signed. Keep ${path()} on storage of your own`);
  }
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
    const query = async (text: string, values?: unknown[]) => (await client.query(text, values)).rows;
    if (command === "export") {
      const file = await makeCopy(query, known());
      if (account) file.signature = await account.signTypedData(file.typedData as never);
      if (account) await verifyCopy(file, known());
      writeFileSync(path(), JSON.stringify(file), { mode: 0o600, flag: "wx" });
      return console.log(`${path()} has ${file.copy.seq} entries, up to ${file.copy.head}. ${account ? "It is signed. Keep it on storage of your own" : `Sign its \`typedData\` with your key, and add that: witness export ${path()} --signature <signature>`}`);
    }
    if (command === "compare") {
      const found = await compareCopy(readCopy(path()).copy.entries, readEntries((text, values) => client.query(text, values)));
      print(found);
      if (found.missing.length || found.changed.length) throw new Error("The witness has lost or changed records that this copy has. Run `witness freeze` now, and find out why");
      return;
    }
    const one = async (sql: string, values: unknown[] = []) => (await client.query(sql, values)).rows[0];
    if (command === "held") return print((await client.query("SELECT * FROM canon_witness.held_payments()")).rows);
    if (command === "freeze") return console.log(`Stopped. ${(await one("SELECT canon_witness.freeze($1, $2) AS n", [WITNESS_VERSION, args.join(" ")])).n} more payments are held. Nothing is registered or decided until one operator has run \`witness resume\`, and another has approved it.`);
    if (command === "approve") {
      const session = await opened(client);
      const asked = await session.pending(args[0]);
      return console.log(await signOrSave(session, await session.second(asked, await examined(client, session, asked)), account));
    }
    if (command === "import") {
      const session = await opened(client);
      const { text, digest, records: count } = await signedRecords(session);
      const done = await signOrSave(session, { step: "request", message: session.message("import", digest, `0x${digest}`), payload: text }, account);
      return console.log(`${count} records, digest ${digest}. The other person needs a copy of their own. ${done}`);
    }
    if (command === "disprove" || command === "void") {
      const session = await opened(client);
      const target = args[0] ?? "";
      const content = await (command === "void" ? neverMade : evidence)(client, session, target);
      return console.log(await signOrSave(session, { step: "request", message: session.message(command, target, content), payload: null }, account));
    }

    const store = await primary();
    try {
      const read = readEntries((text, values) => client.query(text, values));
      const { problem, ...at } = await compareHistories(store, read, false);
      const restored = problem !== null && (await importedSince(await store.witnessedPayments(), read, at));
      if (command === "status") {
        const pending = (await client.query("SELECT * FROM canon_witness.pending_approvals()")).rows.map(({ payload: _, ...asked }) => asked);
        return print({ ...(await aboutWitness((text) => client.query(text))), ...(await one("SELECT * FROM canon_witness.status()")), ourCopy: restored ? "an import put back all that our copy has. The API begins a new copy when it starts" : (problem ?? "agrees"), pending });
      }
      if (["confirm", "release", "resume"].includes(command)) {
        if (problem && !restored) throw new Error(`Refused: ${problem}. Decisions were lost, so do not go on. Use freeze, and then import`);
        const session = await opened(client);
        if (!restored && (session.at.seq !== at.seq || session.at.head !== at.head)) throw new Error("Refused: the history changed meanwhile. Run this again");
        return console.log(await signOrSave(session, { step: "request", message: session.message(command, args[0] ?? ""), payload: null }, account));
      }
      throw new Error("Usage: witness [install | digest | upgrade | downgrade | status | held | freeze | confirm | release <key> | records | import | export <file> | verify <file> | compare <file> | resume | disprove <key> | void <key> | approve <number>]");
    } finally {
      await store.close();
    }
  } finally {
    await client.end();
    if (warning) throw new Error(`It is not certain that this was saved: ${warning}. Look at the status before trying again`);
  }
}
/** The file that a command is about. */
function path(): string {
  const file = args.find((arg) => !arg.startsWith("--"));
  if (!file) throw new Error("Name the file");
  return file;
}
function known(): Pin {
  const pin = parsePin(process.env.OPERATOR_LIST ?? "");
  if (!pin) throw new Error("Set OPERATOR_LIST to the list of operators that you know: a version and a hash");
  return pin;
}
async function opened(client: pg.Client): Promise<OperatorSession> {
  return openSession(async (text, values) => (await client.query(text, values)).rows, known());
}
/** Finds the payment on the chain, through this operator's own provider, and says what there is to agree to. */
async function evidence(client: pg.Client, session: OperatorSession, target: string, refund = false): Promise<Hex> {
  const config = settings();
  if (config.env.OUTBOUND_USE_ENV_PROXY) useEnvironmentProxy();
  const store = await primary();
  try {
    const refunds = new Refunds(config, createChain(config.chain), store, async (text, values) => (await client.query(text, values)).rows as never, session.operators);
    const original = await refunds.original(target);
    console.log(`The chain shows this payment: ${original.amountUnits} units from ${original.payer} to the vault ${original.vault}, in ${original.transactionHash}`);
    return refund ? refunds.content(original) : evidenceContent(original);
  } finally {
    await store.close();
  }
}
/** The same for a payment that can never be made any more. That takes two providers, because the chain has to be silent about it. */
async function neverMade(client: pg.Client, session: OperatorSession, target: string): Promise<Hex> {
  const config = settings();
  if (!config.env.RPC_URL_SECOND) throw new Error("Refused: set RPC_URL and RPC_URL_SECOND to two providers of your own");
  if (config.env.OUTBOUND_USE_ENV_PROXY) useEnvironmentProxy();
  const store = await primary();
  try {
    const chain = createChain(config.chain);
    const code = config.env.NODE_ENV === "test" ? (process.env.TEST_USDG_CODE as Hex | undefined) : undefined;
    const refunds = new Refunds(config, chain, store, async (text, values) => (await client.query(text, values)).rows as never, session.operators, code);
    const { content, reason } = await refunds.neverMade([chain, createChain({ ...config.chain, rpcUrl: config.env.RPC_URL_SECOND })], target);
    console.log(`Two providers show that this payment can never be made any more: ${reason}`);
    return content;
  } finally {
    await store.close();
  }
}
/** What the second person has to see for themselves before they approve. Returns the hash of what they arrived at. */
async function examined(client: pg.Client, session: OperatorSession, { action, target, payload, message }: Pending): Promise<Hex> {
  if (action === "import") return `0x${(await signedRecords(session)).digest}`;
  if (action === "refund") return evidence(client, session, target, true);
  if (action === "close" || action === "disprove") return evidence(client, session, target);
  if (action === "void") return neverMade(client, session, target);
  if (action !== "list") return ZERO_HASH;
  const next = parseList(payload as string);
  const config = settings();
  const store = await primary();
  try {
    const problem = (await listProblem(next, session.list, "list", message.issuedAt)) ?? (next.terms.refundWallet === session.list.terms.refundWallet ? null
      : await new Refunds(config, createChain(config.chain), store, async (text, values) => (await client.query(text, values)).rows as never, session.operators).walletInUse());
    if (problem) throw new Error(`Refused: ${problem}`);
  } finally {
    await store.close();
  }
  // Whoever approves this has to know what they want, and not only what they are shown.
  const wanted = after("list");
  const hash = contentHash(payload as string);
  if (wanted !== `${next.version}:${hash}`) throw new Error(`This is list ${next.version}:\n${JSON.stringify(next, null, 2)}\nCompare it with the one that you were given, whose hash \`operator hash\` prints. Then run: witness approve <number> --list <version>:<hash>`);
  return hash;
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
      console.log("Installed. Now create one login for the API in canon_witness_api, one for the payment checker in canon_witness_checker, and one for each operator in canon_witness_operator.");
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
