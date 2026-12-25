// Everything that a payment passes through, each on its own server: the API, its database, the witness and the chain.
import { type Api, accounts, key, startApi, startChain } from "../harness.js";
import { PRICE, type Payment, authorize, send, vaultBalance } from "../attacks/client.js";
import { USDG } from "../harness.js";
import type { OperatorList } from "@canon/core";
import type { Witness } from "../../src/witness.js";
import { Server, installWitness } from "./cluster.js";
import { spawnCli } from "./cli.js";
import * as operators from "./operators.js";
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

export async function createWorld({ standby = false } = {}) {
  const [chain, primary, witness] = await Promise.all([
    startChain(),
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
  const list = await operators.start((text, values, login) => witness.sql(text, values, login), { vaults: [chain.vault.toLowerCase() as `0x${string}`], refundWallet: refundWallet.toLowerCase() as `0x${string}` });
  const env: Record<string, string> = {
    RPC_URL: chain.rpcUrl, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_PRIVATE_KEY: key(4), TIER_RATE_LIMITS: "9000,9000,9000,9000",
    DATABASE_URL: primary.url(), WITNESS_DATABASE_URL: `postgres://api@127.0.0.1:${proxy.port}/postgres`, OPERATOR_LIST: operators.pinText(list), HISTORY_PRIVATE_KEY: operators.HISTORY_KEY,
  };
  const apis = new Set<Api>();
  const seen = new Map<string, { payment: Payment; bodies: Set<string>; statuses: string[] }>();
  const world = {
    chain, primary, witness, standby: second, proxy, env, seen, refundWallet, list,
    status: (api: Api) => (api.service.payments.decider as Witness).status,
    /** Starts an API and waits until it is ready to take payments, or `expected`. */
    async start(expected: RegExp = /^active$/, more: Record<string, string> = {}): Promise<Api> {
      const api = await startApi({ ...env, ...more });
      apis.add(api);
      await until(() => world.status(api), (s) => expected.test(s));
      return api;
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
    /** Knows only the answers and the chain. One payment buys one response, is charged once, and is never asked for twice. */
    async judge(): Promise<void> {
      let charged = 0n;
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
      const done = await putBack(world.witness.url, primary.url(), (await operators.newest(world.sql)) as OperatorList, resume);
      // Stands in for the 16 minutes that this really takes.
      await world.sql("UPDATE canon_witness.state SET min_valid_before = 0");
      return done;
    },
    async close(): Promise<void> {
      await Promise.all([...apis].map((api) => api.close().catch(() => {})));
      proxy.close();
      await Promise.all([primary.destroy(), witness.destroy()]);
      chain.stop();
    },
  };
  return world;
}
export type World = Awaited<ReturnType<typeof createWorld>>;
