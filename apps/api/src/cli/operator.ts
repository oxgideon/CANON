/**
 * Who the operators are, and what they check for themselves. See Operators in docs/DEPLOYMENT.md. Every command reads the
 * whole history of the witness and checks each approval in it first, against OPERATOR_LIST from your own settings.
 *
 * With WITNESS_OPERATOR_URL, your own login, and OPERATOR_LIST:
 *   operator list                        who can approve what, and until when
 *   operator propose <list file>         ask for another list: new operators, a revocation, or other terms
 *   operator suspend <person>            stop a person from approving anything until there is a new list. One is enough
 *   operator submit <file> <signature>   hand in what you signed on your own device
 *   operator record <payment key>        ask for a refund to go on record at both keepers, before it can be paid
 *   operator reopen                      ask for stopped keepers to go on, after you have looked at what was lost
 *   operator cosign <file> [signature]   look for yourself, and add your signature to one of these. The second one hands it in
 *   operator stop <reason>               stop the keepers. One operator is enough
 *   operator publish                     give the keepers the newest lists of operators
 *   operator archive <file>              write down everything from before there were keepers, for the list that names them
 *   operator audit [--since <entry>] [--freeze]   compare every decision with the chain, and stop everything if one is false
 *
 * Without the witness:
 *   operator challenge                   a random number, for the officer to give to a new operator
 *   operator enrol <person> <login> <address> <challenge> <deployment>   what a new operator signs to show that the key is theirs
 *   operator hash <list file> [--write]  check a list, and print what goes into OPERATOR_LIST. --write puts it in canonical form
 *   operator draft start|recover <list file> <deployment> <entry> <head>   the message about a first or recovered list
 *   operator sign <file>                 sign a message or an enrolment with OPERATOR_PRIVATE_KEY, for tests only
 *   operator check-refund <typed data file> <payment key> <transaction hash> <list file>   for owners of the refund wallet, before they sign
 *
 * With WITNESS_ADMIN_URL, the owner's login:
 *   operator establish <message file> <list file> <name>=<signature>...   put a first or recovered list in force
 */
import { readFileSync, writeFileSync } from "node:fs";
import { type Agreed, type Approval, MAX_APPROVAL_SECONDS, type OperatorList, ZERO_HASH, approvalDigest, approvalProblem, approvalTypedData, canonicalJson, contentHash, createChain, enrolmentTypedData, listProblem, listText, parseList, randomNonce, type RefundRecord, readJournal, useEnvironmentProxy } from "@canon/core";
import { resolve } from "node:path";
import pg from "pg";
import { type Hex, hashTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Unsigned, operatorKey, parsePin, readLists, readSigned, signOrSave } from "../authority.js";
import { loadConfig } from "../config.js";
import { openStore } from "../db/store.js";
import { type Draft, cosign, decisionsIn, draftRecord, draftReopen, draftStop, hand, makeArchive, publishLists, typedDataOf } from "../journal.js";
import { Refunds, checkBeforeSigning, recordFrom } from "../refunds.js";
import { WITNESS_VERSION, openSession, readEntries } from "../witness.js";

const argv = process.argv.slice(2).filter((arg) => arg !== "--");
const [command = "list", ...rest] = argv;
const args = rest.filter((arg, i) => !arg.startsWith("--") && rest[i - 1] !== "--since");
const flag = (name: string) => rest.includes(`--${name}`);
const config = loadConfig({ ...process.env, X402_ENFORCE: "false", WITNESS_DATABASE_URL: undefined });
const { env } = config;
if (env.OUTBOUND_USE_ENV_PROXY) useEnvironmentProxy();
const account = operatorKey(process.env, privateKeyToAccount);
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const need = <T>(value: T | undefined | null, what: string): T => {
  if (value === undefined || value === null || value === "") throw new Error(`Usage: see the top of src/cli/operator.ts. Missing: ${what}`);
  return value;
};
const read = (path: string | undefined) => readFileSync(need(path, "a file"), "utf8").trim();
const nameOf = (draft: Draft) => resolve(`journal-${draft.step}-${(draft.step === "stop" ? draft.message.request : draft.agreed.approval.requestId).slice(2, 10)}.json`);
/** The device can sign the `typedData` of this file. */
const save = (draft: Draft): string => {
  const typed = typedDataOf(draft);
  const path = nameOf(draft);
  writeFileSync(path, JSON.stringify({ ...draft, digest: hashTypedData(typed as never), typedData: { ...typed, message: draft.step === "stop" ? draft.message : draft.agreed.approval } }, null, 2), { mode: 0o600 });
  return path;
};
/** Only a list that this operator's settings name can be used without the witness. */
const pinned = (path: string | undefined): OperatorList => {
  const document = read(path);
  const list = parseList(document);
  if (env.OPERATOR_LIST !== `${list.version}:${contentHash(document)}`) throw new Error("Refused: this is not the list that OPERATOR_LIST names");
  return list;
};

async function connect<T>(name: "WITNESS_OPERATOR_URL" | "WITNESS_ADMIN_URL", work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: need(process.env[name], name), connectionTimeoutMillis: 10_000 });
  await client.connect();
  let warning: string | undefined;
  client.on("notice", ({ severity, message }) => severity === "WARNING" && (warning = message));
  try {
    return await work(client);
  } finally {
    await client.end();
    if (warning) throw new Error(`It is not certain that this was saved: ${warning}. Look before trying again`);
  }
}

async function online(client: pg.Client): Promise<void> {
  const query = async (text: string, values: unknown[] = []) => (await client.query(text, values)).rows;
  const session = await openSession(query, need(parsePin(env.OPERATOR_LIST ?? ""), "OPERATOR_LIST"));
  const { list, operators } = session;
  const store = await openStore(env.DATABASE_URL, { readOnly: true });
  try {
    const refunds = new Refunds(config, createChain(config.chain), store, query as never, operators, undefined, recordFrom(config));
    if (command === "list")
      return print({ version: list.version, hash: operators.hash, suspended: operators.suspended, operators: list.operators.map(({ person, login, key, from, until }) => ({ person, login, key, from: new Date(from * 1000).toISOString(), until: new Date(until * 1000).toISOString() })), revoked: list.revoked, terms: list.terms, rpc: { ...list.rpc, until: new Date(list.rpc.until * 1000).toISOString() }, note: "These are enrolled keys. That they belong to different people is for the enrolment officer to know" });
    if (command === "propose") {
      const document = read(args[0]);
      const next = parseList(document);
      const message = session.message("list", String(next.version), contentHash(document));
      const problem = (await listProblem(next, list, "list", message.issuedAt)) ?? (next.terms.refundWallet === list.terms.refundWallet ? null : await refunds.walletInUse());
      if (problem) throw new Error(`Refused: ${problem}`);
      return console.log(await signOrSave(session, { step: "request", message, payload: document }, account));
    }
    if (command === "suspend") {
      await query("SELECT canon_witness.suspend($1)", [need(args[0], "a person")]);
      return console.log(`${args[0]} cannot approve anything until there is a new list, which takes two others. If more than this was lost, run \`witness freeze\``);
    }
    if (command === "submit") return console.log(await session.submit(JSON.parse(read(args[0])) as Unsigned, need(args[1], "the signature")));
    if (["record", "reopen", "cosign", "stop", "publish"].includes(command)) {
      const record = need(recordFrom(config), "KEEPER_URLS, and RPC_URL and RPC_URL_SECOND, two providers of your own");
      const keeper = record.keepers[0];
      if (command === "publish") return console.log(`${await publishLists(keeper, await readLists(query), await readSigned(query, 0))} lists were new to the keepers`);
      const add = async (draft: Draft, signature: string): Promise<void> => {
        const signed = await cosign(draft, signature, { list, look: async (asked) => (asked.step === "record" ? (await refunds.statement(asked.agreed.statement.key)).statement : ((await draftReopen(record)) as Extract<Draft, { step: "reopen" }>).agreed.statement) });
        if (signed.complete) return console.log(await hand(signed.draft, keeper, env.CHECKER_URL));
        console.log(`Another person now has to look for themselves, within the hour, and run: operator cosign ${save(signed.draft)}`);
      };
      const draft = command === "record" ? await draftRecord(refunds, need(args[0], "the payment's key")) : command === "reopen" ? await draftReopen(record) : command === "stop" ? await draftStop(keeper, need(args.join(" "), "a reason")) : (JSON.parse(read(args[0])) as Draft);
      if (draft.step === "reopen") {
        const { journal } = await readJournal(keeper, record.pin);
        const missing: string[] = [];
        for (const { kind, payment } of journal.recorded) {
          const { response, refund } = journal.known.get(payment) ?? {};
          const key = response?.bundle.key ?? (JSON.parse(refund?.body ?? "{}") as Partial<Agreed<RefundRecord>>).statement?.key;
          const [row] = (await query("SELECT decision FROM canon_witness.payment($1)", [key])) as { decision: string | null }[];
          if (!row?.decision) missing.push(`${kind} ${key}`);
        }
        print({ stoppedBecause: journal.frozen, ...draft.agreed.statement, decisionsThatTheWitnessLost: missing });
      }
      const signature = command === "cosign" && args[1] ? args[1] : account && (await account.signTypedData(typedDataOf(draft) as never));
      if (signature) return add(draft, signature);
      return console.log(`Not signed yet. Sign the \`typedData\` of ${save(draft)} with your key, compare its digest with one computed on another machine, and run within the hour: operator cosign <file> <signature>`);
    }
    if (command === "archive") {
      const decided = new Map<string, "response" | "refund" | "void">();
      const next = readEntries((text, values) => client.query(text, values));
      for (let after = 0; ; ) {
        const entries = await next(after);
        for (const entry of entries) (after = entry.seq), decisionsIn(decided, entry);
        if (!entries.length) break;
      }
      const { archive, notes } = await makeArchive(list, decided, store);
      const text = canonicalJson(archive);
      writeFileSync(need(args[0], "a file"), text, { flag: "wx" });
      for (const note of notes) console.log(note);
      return console.log(`${archive.responses.length} responses and ${archive.decisions.length} decisions. For terms.archive of the list that names the keepers: ${contentHash(text)}`);
    }
    if (command === "audit") {
      const since = Number(rest[rest.indexOf("--since") + 1] ?? 0) || 0;
      const wrong: { seq: number; key: string; decision: string; problem: string }[] = [];
      let [checked, early] = [0, 0];
      const next = readEntries((text, values) => client.query(text, values));
      for (let after = since; ; ) {
        const entries = await next(after);
        for (const { seq, kind, key, data } of entries) {
          after = seq;
          if (kind !== "decide") continue;
          const decision = data.split(" ")[0] as string;
          const [known] = (await query("SELECT disproved FROM canon_witness.payment($1)", [key])) as { disproved: boolean }[];
          if (known?.disproved) continue;
          const found = await refunds.audit(key, decision);
          checked++;
          if (found.is === "early") early++;
          if (found.is === "wrong") wrong.push({ seq, key, decision, problem: found.why });
        }
        if (!entries.length) break;
      }
      print({ checked, notFinalYet: early, wrong });
      if (!wrong.length) return;
      if (flag("freeze")) await query("SELECT canon_witness.freeze($1, 'the daily check found a decision that the chain contradicts')", [WITNESS_VERSION]);
      throw new Error(`${wrong.length} decisions are not what the chain shows. ${flag("freeze") ? "Everything is stopped" : "Run `witness freeze` now"}`);
    }
    throw new Error(`Unknown command ${command}. See the top of src/cli/operator.ts`);
  } finally {
    await store.close();
  }
}

async function run(): Promise<void> {
  if (command === "challenge") return console.log(randomNonce());
  if (command === "enrol") {
    const [person, login, key, challenge, deployment] = args as [string, string, Hex, Hex, string];
    const who = { person, login, key: need(key, "an address").toLowerCase() as Hex, challenge, enrolledAt: Math.floor(Date.now() / 1000) };
    const typed = enrolmentTypedData(need(deployment, "the deployment"), config.chain.chainId, who);
    return print({ ...who, digest: hashTypedData(typed), typedData: { ...typed, message: { ...typed.message, enrolledAt: who.enrolledAt } } });
  }
  if (command === "sign") {
    const { typedData } = JSON.parse(read(args[0])) as { typedData: never };
    return console.log(await need(account, "OPERATOR_PRIVATE_KEY").signTypedData(typedData));
  }
  if (command === "hash") {
    const value = JSON.parse(read(args[0])) as OperatorList;
    const document = listText(value);
    const list = parseList(document);
    if (flag("write")) writeFileSync(args[0] as string, document);
    return console.log(`${list.version}:${contentHash(document)}`);
  }
  if (command === "draft") {
    const [action, path, deployment, entry, head] = args;
    const document = read(path);
    const next = parseList(document);
    if (action !== "start" && action !== "recover") throw new Error("Draft either start or recover");
    const now = Math.floor(Date.now() / 1000);
    const message: Approval = {
      deployment: need(deployment, "the deployment"), chainId: next.chainId, action, target: String(next.version), content: contentHash(document), seq: Number(need(entry, "the last entry")),
      head: Number(entry) === 0 ? ZERO_HASH : (`0x${need(head, "its head")}` as Hex), listVersion: next.version - 1, listHash: next.previous ?? ZERO_HASH, requestId: randomNonce() as Hex, issuedAt: now, expiresAt: now + MAX_APPROVAL_SECONDS,
    };
    if (action === "start") {
      const problem = await listProblem(next, null, "start", now);
      if (problem) throw new Error(`Refused: ${problem}`);
    }
    return print({ message, digest: approvalDigest(message), typedData: { ...approvalTypedData(message), message } });
  }
  if (command === "check-refund") {
    const [path, key, transactionHash, listPath] = args;
    const code = env.NODE_ENV === "test" ? (process.env.TEST_USDG_CODE as Hex | undefined) : undefined;
    const list = pinned(listPath);
    const original = await checkBeforeSigning(createChain(config.chain), list, { key: need(key, "the payment's key"), transactionHash: need(transactionHash, "the transaction of the payment") as Hex, typed: JSON.parse(read(path)), record: recordFrom(config), ...(code && { reviewedCode: code }) });
    console.log(`This returns ${original.amountUnits} units to ${original.payer}, who paid them to the vault ${original.vault} in ${original.transactionHash}. Your own provider says so. ${list.terms.register ? "Both keepers and the public register have this refund as its only outcome, by two providers of your own." : "What this cannot show is whether a response was delivered for it: ask the operators why it is refunded."}`);
    return;
  }
  if (command === "establish")
    return connect("WITNESS_ADMIN_URL", async (client) => {
      const { message } = JSON.parse(read(args[0])) as { message: Approval };
      const document = read(args[1]);
      const signatures = Object.fromEntries(args.slice(2).map((pair) => [pair.slice(0, pair.lastIndexOf("=")), pair.slice(pair.lastIndexOf("=") + 1)]));
      const next = parseList(document);
      let current: OperatorList | null = null;
      if (message.action === "recover") {
        const session = await openSession(async (text, values) => (await client.query(text, values)).rows, need(parsePin(env.OPERATOR_LIST ?? ""), "OPERATOR_LIST"));
        current = session.list;
      }
      const problem = (await listProblem(next, current, message.action as "start", message.issuedAt)) ?? (await approvalProblem(message, signatures, { current, at: Date.now() / 1000, ...(!current && { first: next }) }));
      if (problem) throw new Error(`Refused: ${problem}`);
      const { rows: [done] } = await client.query("SELECT canon_witness.establish($1, $2, $3, $4) AS held", [WITNESS_VERSION, JSON.stringify(message), JSON.stringify(signatures), document]);
      console.log(`List ${next.version} is in force, and ${done.held} more payments are held. Every operator and every API needs OPERATOR_LIST=${next.version}:${message.content}`);
    });
  return connect("WITNESS_OPERATOR_URL", online);
}

await run().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
