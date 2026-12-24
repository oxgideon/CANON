import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { type Abi, type Address, type Hex, createTestClient, createWalletClient, getAddress, http, publicActions, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openStore } from "../src/db/store.js";

// Local-only keys, generated from the numbers 1 to 6. They must never hold real funds.
export const key = (n: number): Hex => toHex(n, { size: 32 });
export const accounts = {
  deployer: privateKeyToAccount(key(1)), oracle: privateKeyToAccount(key(2)), payer: privateKeyToAccount(key(3)),
  facilitator: privateKeyToAccount(key(4)), committer: privateKeyToAccount(key(5)), stranger: privateKeyToAccount(key(6)),
};
export const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";

const artifact = (file: string, name = file) =>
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

/** Starts a local chain with Robinhood Chain's id and a mock USDG at its real address, then deploys CANON's contracts. */
export async function startChain() {
  const port = await freePort();
  const bin = fileURLToPath(new URL("../node_modules/@foundry-rs/anvil/bin.mjs", import.meta.url));
  const anvil = spawn(process.execPath, [bin, "--chain-id", "4663", "--port", String(port), "--silent"], { stdio: "ignore", detached: true });
  const rpcUrl = `http://127.0.0.1:${port}`;
  const chain = { id: 4663, name: "local", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } };
  const test = createTestClient({ mode: "anvil", chain, transport: http(rpcUrl, { retryCount: 0 }) }).extend(publicActions);
  for (let i = 0; ; i++) {
    try {
      await test.getChainId();
      break;
    } catch (error) {
      if (i > 100) throw error;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  for (const account of Object.values(accounts)) await test.setBalance({ address: account.address, value: 10n ** 20n });
  const wallet = createWalletClient({ account: accounts.deployer, chain, transport: http(rpcUrl) });
  const deploy = async (file: string, name: string, args: unknown[]): Promise<Address> => {
    const { abi, bytecode } = artifact(file, name);
    const hash = await wallet.deployContract({ abi, bytecode: bytecode.object, args });
    return getAddress((await test.waitForTransactionReceipt({ hash })).contractAddress as Address);
  };
  const send = async (file: string, name: string, address: Address, functionName: string, args: unknown[], from = accounts.deployer) => {
    const hash = await createWalletClient({ account: from, chain, transport: http(rpcUrl) }).writeContract({ address, abi: artifact(file, name).abi, functionName, args });
    return test.waitForTransactionReceipt({ hash });
  };
  const read = (file: string, name: string, address: Address, functionName: string, args: unknown[] = []) =>
    test.readContract({ address, abi: artifact(file, name).abi, functionName, args });

  await test.setCode({ address: USDG, bytecode: artifact("MockUSDG").deployedBytecode.object });
  await send("MockUSDG", "MockUSDG", USDG, "mint", [accounts.payer.address, 1_000_000_000n]);
  const vault = await deploy("CanonFeeVault", "CanonFeeVault", [accounts.deployer.address, USDG, [{ recipient: accounts.stranger.address, bps: 10_000 }]]);
  const registry = await deploy("CanonRegistry", "CanonRegistry", [accounts.deployer.address, accounts.oracle.address, accounts.committer.address]);
  const stakeToken = await deploy("Fixtures", "MockToken", ["STAKE", 18]);
  const staking = await deploy("CanonStaking", "CanonStaking", [accounts.deployer.address, stakeToken, [100n, 1000n, 10_000n], 0n]);
  return {
    rpcUrl, test, deploy, send, read, vault, registry, staking, stakeToken,
    stop: () => {
      // anvil's npm launcher starts the real binary as a child, so end the whole group.
      if (anvil.pid) process.kill(-anvil.pid, "SIGKILL");
    },
  };
}
export type Chain = Awaited<ReturnType<typeof startChain>>;

export async function startApi(env: Record<string, string>) {
  const config = loadConfig({ NODE_ENV: "test", LOG_LEVEL: "silent", DATABASE_URL: ":memory:", ORACLE_PRIVATE_KEY: key(2), PUBLIC_API_URL: "http://canon.test", ...env });
  const store = await openStore(config.env.DATABASE_URL);
  const { app, service } = await buildApp(config, store);
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, service, store, url, close: () => app.close() };
}
export type Api = Awaited<ReturnType<typeof startApi>>;
