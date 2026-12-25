// Both keepers, each with a database, a key and a provider of its own, and a public register on the local chain.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type KeeperClient, type OperatorList, keeperClient, listText } from "@canon/core";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { install } from "../../../keeper/src/schema.js";
import { startKeeper } from "../../../keeper/src/service.js";
import { loadConfig } from "../../src/config.js";
import { type Chain, LOCAL_CHAIN_ID, accounts, key } from "../harness.js";
import { Server, freePort } from "./cluster.js";
import { pinOf } from "./operators.js";

const small = (address: string) => address.toLowerCase() as Address;
export const KEEPER_KEYS = [key(122), key(123)] as const;
export const PUBLISHER_KEY = key(124);
export const FREE_KEY = key(125);
export const addressOf = (secret: Hex) => small(privateKeyToAccount(secret).address);
type Running = Awaited<ReturnType<typeof startKeeper>>;

/** Two of them, for the operators' list. Deployed by nobody but this test, on a local chain. */
export async function deployRegister(chain: Chain): Promise<NonNullable<OperatorList["terms"]["register"]>> {
  const publisher = addressOf(PUBLISHER_KEY);
  await chain.test.setBalance({ address: publisher, value: 10n ** 20n });
  const contract = await chain.deploy("CanonRegistry", "CanonRegistry", [accounts.deployer.address, publisher]);
  return { contract: small(contract), since: Number(await chain.test.getBlockNumber({ cacheTime: 0 })), publisher, keepers: [addressOf(KEEPER_KEYS[0]), addressOf(KEEPER_KEYS[1])], api: small(accounts.oracle.address), free: addressOf(FREE_KEY) };
}

export async function createKeepers(chain: Chain, list: OperatorList, more: { log?: (level: string, about: object, message: string) => void } = {}) {
  const server = await Server.create();
  const folder = mkdtempSync(join(tmpdir(), "canon-keepers-"));
  const listFile = join(folder, "list.json");
  writeFileSync(listFile, listText(list));
  const names = ["keeper1", "keeper2"] as const;
  await server.sql("CREATE DATABASE keeper1");
  await server.sql("CREATE DATABASE keeper2");
  for (const name of names) await install(server.url("postgres", server.port, name));
  await server.sql("CREATE ROLE service LOGIN IN ROLE canon_keeper_service");
  const ports = [await freePort(), await freePort()] as const;
  const urls = ports.map((port) => `http://127.0.0.1:${port}`) as [string, string];
  const running: [Running | null, Running | null] = [null, null];
  const heard: { level: string; about: any; message: string }[] = [];
  const say = (level: string) => (about: object, message: string) => void (heard.push({ level, about, message }), more.log?.(level, about, message));
  /** What a test changes about one keeper: its provider, its key or its list. */
  const change: [Record<string, unknown>, Record<string, unknown>] = [{}, {}];
  const keepers = {
    server, urls, running, heard, change, names,
    clients: urls.map((url) => keeperClient(url)) as [KeeperClient, KeeperClient],
    settings: (i: 0 | 1) => ({
      production: false, number: (i + 1) as 1 | 2, host: "127.0.0.1", port: ports[i], databaseUrl: server.url("service", server.port, names[i]), peerUrl: urls[1 - i] as string, pin: pinOf(list), listFile,
      key: KEEPER_KEYS[i] as Hex | null, signer: null, publisherKey: i === 0 ? PUBLISHER_KEY : null, chain: { ...loadConfig({}).chain, chainId: LOCAL_CHAIN_ID, rpcUrl: chain.rpcUrl }, confirmations: 1, ...change[i],
    }),
    async start(i: 0 | 1): Promise<void> {
      running[i] = await startKeeper(keepers.settings(i), { info: say("info"), warn: say("warn"), error: say("error") }, { followMs: 100, publishMs: 50 });
    },
    async stop(i: 0 | 1): Promise<void> {
      const was = running[i];
      running[i] = null;
      await was?.close();
    },
    /** Until both answer, with the same history. */
    async ready(): Promise<void> {
      for (const end = Date.now() + 15_000; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
        const [a, b] = await Promise.all(keepers.clients.map((client) => client.state().catch(() => null)));
        if (a && b && a.seq > 0 && a.head === b.head) return;
        if (Date.now() > end) throw new Error(`the keepers did not start: ${JSON.stringify([a, b])} ${JSON.stringify(heard.slice(-5))}`);
      }
    },
    /** As if one database had been restored from a backup, while its keeper was stopped. */
    backup: (i: 0 | 1, file: string) => server.dump(file, names[i]),
    async restore(i: 0 | 1, file: string): Promise<void> {
      await keepers.stop(i);
      await server.restoreDump(file, names[i]);
    },
    sql: async (i: 0 | 1, text: string, values: unknown[] = [], login = "postgres") => {
      const { default: pg } = await import("pg");
      const client = new pg.Client({ connectionString: server.url(login, server.port, names[i]) });
      await client.connect();
      try {
        return (await client.query(text, values)).rows as Record<string, any>[];
      } finally {
        await client.end();
      }
    },
    async close(): Promise<void> {
      await Promise.all([keepers.stop(0), keepers.stop(1)]);
      await server.destroy();
      rmSync(folder, { recursive: true, force: true });
    },
  };
  await Promise.all([keepers.start(0), keepers.start(1)]);
  await keepers.ready();
  return keepers;
}
export type Keepers = Awaited<ReturnType<typeof createKeepers>>;
