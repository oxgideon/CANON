import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWalletClient, http, parseSignature, parseTransaction } from "viem";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { type Api, type Chain, USDG, accounts, key, startApi, startChain } from "../harness.js";
import { PRICE, type Payment, authorize, send, sleep, vaultBalance } from "./client.js";
import { type RpcCall, rpcProxy } from "./rpc-proxy.js";

// M13: settlements from CANON's own gas wallet, when they arrive together, are interrupted, or get stuck.
let chain: Chain;
let env: Record<string, string>;
const files: string[] = [];
const database = () => {
  files.push(join(tmpdir(), `canon-${randomUUID()}.db`));
  return `file:${files.at(-1)}`;
};
beforeAll(async () => {
  chain = await startChain();
  env = { RPC_URL: chain.rpcUrl, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_PRIVATE_KEY: key(4), TIER_RATE_LIMITS: "9000,9000,9000,9000" };
}, 60_000);
afterEach(() => blocks("at once"));
afterAll(() => {
  chain?.stop();
  for (const file of files) for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
});

const gasNonce = () => chain.test.getTransactionCount({ address: accounts.facilitator.address });
async function blocks(when: "at once" | "every second" | "never") {
  await chain.test.setIntervalMining({ interval: when === "every second" ? 1 : 0 });
  await chain.test.setAutomine(when === "at once");
}
const authorizations = (api: Api, count: number) => Promise.all(Array.from({ length: count }, () => authorize(api)));
/** Repeats a request, as a client should, until it has an answer. */
async function collect(api: Api, p: Payment, seconds = 25) {
  for (const deadline = Date.now() + seconds * 1000; ; await sleep(500)) {
    const answer = await send(api, p.headers).catch(() => null);
    if ((answer && ![502, 503, 409].includes(answer.status)) || Date.now() > deadline) return answer;
  }
}
const isSend = ({ method }: RpcCall) => method === "eth_sendRawTransaction";
const nonceOf = ({ params }: RpcCall) => parseTransaction(params[0]).nonce;

it("settles payments that arrive together at two instances, each once and with one transaction", async () => {
  const DATABASE_URL = database();
  const [a, b] = [await startApi({ ...env, DATABASE_URL }), await startApi({ ...env, DATABASE_URL })];
  try {
    const payments = await authorizations(a, 16);
    const [before, nonce] = [await vaultBalance(chain), await gasNonce()];
    await blocks("every second");
    const answers = await Promise.all(payments.map((p, i) => collect(i % 2 ? a : b, p)));
    expect(answers.map((r) => r?.status)).toEqual(Array(16).fill(200));
    expect((await vaultBalance(chain)) - before).toBe(16n * PRICE);
    expect((await gasNonce()) - nonce).toBe(16);
  } finally {
    await a.close();
    await b.close();
  }
}, 60_000);

it("sends the same bytes after a crash that came before or after sending", async () => {
  const DATABASE_URL = database();
  let lost = 0;
  const proxy = await rpcProxy(chain.rpcUrl, (call) => (!isSend(call) ? "pass" : lost++ % 2 ? "after" : "drop"));
  const first = await startApi({ ...env, RPC_URL: proxy.url, DATABASE_URL });
  const payments = await authorizations(first, 6);
  const [before, nonce] = [await vaultBalance(chain), await gasNonce()];
  await blocks("never");
  // Nobody hears back from these: the process ends while they wait.
  const waiting = payments.map((p) => send(first, p.headers).catch(() => null));
  await expect.poll(() => new Set(proxy.calls.filter(isSend).map((c) => c.params[0])).size, { timeout: 10_000 }).toBe(6);
  const signed = new Set(proxy.calls.filter(isSend).map((c) => c.params[0]));
  first.app.server.closeAllConnections();
  await Promise.all([first.close(), ...waiting]);

  const clean = await rpcProxy(chain.rpcUrl);
  const second = await startApi({ ...env, RPC_URL: clean.url, DATABASE_URL });
  try {
    await expect.poll(() => clean.calls.filter(isSend).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(6);
    await blocks("every second");
    const answers = await Promise.all(payments.map((p) => collect(second, p)));
    expect(answers.map((r) => r?.status)).toEqual(Array(6).fill(200));
    for (const call of clean.calls.filter(isSend)) expect(signed).toContain(call.params[0]);
    expect((await vaultBalance(chain)) - before).toBe(6n * PRICE);
    expect((await gasNonce()) - nonce).toBe(6);
  } finally {
    await second.close();
    proxy.close();
    clean.close();
  }
}, 60_000);

it("replaces a transaction whose fee has become too low, at the same nonce", async () => {
  const proxy = await rpcProxy(chain.rpcUrl);
  const api = await startApi({ ...env, RPC_URL: proxy.url });
  try {
    const payments = await authorizations(api, 3);
    const [before, nonce] = [await vaultBalance(chain), await gasNonce()];
    await blocks("never");
    const answers = payments.map((p) => collect(api, p, 45));
    await expect.poll(() => new Set(proxy.calls.filter(isSend).map((c) => c.params[0])).size, { timeout: 10_000 }).toBe(3);
    const fee = Math.max(...proxy.calls.filter(isSend).map((c) => Number(parseTransaction(c.params[0]).maxFeePerGas)));
    await chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas: BigInt(fee) * 2n });
    await chain.test.mine({ blocks: 1 });
    expect(await gasNonce()).toBe(nonce);
    await blocks("every second");
    expect((await Promise.all(answers)).map((r) => r?.status)).toEqual([200, 200, 200]);
    expect((await vaultBalance(chain)) - before).toBe(3n * PRICE);
    expect((await gasNonce()) - nonce).toBe(3);
    expect(new Set(proxy.calls.filter(isSend).map(nonceOf))).toEqual(new Set([nonce, nonce + 1, nonce + 2]));
  } finally {
    await api.close();
    proxy.close();
  }
}, 90_000);

it("waits for transactions that a restored database does not know", async () => {
  const api = await startApi(env);
  try {
    const p = await authorize(api);
    const before = await vaultBalance(chain);
    await blocks("never");
    // What the wallet had sent after the backup was made.
    const wallet = createWalletClient({ account: accounts.facilitator, chain: chain.test.chain, transport: http(chain.rpcUrl) });
    await wallet.sendTransaction({ to: accounts.facilitator.address, value: 0n });
    expect((await send(api, p.headers)).status).toBe(502);
    expect(await vaultBalance(chain)).toBe(before);
    await chain.test.mine({ blocks: 1 });
    await blocks("every second");
    expect((await collect(api, p))?.status).toBe(200);
    expect((await vaultBalance(chain)) - before).toBe(PRICE);
  } finally {
    await api.close();
  }
}, 60_000);

it("stops paying gas for a payer who cancels each payment while it is on its way", async () => {
  const api = await startApi(env);
  const domain = { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG } as const;
  const types = { CancelAuthorization: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }] } as const;
  try {
    const nonce = await gasNonce();
    const before = await vaultBalance(chain);
    for (let i = 0; i < 5; i++) {
      const p = await authorize(api);
      await blocks("never");
      const answer = send(api, p.headers);
      await sleep(1200);
      const message = { authorizer: accounts.payer.address, nonce: p.payload.payload.authorization.nonce };
      const { r, s, v } = parseSignature(await accounts.payer.signTypedData({ domain, types, primaryType: "CancelAuthorization", message }));
      // A higher tip puts the cancellation first.
      const wallet = createWalletClient({ account: accounts.stranger, chain: chain.test.chain, transport: http(chain.rpcUrl) });
      await wallet.writeContract({ address: USDG, abi: [{ type: "function", name: "cancelAuthorization", stateMutability: "nonpayable", inputs: ["address", "bytes32", "uint8", "bytes32", "bytes32"].map((type, n) => ({ type, name: `a${n}` })), outputs: [] }], functionName: "cancelAuthorization", args: [message.authorizer, message.nonce, Number(v), r, s], gas: 200_000n, maxPriorityFeePerGas: 50_000_000_000n, maxFeePerGas: 90_000_000_000n });
      await chain.test.mine({ blocks: 3 });
      await blocks("at once");
      expect((await answer).status).not.toBe(200);
    }
    expect((await gasNonce()) - nonce).toBe(3);
    expect(await vaultBalance(chain)).toBe(before);
  } finally {
    await api.close();
  }
}, 90_000);
