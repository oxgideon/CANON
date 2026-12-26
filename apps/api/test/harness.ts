import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { type PaymentTerms, createCanonPayment, v4PoolId } from "@canon/core";
import { type Abi, type Address, type Hex, type LocalAccount, createTestClient, createWalletClient, getAddress, http, publicActions, keccak256, toHex, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import pg from "pg";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openStore } from "../src/db/store.js";

// Local-only keys, generated from small numbers. They must never hold real funds. The staging stack, which others can reach,
// sets a random seed instead, because anybody can guess the small numbers. It also sets another chain ID than the real one.
const SEED = process.env.LOCAL_KEY_SEED;
export const key = (n: number): Hex => (SEED ? keccak256(toHex(`${SEED}:${n}`)) : toHex(n, { size: 32 }));
export const LOCAL_CHAIN_ID = Number(process.env.LOCAL_CHAIN_ID ?? 4663);
export const accounts = {
  deployer: privateKeyToAccount(key(1)), oracle: privateKeyToAccount(key(2)), payer: privateKeyToAccount(key(3)),
  facilitator: privateKeyToAccount(key(4)), stranger: privateKeyToAccount(key(6)),
};
export const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";

export const artifact = (file: string, name = file) =>
  JSON.parse(readFileSync(new URL(`../../../packages/contracts/out/${file}.sol/${name}.json`, import.meta.url), "utf8")) as {
    abi: Abi; bytecode: { object: Hex }; deployedBytecode: { object: Hex };
  };

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/**
 * Starts a local chain with Robinhood Chain's id, where a block is final once two more follow it, and deploys CANON's contracts to it. It has a mock USDG at the
 * real address, or with forkUrl, a private copy of the real chain with the real USDG. With keepStates, only so many old states stay on the disk. Blocks,
 * receipts and events all stay.
 */
export async function startChain(forkUrl?: string, keepStates?: number) {
  const port = await freePort();
  const bin = fileURLToPath(new URL("../node_modules/@foundry-rs/anvil/bin.mjs", import.meta.url));
  const anvil = spawn(process.execPath, [bin, "--chain-id", String(LOCAL_CHAIN_ID), "--slots-in-an-epoch", "1", "--port", String(port), "--silent", ...(SEED ? ["--accounts", "0"] : []), ...(forkUrl ? ["--fork-url", forkUrl] : []), ...(keepStates ? ["--max-persisted-states", String(keepStates)] : [])], { stdio: "ignore", detached: true });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const chain = { id: LOCAL_CHAIN_ID, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } };
  // Without this, a transaction that is not in a block at the first look costs 4 seconds, which many tests do not have.
  const test = createTestClient({ mode: "anvil", chain, pollingInterval: 50, transport: http(rpcUrl, { retryCount: 0, timeout: 60_000 }) }).extend(publicActions);
  for (let i = 0; ; i++) {
    try {
      await test.getChainId();
      break;
    } catch (error) {
      if (i > 100) throw error;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  for (const { address } of Object.values(accounts)) {
    await test.setBalance({ address, value: 10n ** 20n });
    // On the real chain these well-known keys have EIP-7702 code attached, which changes how signatures are checked.
    if (forkUrl) await test.setCode({ address, bytecode: "0x" });
  }
  const wallet = createWalletClient({ account: accounts.deployer, chain, transport: http(rpcUrl, { timeout: 60_000 }) });
  const deploy = async (file: string, name: string, args: unknown[]): Promise<Address> => {
    const { abi, bytecode } = artifact(file, name);
    const hash = await wallet.deployContract({ abi, bytecode: bytecode.object, args });
    return getAddress((await test.waitForTransactionReceipt({ hash })).contractAddress as Address);
  };
  const send = async (file: string, name: string, address: Address, functionName: string, args: unknown[], from = accounts.deployer) => {
    const hash = await createWalletClient({ account: from, chain, transport: http(rpcUrl, { timeout: 60_000 }) }).writeContract({ address, abi: artifact(file, name).abi, functionName, args });
    return test.waitForTransactionReceipt({ hash });
  };
  const read = (file: string, name: string, address: Address, functionName: string, args: unknown[] = []) =>
    test.readContract({ address, abi: artifact(file, name).abi, functionName, args });

  if (!forkUrl) {
    await test.setCode({ address: USDG, bytecode: artifact("MockUSDG").deployedBytecode.object });
    await send("MockUSDG", "MockUSDG", USDG, "mint", [accounts.payer.address, 1_000_000_000n]);
  }
  const vault = await deploy("CanonFeeVault", "CanonFeeVault", [accounts.deployer.address, USDG, [{ recipient: accounts.stranger.address, bps: 10_000 }]]);
  const registry = await deploy("CanonRegistry", "CanonRegistry", [accounts.deployer.address, accounts.oracle.address]);
  const stakeToken = await deploy("Fixtures", "MockToken", ["STAKE", 18]);
  const staking = await deploy("CanonStaking", "CanonStaking", [accounts.deployer.address, stakeToken, [100n, 1000n, 10_000n]]);
  return {
    rpcUrl, test, deploy, send, read, vault, registry, staking, stakeToken,
    stop: () => {
      // anvil's npm launcher starts the real binary as a child, so end the whole group.
      if (anvil.pid) process.kill(-anvil.pid, "SIGKILL");
    },
  };
}
export type Chain = Awaited<ReturnType<typeof startChain>>;

/** Test feeds and pools. Every price here is invented, so this must only ever run on a local chain. */
export async function deployMarket(chain: Chain) {
  const Q96 = 2n ** 96n;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const token = (symbol: string) => chain.deploy("Fixtures", "MockToken", [symbol, 18]);
  const [stock, weth, old] = [await token("AAPL"), await token("WETH"), await token("OLD")];
  const paused = await token("PAUSED");
  await chain.send("Fixtures", "MockToken", paused, "setOraclePaused", [true]);
  const pausedFeed = await chain.deploy("Fixtures", "MockFeed", ["PAUSED / USD", 1n, now]);
  const venues = await chain.deploy("Fixtures", "MockVenues", []);
  const feed = await chain.deploy("Fixtures", "MockFeed", ["AAPL / USD", 25_012_345_678n, now - 10n]);
  const staleFeed = await chain.deploy("Fixtures", "MockFeed", ["RHOLD / USD", 1n, now - 200_000n]);
  // USDG sorts either side of the stock token depending on its address, so work out reserves by order.
  const stockIs0 = stock.toLowerCase() < USDG.toLowerCase();
  const pair = await chain.deploy("Fixtures", "MockV2Pair", stockIs0 ? [2n * 10n ** 18n, 500_000_000n] : [500_000_000n, 2n * 10n ** 18n]);
  await chain.send("Fixtures", "MockVenues", venues, "setPair", [stock, USDG, pair]);
  // sqrt(256e-12) = 1.6e-5, so one 18-decimal token is worth 256 units of a 6-decimal one.
  const sqrt = stockIs0 ? (Q96 * 16n) / 1_000_000n : (Q96 * 1_000_000n) / 16n;
  const pool = await chain.deploy("Fixtures", "MockV3Pool", [sqrt, 999n, 3000]);
  await chain.send("Fixtures", "MockToken", stock, "mint", [pool, 10n ** 18n]);
  await chain.send("MockUSDG", "MockUSDG", USDG, "mint", [pool, 700_000_000n]);
  await chain.send("Fixtures", "MockVenues", venues, "setPool", [stock, USDG, 3000, pool]);
  const emptyPool = await chain.deploy("Fixtures", "MockV3Pool", [Q96 * 1_000_000n, 0n, 10_000]);
  await chain.send("Fixtures", "MockVenues", venues, "setPool", [stock, USDG, 10_000, emptyPool]);
  await chain.send("Fixtures", "MockVenues", venues, "setV4Price", [v4PoolId(zeroAddress, USDG, 500, 10), (Q96 * 50n) / 1_000_000n]);

  const aero = await chain.deploy("Fixtures", "MockAeroFactory", []);
  await chain.send("Fixtures", "MockAeroFactory", aero, "set", [stock, USDG, 50, await chain.deploy("Fixtures", "MockAeroPool", [sqrt])]);
  await chain.send("Fixtures", "MockAeroFactory", aero, "set", [stock, USDG, 0, pair]);
  const ramsesV3 = await chain.deploy("Fixtures", "MockAeroFactory", []);
  await chain.send("Fixtures", "MockAeroFactory", ramsesV3, "set", [stock, USDG, 1, await chain.deploy("Fixtures", "MockV3Pool", [sqrt, 5n, 900])]);
  const ramsesPairs = await chain.deploy("Fixtures", "MockRamsesPairFactory", []);
  await chain.send("Fixtures", "MockRamsesPairFactory", ramsesPairs, "set", [pair]);
  // Price 256 again, held in both token orders, plus an empty pool.
  const dlmm = await chain.deploy("Fixtures", "MockDlmmFactory", []);
  const Q128 = 2n ** 128n;
  const [perToken, perUsdg] = [(Q128 * 256n) / 10n ** 12n, (Q128 * 10n ** 12n) / 256n];
  await chain.send("Fixtures", "MockDlmmFactory", dlmm, "add", [10, await chain.deploy("Fixtures", "MockDlmmPool", [stock, perToken, 10n ** 18n, 5_000_000n])]);
  await chain.send("Fixtures", "MockDlmmFactory", dlmm, "add", [25, await chain.deploy("Fixtures", "MockDlmmPool", [USDG, perUsdg, 6_000_000n, 0n])]);
  await chain.send("Fixtures", "MockDlmmFactory", dlmm, "add", [1, await chain.deploy("Fixtures", "MockDlmmPool", [stock, perToken, 0n, 0n])]);
  return {
    stock, weth,
    env: {
      WETH_ADDRESS: weth, UNISWAP_V2_FACTORY: venues, UNISWAP_V3_FACTORY: venues, UNISWAP_V4_STATE_VIEW: venues,
      AERO_SLIPSTREAM_FACTORY: aero, AERO_VOLATILE_FACTORY: aero, RAMSES_V3_FACTORY: ramsesV3, RAMSES_PAIR_FACTORY: ramsesPairs, RAMSES_DLMM_FACTORY: dlmm,
      EQUITY_LISTINGS: JSON.stringify({ AAPL: { token: stock, feed }, OLD: { token: old, feed: staleFeed }, PAUSED: { token: paused, feed: pausedFeed }, WRONG: { token: stock, feed }, EMPTY: { token: stock, feed: accounts.payer.address } }),
    },
  };
}

/** Signs a payment as a client of CANON should. `seconds` shortens its validity. */
export async function signPayment(terms: PaymentTerms, payer: LocalAccount = accounts.payer, seconds?: number): Promise<{ payload: any; retrievalNonce: Hex }> {
  const signing = seconds ? { ...terms, accepts: terms.accepts.map((a) => ({ ...a, maxTimeoutSeconds: seconds })) } : terms;
  const { payload, retrievalNonce } = await createCanonPayment(signing, payer as never, { chainId: 4663, asset: USDG, maxAmount: 10n ** 9n, payTo: terms.accepts[0]!.payTo as Hex });
  return { payload: { ...payload, accepted: terms.accepts[0] }, retrievalNonce };
}

/** With this set, every API in the tests runs on a real Postgres server instead of SQLite. */
export const POSTGRES = process.env.TEST_POSTGRES_URL;

export async function onPostgres<T>(work: (client: pg.Client) => Promise<T>, database?: string): Promise<T> {
  const url = new URL(POSTGRES as string);
  if (database) url.pathname = database;
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** The Postgres database that stands in for an SQLite one. The same file name gives the same database. */
export async function postgresFor(url: string): Promise<{ url: string; name: string }> {
  const name = `canon_test_${createHash("md5").update(url.startsWith("file:") ? url : randomUUID()).digest("hex")}`;
  await onPostgres(async (client) => {
    if (!(await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount) await client.query(`CREATE DATABASE ${name}`);
  });
  const target = new URL(POSTGRES as string);
  target.pathname = name;
  return { url: target.href, name };
}

export async function startApi(env: Record<string, string>, logStream?: { write(line: string): void }) {
  const wanted = env.DATABASE_URL ?? ":memory:";
  const database = POSTGRES && !wanted.startsWith("postgres") ? await postgresFor(wanted) : null;
  const config = loadConfig({ NODE_ENV: "test", LOG_LEVEL: "silent", ORACLE_PRIVATE_KEY: key(2), PUBLIC_API_URL: "http://canon.test", X402_CONFIRMATIONS: "1", ...env, DATABASE_URL: database?.url ?? wanted });
  const store = await openStore(config.env.DATABASE_URL);
  const { app, service } = await buildApp(config, store, logStream);
  const url = await app.listen({ host: "127.0.0.1", port: Number(env.PORT ?? 0) });
  return {
    app, service, store, url, config,
    close: async () => {
      await app.close();
      if (database && wanted === ":memory:") await onPostgres((client) => client.query(`DROP DATABASE ${database.name}`));
    },
  };
}
export type Api = Awaited<ReturnType<typeof startApi>>;
