/**
 * The local stack for people who are somewhere else: one address, with a password or as a public demo, on a chain that is not Robinhood Chain,
 * with keys that are made at every start. All data is test data, and is gone when it stops. See docs/STAGING.md.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Hex, parseUnits, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { startGateway } from "./staging-gateway.js";
import { KEEP_STATES, NEXT, STAGING_CHAIN_ID, WEB, fillIn, websiteEnv } from "./staging-website.js";

const FORBIDDEN = [4663, 46630]; // Robinhood Chain and its public testnet
const HEARTBEAT_MS = 30_000;

const fail = (why: string): never => {
  console.error(why);
  process.exit(1);
};
const url = (process.env.STAGING_URL || "http://localhost:8080").replace(/\/$/, "");
if (!URL.canParse(url) || new URL(url).origin !== url) fail("STAGING_URL must be an address without a path, like https://staging.example.com");
const { protocol, hostname } = new URL(url);
const withAgents = process.env.STAGING_DEMO_AGENTS === "true";
const isLocal = ["localhost", "127.0.0.1"].includes(hostname);
const password = process.env.STAGING_PASSWORD || null;
const access = process.env.STAGING_ACCESS || "password";
if (access !== "password" && access !== "public") throw fail("STAGING_ACCESS must be password or public");
const host = process.env.STAGING_HOST || "127.0.0.1";
const [port, apiPort, webPort] = [process.env.STAGING_PORT || 8080, process.env.STAGING_API_PORT || 4100, process.env.STAGING_WEB_PORT || 3100].map(Number) as [number, number, number];
if ([port, apiPort, webPort].some((p) => !Number.isInteger(p) || p < 1 || p > 65_535)) fail("STAGING_PORT, STAGING_API_PORT and STAGING_WEB_PORT must be ports");
if (!isLocal && protocol !== "https:") fail("STAGING_URL must start with https:// unless it is localhost, because the password would be readable on the way");
if ((!isLocal || host !== "127.0.0.1" || access === "public") && (password?.length ?? 0) < 12) fail("Set STAGING_PASSWORD, with at least 12 characters, before others can reach this");

// Before anything else is loaded: the chain ID, and keys that nobody can guess.
process.env.LOCAL_CHAIN_ID = String(STAGING_CHAIN_ID);
process.env.LOCAL_KEY_SEED = randomBytes(32).toString("hex");
// First of all, so that whoever wakes it up sees that it is starting, and not an error.
const gateway = await startGateway({ host, port, password, access });
const { USDG, deployMarket, key } = await import("./harness.js");
const { HAS_CLUSTERS } = await import("./witness/cluster.js");
const { FREE_KEY } = await import("./witness/keepers.js");
const { pinText } = await import("./witness/operators.js");
const { createWorld } = await import("./witness/world.js");
if (!HAS_CLUSTERS) fail("This needs the programs of a Postgres server. Install Postgres 16, or set PG_BIN to the folder with initdb");

const world = await createWorld({ keepers: true, keepStates: KEEP_STATES });
const { chain } = world;
const children = new Set<ChildProcess>();
let stopping = false;
const stop = async (code = 0) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  await gateway.close();
  await world.close();
  process.exit(code);
};
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());

try {
  // Asked of the chain itself, and not taken from the settings.
  const running = await chain.test.getChainId();
  if (running !== STAGING_CHAIN_ID || FORBIDDEN.includes(running)) throw new Error(`The chain says that its ID is ${running}, and it must be ${STAGING_CHAIN_ID}`);

  const market = await deployMarket(chain);
  // It pays for what is bought on the website. Its key stays in this process, and only the gateway signs with it.
  const wallet = privateKeyToAccount(generatePrivateKey());
  await chain.send("MockUSDG", "MockUSDG", USDG, "mint", [wallet.address, 1_000_000_000n]);
  // For the website. Every visitor can read this key. Its address has nothing, and all it can do is ask the gateway for a payment.
  const ticketKey = generatePrivateKey();

  const { feed } = (JSON.parse(market.env.EQUITY_LISTINGS) as { AAPL: { feed: Hex } }).AAPL;
  // A chain on which nobody does anything makes no blocks, and its data would look old. `updatedAt` is the third value of MockFeed.
  const beat = async () => {
    await chain.test.setStorageAt({ address: feed, index: 2, value: toHex(Math.floor(Date.now() / 1000), { size: 32 }) });
    await chain.test.mine({ blocks: 1 });
  };
  await beat();
  setInterval(() => void beat().catch((error: Error) => !stopping && console.error(`heartbeat: ${error.message}`)), HEARTBEAT_MS).unref();

  await world.start(/^active$/, {
    ...market.env, PORT: String(apiPort), LOG_LEVEL: "warn", PUBLIC_API_URL: `${url}/api`, CORS_ORIGINS: url, REGISTRY_ADDRESS: chain.registry, STAKING_ADDRESS: chain.staking, CHECKPOINT_INTERVAL_SECONDS: "15",
    // The gateway says who a visitor is, so that the API's limits for one caller are not for all of them together.
    ...(access === "public" && { TRUST_PROXY_HOPS: "1" }),
  });

  const { register } = world.list.terms;
  if (!register) throw new Error("The list of operators names no public register");
  const agents = {
    CANON_CHAIN_ID: String(running), CANON_API_URL: `http://127.0.0.1:${apiPort}`, CANON_RPC_URL: chain.rpcUrl, CANON_SIGNER: privateKeyToAccount(FREE_KEY).address,
    CANON_OPERATOR_LIST: pinText(world.list), CANON_VAULT: chain.vault, AGENT_PRIVATE_KEY: key(3), TREASURY_ADDRESS: chain.vault,
  };
  const agentFile = join(tmpdir(), "canon-staging-agents.env");
  writeFileSync(agentFile, Object.entries(agents).map(([name, value]) => `${name}=${value}\n`).join(""), { mode: 0o600 });

  // The website's settings. All of them can be read by every visitor, the ticket included.
  const site = {
    NEXT_PUBLIC_CANON_SIGNER: agents.CANON_SIGNER, NEXT_PUBLIC_OPERATOR_LIST: agents.CANON_OPERATOR_LIST,
    NEXT_PUBLIC_CANON_VAULT: chain.vault, NEXT_PUBLIC_TEST_WALLET_KEY: ticketKey, NEXT_PUBLIC_TEST_TOKEN: market.stock,
  };
  // For the same website on another host, which passes /api and /rpc on to here. Without the password, which is a secret.
  const siteFile = join(tmpdir(), "canon-staging-website.env");
  writeFileSync(siteFile, Object.entries({ NEXT_PUBLIC_API_URL: "/api", NEXT_PUBLIC_RPC_URL: "/rpc", NEXT_PUBLIC_CHAIN_ID: String(running), ...site, BACKEND_URL: url }).map(([name, value]) => `${name}=${value}\n`).join(""), { mode: 0o600 });

  const run = (cwd: string, args: string[], env: NodeJS.ProcessEnv) => {
    const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "inherit", "inherit"], env });
    children.add(child);
    return child;
  };
  const next = (...args: string[]) => run(WEB, [NEXT, ...args], websiteEnv(url, site));
  // The addresses and keys are new, and the website has them fixed when it is built.
  if (process.env.STAGING_WEBSITE) fillIn(process.env.STAGING_WEBSITE, join(WEB, ".next"), url, site);
  else {
    const built = await new Promise<number | null>((resolve) => next("build").once("exit", resolve));
    if (stopping) await new Promise(() => {});
    if (built !== 0) throw new Error("The website could not be built");
  }
  next("start", "-H", "127.0.0.1", "-p", String(webPort)).once("exit", (code) => !stopping && (console.error(`The website stopped with code ${code}`), void stop(1)));
  for (let i = 0; !(await fetch(`http://127.0.0.1:${webPort}/`).then((r) => r.ok, () => false)); i++) {
    if (i > 100) throw new Error("The website did not start");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  gateway.open({
    web: `http://127.0.0.1:${webPort}`, api: `http://127.0.0.1:${apiPort}`, rpc: chain.rpcUrl, contracts: { register: register.contract, token: USDG },
    wallet: { ticket: privateKeyToAccount(ticketKey).address, payer: wallet, chainId: running, asset: USDG, vault: chain.vault, most: parseUnits("0.05", 6) },
  });

  console.log(`
KYRO staging: TEST DATA on chain ${running}, which is not Robinhood Chain (4663).

  Open      ${url}${access === "public" ? "   (PUBLIC: no password for the website and what its pages need)" : password ? "   (any user name, and STAGING_PASSWORD)" : ""}
  API       ${url}/api
  RPC       ${url}/rpc   (reading, and signed transactions only)
  Listens   ${host}:${port}

${withAgents ? "Both demo agents run now, once. To run them again, start again." : `Run both demo agents, on this machine:

  env $(cat ${agentFile}) pnpm demo`}

Settings for the website on another host, new at every start. BACKEND_PASSWORD is not among them: it is STAGING_PASSWORD.

  ${siteFile}
`);

  // Without pnpm and tsx around them, which take more memory than the agents do. One of them failing is no reason to stop the rest.
  if (withAgents) for (const name of ["market-sentinel", "treasury-auditor"]) {
    const agent = run(fileURLToPath(new URL("../../../packages/demo-agents/", import.meta.url)), ["--import", "tsx", `src/${name}.ts`], { PATH: process.env.PATH, HOME: process.env.HOME, ...agents });
    const code = await new Promise<number | null>((resolve) => agent.once("exit", resolve));
    children.delete(agent);
    if (stopping) break;
    if (code !== 0) console.error(`The demo agent ${name} stopped with code ${code}`);
  }
} catch (error) {
  console.error((error as Error).message);
  await stop(1);
}
