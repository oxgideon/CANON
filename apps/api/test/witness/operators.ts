// Three operators with software keys, for tests. No hardware wallet has been tested.
import { type Approval, type Operator, type OperatorList, DAY, MAX_APPROVAL_SECONDS, ZERO_HASH, approvalTypedData, contentHash, enrolmentTypedData, listText, randomNonce } from "@canon/core";
import type { Address, Hex, LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Pin } from "../../src/authority.js";
import { LOCAL_CHAIN_ID, USDG, accounts, key } from "../harness.js";
import type { WitnessEntry } from "../../src/db/store.js";
import { GENESIS, WITNESS_VERSION, entryTypedData, nextHead } from "../../src/witness.js";

type Sql = (text: string, values?: unknown[], login?: string) => Promise<any[]>;
const small = (address: string) => address.toLowerCase() as Address;
export const seconds = () => Math.floor(Date.now() / 1000);
export const keys: Record<string, LocalAccount> = Object.fromEntries(["alice", "bob", "carol", "dave", "officer", "witnessOwner", "deployer", "mallory"].map((name, i) => [name, privateKeyToAccount(key(100 + i))]));
const privateKeys: Record<string, Hex> = Object.fromEntries(Object.keys(keys).map((name, i) => [name, key(100 + i)]));

/** The API's own key for the history. */
export const HISTORY_KEY = key(120);
export const historyKey = privateKeyToAccount(HISTORY_KEY);
/** The payment checker's. */
export const checkerKey = privateKeyToAccount(key(121));

/** An operator who showed that the key is theirs. The person has the name of the login. */
export async function enrol(deployment: string, name: string, change: Partial<Operator> = {}, account = keys[name] as LocalAccount): Promise<Operator> {
  const base = { person: name, login: name, key: small(account.address), from: seconds() - 60, until: seconds() + 80 * DAY, challenge: `0x${"ab".repeat(32)}` as Hex, enrolledAt: seconds() - 60, ...change };
  return { ...base, proof: change.proof ?? (await account.signTypedData(enrolmentTypedData(deployment, LOCAL_CHAIN_ID, base))) };
}
export async function firstList(deployment: string, terms: Partial<OperatorList["terms"]> = {}): Promise<OperatorList> {
  return {
    format: "CANON operators/1", deployment, chainId: LOCAL_CHAIN_ID, version: 1, previous: null, revoked: [],
    operators: await Promise.all(["alice", "bob", "carol"].map((name) => enrol(deployment, name))),
    recovery: { officer: small(keys.officer!.address), witnessOwner: small(keys.witnessOwner!.address), deployer: small(keys.deployer!.address) },
    terms: {
      vaults: [small(accounts.deployer.address)], assets: [small(USDG)], refundWallet: null, checker: small(checkerKey.address), historyKey: small(historyKey.address), discountsBps: [0, 500, 1500, 3000],
      prices: { "/v1/normalize": "10000", "/v1/quote": "5000", "/v1/dex/liquidity": "5000", "/v1/wallet/state": "2000", "/v1/tx/decode": "2000" }, ...terms,
    },
    rpc: { providers: [{ company: "one", hosts: ["one.test"] }, { company: "two", hosts: ["two.test"] }], level: 0, until: seconds() + 80 * DAY, record: null },
  };
}
export const pinOf = (list: OperatorList): Pin => ({ version: list.version, hash: contentHash(listText(list)) });
export const pinText = (list: OperatorList) => `${list.version}:${pinOf(list).hash}`;

export async function newest(sql: Sql): Promise<OperatorList | null> {
  const document = (await sql("SELECT document FROM canon_witness.operator_lists()")).at(-1)?.document;
  return document ? JSON.parse(document) : null;
}
export async function message(sql: Sql, action: string, target = "", change: Partial<Approval> = {}): Promise<Approval> {
  const [[at], list] = [await sql("SELECT deployment, seq, head FROM canon_witness.state"), await newest(sql)];
  return {
    deployment: at.deployment, chainId: LOCAL_CHAIN_ID, action, target, content: ZERO_HASH, seq: Number(at.seq), head: `0x${at.head}`, listVersion: list?.version ?? 0, listHash: list ? pinOf(list).hash : ZERO_HASH,
    requestId: randomNonce() as Hex, issuedAt: seconds(), expiresAt: seconds() + MAX_APPROVAL_SECONDS, ...change,
  };
}
export const sign = (m: Approval, who: string) => (keys[who] as LocalAccount).signTypedData(approvalTypedData(m));

/** Puts the first list in force, or a recovered one. */
export async function establish(sql: Sql, list: OperatorList, change: Partial<Approval> = {}, by = list.version === 1 ? list.operators.map(({ person }) => person) : ["officer", "witnessOwner", "deployer"]): Promise<Pin> {
  const m = await message(sql, list.version === 1 ? "start" : "recover", String(list.version), { content: pinOf(list).hash, ...change });
  const signatures = Object.fromEntries(await Promise.all(by.map(async (who) => [who, await sign(m, who)])));
  await sql("SELECT canon_witness.establish($1, $2, $3, $4)", [WITNESS_VERSION, JSON.stringify(m), JSON.stringify(signatures), listText(list)]);
  return pinOf(list);
}
export async function start(sql: Sql, terms: Partial<OperatorList["terms"]> = {}): Promise<OperatorList> {
  const [{ deployment }] = await sql("SELECT deployment FROM canon_witness.state");
  const list = await firstList(deployment, terms);
  await establish(sql, list);
  return list;
}

/** What the first person does. Returns the number for the second. */
export async function request(sql: Sql, action: string, target = "", { who = "alice", payload = null, ...change }: Partial<Approval> & { who?: string; payload?: string | null } = {}): Promise<string> {
  const m = await message(sql, action, target, { ...(payload !== null && { content: contentHash(payload) }), ...change });
  return (await sql("SELECT canon_witness.request($1, $2, $3, $4) AS id", [WITNESS_VERSION, JSON.stringify(m), await sign(m, who), payload], who))[0].id;
}
export async function approve(sql: Sql, id: string, who = "bob", content?: string): Promise<string> {
  const [asked] = await sql("SELECT message FROM canon_witness.approvals WHERE id = $1", [id]);
  const m = asked?.message ?? (await message(sql, "confirm"));
  return (await sql("SELECT canon_witness.approve($1, $2, $3) AS done", [id, content ?? m.content, await sign(m, who)], who))[0].done;
}
/** Two people do something, after they have looked. */
export const agree = async (sql: Sql, action: string, target = "", options: Parameters<typeof request>[3] = {}) => approve(sql, await request(sql, action, target, options));
/** The next list, with whatever changes. */
export async function change(sql: Sql, edit: (list: OperatorList) => Promise<Partial<OperatorList>> | Partial<OperatorList>, by: [string, string] = ["alice", "bob"]): Promise<OperatorList> {
  const list = (await newest(sql)) as OperatorList;
  const next: OperatorList = { ...list, version: list.version + 1, previous: pinOf(list).hash, ...(await edit(list)) };
  await approve(sql, await request(sql, "list", String(next.version), { who: by[0], payload: listText(next) }), by[1]);
  return next;
}

/** The settings of one operator's commands. */
export const operatorEnv = (who: string, list: OperatorList | string): Record<string, string> => ({ NODE_ENV: "test", OPERATOR_PRIVATE_KEY: privateKeys[who] as Hex, OPERATOR_LIST: typeof list === "string" ? list : pinText(list) });

/** A history made up here, in which the API and the checker signed whatever they are said to have made. */
export async function history(deployment: string, entries: { kind: string; key: string; data: string; actor?: string }[], account: LocalAccount = historyKey, unsigned = 0, checker: LocalAccount = checkerKey): Promise<WitnessEntry[]> {
  const made: WitnessEntry[] = [];
  for (const { actor = "api", ...entry } of entries) {
    const [seq, previous, at] = [made.length + 1, made.at(-1)?.head ?? GENESIS, seconds()];
    const head = nextHead(previous, { seq, ...entry });
    const by = actor === "checker" ? checker : account;
    const signs = (actor === "api" || actor === "checker") && seq > unsigned;
    const typed = entryTypedData({ deployment, chainId: LOCAL_CHAIN_ID, seq, previous, head, at, key: small(by.address), actor: actor === "checker" ? "checker" : "api" });
    made.push({ seq, head, ...entry, actor: signs ? `${actor} ${at} ${await by.signTypedData(typed)}` : actor });
  }
  return made;
}
