// Everything that a payment passes through, each on its own server: the API, its database, the witness and the chain.
import type { AddressInfo } from "node:net";
import { createChain, usdgCode } from "@canon/core";
import { type Api, LOCAL_CHAIN_ID, accounts, key, startApi, startChain } from "../harness.js";
import { Checker, type Options } from "../../../checker/src/checker.js";
import { createCheckerServer } from "../../../checker/src/server.js";
import { loadConfig } from "../../src/config.js";
import { PRICE, type Payment, authorize, send, vaultBalance } from "../attacks/client.js";
import { USDG } from "../harness.js";
import type { OperatorList } from "@canon/core";
import { type Witness, localSigner } from "../../src/witness.js";
import { Server, installWitness } from "./cluster.js";
import { spawnCli } from "./cli.js";
import * as operators from "./operators.js";
import { FREE_KEY, type Keepers, createKeepers, deployRegister } from "./keepers.js";
import { startProxy } from "./proxy.js";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The process stops just before it registers this one payment. What the API does by itself meanwhile goes on. */
export function stopBeforeRegistering(api: Api, key: string): void {
  const { decider } = api.service.payments;
  const register = decider.register.bind(decider);
  decider.register = async (payment, isNew) => {
    if (payment.key !== key) return register(payment, isNew);
    decider.register = register;
    throw new Error("the process stopped");
  };
}
export async function until<T>(read: () => Promise<T> | T, good: (value: T) => boolean, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const value = await read();
    if (good(value)) return value;
    if (Date.now() > end) throw new Error(`waited too long, and it is still ${JSON.stringify(value)}`);
  }
}

/** Through the real commands, as two people. */
export async function putBack(witness: (login: string) => string, primary: string, list: OperatorList, resume = true): Promise<string> {
  const run = async (who: string, ...args: string[]) => {
    const { code, output } = await spawnCli("witness", args, { WITNESS_OPERATOR_URL: witness(who), DATABASE_URL: primary, ...operators.operatorEnv(who, list) });
    if (code) throw new Error(output);
    return output;
  };
  const agree = async (action: string) => run("bob", "approve", /approve (\d+)/.exec(await run("alice", action))![1] as string);
  await run("alice", "freeze");
  const done = await agree("import");
  if (resume) await agree("resume");
  return done;
}

export async function createWorld({ standby = false, keepers: withKeepers = false, keepStates }: { standby?: boolean; keepers?: boolean; keepStates?: number } = {}) {
  const [chain, primary, witness] = await Promise.all([
    startChain(undefined, keepStates),
    Server.create(),
    Server.create(standby ? ["synchronous_standby_names=*"] : []).catch((e) => Promise.reject(e)),
  ]);
  // With a standby configured and none running, nothing can be committed. So it starts before the first change.
  let second: Server | null = null;
  if (standby) {
    second = await witness.clone("standby", { standby: true, settings: witness.settings });
    await second.start();
  }
  await installWitness(witness, standby);
  const proxy = await startProxy(witness.port);
  const owners = [accounts.deployer, accounts.oracle, accounts.stranger].map((o) => o.address);
  const refundWallet = await chain.deploy("Fixtures", "MockMultisig", [owners, 2n]);
  const list = await operators.start((text, values, login) => witness.sql(text, values, login), { vaults: [chain.vault.toLowerCase() as `0x${string}`], refundWallet: refundWallet.toLowerCase() as `0x${string}`, ...(withKeepers && { register: await deployRegister(chain) }) });
  const keepers: Keepers | null = withKeepers ? await createKeepers(chain, list) : null;
  const checkerProxy = await startProxy(witness.port);
  const TOKEN = "test-token-of-the-checker-0123456789";
  const chainAt = (rpcUrl: string) => createChain({ ...loadConfig({}).chain, chainId: LOCAL_CHAIN_ID, rpcUrl });
  const code = await usdgCode(chainAt(chain.rpcUrl).client, USDG);
  const heard: { level: string; about: any; message: string }[] = [];
  const say = (level: string) => (about: object, message: string) => void heard.push({ level, about, message });
  let port = 0;
  /** The real checker, with a login, a key and two providers of its own, behind its own HTTP server. */
  const startChecker = async (more: Partial<Options> = {}) => {
    const checker = new Checker({
      witnessUrl: `postgres://checker@127.0.0.1:${checkerProxy.port}/postgres`, pin: operators.pinOf(list), signer: localSigner(operators.checkerKey), chains: [chainAt(chain.rpcUrl), chainAt(chain.rpcUrl.replace("127.0.0.1", "localhost"))],
      responseSigner: accounts.oracle.address.toLowerCase() as `0x${string}`, confirmations: 1, production: false, log: { info: say("info"), warn: say("warn"), error: say("error") }, code, pace: { beat: 400, work: 400, retry: 400, compare: 400 }, keepers: keepers && keepers.clients, ...more,
    });
    const server = createCheckerServer(checker, TOKEN);
    // Always at the same address, so that an API which runs already finds the next one.
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    checker.start();
    return {
      checker, heard, url: `http://127.0.0.1:${port}`,
      stop: async () => {
        server.close();
        server.closeAllConnections();
        await checker.close();
      },
    };
  };
  let checking: Awaited<ReturnType<typeof startChecker>> | null = await startChecker();
  const env: Record<string, string> = {
    CHECKER_URL: checking.url, CHECKER_TOKEN: TOKEN,
    RPC_URL: chain.rpcUrl, CHAIN_ID: String(LOCAL_CHAIN_ID), X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_PRIVATE_KEY: key(4), TIER_RATE_LIMITS: "9000,9000,9000,9000",
    ...(keepers && { KEEPER_URLS: keepers.urls.join(), FREE_SIGNER_PRIVATE_KEY: FREE_KEY }),
    DATABASE_URL: primary.url(), WITNESS_DATABASE_URL: `postgres://api@127.0.0.1:${proxy.port}/postgres`, OPERATOR_LIST: operators.pinText(list), HISTORY_PRIVATE_KEY: operators.HISTORY_KEY,
  };
  const apis = new Set<Api>();
  const seen = new Map<string, { payment: Payment; bodies: Set<string>; statuses: string[] }>();
  const world = {
    code, checkerProxy, heard,
    get keepers(): Keepers {
      if (!keepers) throw new Error("this world has no keepers");
      return keepers;
    },
    get checker() {
      return checking;
    },
    async stopChecker(): Promise<void> {
      await checking?.stop();
      checking = null;
    },
    /** Another process, that knows only what the witness has. */
    async restartChecker(more: Partial<Options> = {}): Promise<void> {
      await checking?.stop();
      checking = await startChecker(more);
      // Before the first API has opened a new witness, there is nothing yet for a checker to work with.
      await until(() => checking!.checker.status, (s) => s === "active" || /was restored or was promoted/.test(s));
    },
    chain, primary, witness, standby: second, proxy, env, seen, refundWallet, list,
    status: (api: Api) => (api.service.payments.decider as Witness).status,
    /** Starts an API and waits until it is ready to take payments, or `expected`. */
    async start(expected: RegExp = /^active$/, more: Record<string, string> = {}): Promise<Api> {
      const api = await startApi({ ...env, ...more });
      apis.add(api);
      await until(() => world.status(api), (s) => expected.test(s));
      // Nobody is charged before the checker is there.
      if (checking && expected.test("active")) await world.ready(api);
      return api;
    },
    async ready(api: Api): Promise<void> {
      await checking?.checker.beat();
      // A witness that was brought back from the past stops the checker for good. A test about what comes after that needs a new one.
      if (checking?.checker.status.startsWith("stopped")) await world.restartChecker();
      await until(() => checking?.checker.status, (s) => s === "active");
      await until(() => api.service.payments.decider.ready().then(() => "ready", (error: Error) => error.message), (s) => s === "ready");
    },
    async stop(api: Api): Promise<void> {
      apis.delete(api);
      await api.close();
      // Leases have tests of their own. Here nobody has to wait for one.
      await world.sql("UPDATE canon_witness.state SET lease_until = '-infinity'").catch(() => {});
    },
    /** After a failed test, so that the next one starts afresh. */
    stopAll: async () => void (await Promise.all([...apis].map((api) => world.stop(api)))),
    /** Asks for a response, and remembers what was answered, for the judge. */
    async ask(api: { url: string }, p: Payment) {
      const answer = await send(api, p.headers);
      const entry = seen.get(p.key) ?? { payment: p, bodies: new Set(), statuses: [] };
      seen.set(p.key, entry);
      if (answer.status === 200) entry.bodies.add(answer.text);
      entry.statuses.push(answer.status === 200 ? "200" : `${answer.status} ${answer.body.error?.code ?? "PAYMENT_REQUIRED"}`);
      return answer;
    },
    pay: (api: { url: string }) => authorize(api),
    isSpent: ({ payload }: Payment) => chain.read("MockUSDG", "MockUSDG", USDG, "authorizationState", [accounts.payer.address, payload.payload.authorization.nonce]) as Promise<boolean>,
    /** Knows only the answers and the chain. One payment buys one response, is charged once, and is never asked for twice. `direct` came in past the API. */
    async judge(direct = 0n): Promise<void> {
      let charged = direct;
      for (const { payment, bodies, statuses } of seen.values()) {
        const spent = await world.isSpent(payment);
        if (spent) charged += PRICE;
        if (bodies.size > 1) throw new Error(`one payment bought ${bodies.size} different responses: ${statuses}`);
        if (bodies.size && !spent) throw new Error(`a response was delivered without a charge: ${statuses}`);
      }
      const balance = await vaultBalance(chain);
      if (balance !== charged) throw new Error(`the vault holds ${balance}, and ${charged} was agreed to`);
    },
    current: () => (proxy.target === witness.port ? witness : (second as Server)),
    sql: <T = Record<string, unknown>>(text: string, values: unknown[] = [], login?: string) => world.current().sql<T>(text, values, login),
    /** What two people do after they have looked. */
    confirm: async (action = "confirm", target = ""): Promise<void> => void (await operators.agree(world.sql, action, target)),
    /** What operators do after records were lost: stop, put back what the primary database knows, look, and go on. */
    async putBack({ resume = true } = {}): Promise<string> {
      // The history that it knew is gone, so it stopped for good. What it reads next was checked by two operators.
      await world.stopChecker();
      const done = await putBack(world.witness.url, primary.url(), (await operators.newest(world.sql)) as OperatorList, resume);
      // Stands in for the 16 minutes that this really takes.
      await world.sql("UPDATE canon_witness.state SET min_valid_before = 0");
      if (resume) await world.restartChecker();
      return done;
    },
    async close(): Promise<void> {
      await Promise.all([...apis].map((api) => api.close().catch(() => {})));
      await checking?.stop();
      await keepers?.close();
      proxy.close();
      checkerProxy.close();
      await Promise.all([primary.destroy(), witness.destroy()]);
      chain.stop();
    },
  };
  return world;
}
export type World = Awaited<ReturnType<typeof createWorld>>;
