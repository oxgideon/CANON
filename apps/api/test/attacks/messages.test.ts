import { randomNonce } from "@canon/core";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { startFacilitator } from "../facilitator.js";
import { type Api, type Chain, USDG, accounts, key, startApi, startChain } from "../harness.js";
import { lies, truth } from "./claims.js";
import { type Payment, WALLET, authorize, present, submitDirectly, vaultBalance } from "./client.js";
import { rpcProxy } from "./rpc-proxy.js";

// M-2a of the phase 2 review: errors said "not charged" without looking, also right after a charge. Here one payment is
// brought into every state there is, everything that can fail does, and each message is held against the chain.
let chain: Chain;
let facilitator: Awaited<ReturnType<typeof startFacilitator>>;
let rpc: Awaited<ReturnType<typeof rpcProxy>>;
let env: Record<string, string>;
let api: Api;
beforeAll(async () => {
  chain = await startChain();
  [facilitator, rpc] = await Promise.all([startFacilitator(chain.rpcUrl, key(4), "t"), rpcProxy(chain.rpcUrl)]);
  env = { RPC_URL: rpc.url, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_URL: facilitator.url, X402_FACILITATOR_TOKEN: "t", TIER_RATE_LIMITS: "9000,9000,9000,9000", MAX_CONCURRENT_READS: "1", READ_QUEUE_SIZE: "0" };
  api = await startApi(env);
}, 60_000);
afterEach(() => {
  vi.restoreAllMocks();
  rpc.judge = () => "pass";
});
afterAll(async () => {
  await api?.close();
  facilitator?.close();
  rpc?.close();
  chain?.stop();
});

interface Answer { status: number; body: any }
const get = async (headers: Record<string, string>, url = WALLET, on = api, remoteAddress = "127.0.0.1"): Promise<Answer> => {
  const response = await on.app.inject({ url, headers, remoteAddress });
  return { status: response.statusCode, body: response.json() };
};
/** The same call over MCP. Its status is made up, because every tool result is a 200. */
async function tool(p: Payment, args: object = { address: USDG }, secret: string | null = p.headers["x-canon-retrieval-nonce"]!, on = api): Promise<Answer> {
  const _meta = { "x402/payment": p.payload, ...(secret && { "canon/retrieval-nonce": secret }) };
  const { result } = (await on.app.inject({ method: "POST", url: "/mcp", headers: { accept: "application/json, text/event-stream" }, payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "canon_wallet_state", arguments: args, _meta } } })).json();
  if (!result.isError) return { status: 200, body: result.structuredContent };
  const text = result.content[0].text as string;
  const body = text.startsWith("{") ? JSON.parse(text) : { error: { code: "SDK", message: text } };
  return { status: result.structuredContent?.x402Version ? 402 : 500, body };
}
const row = (p: Payment) => api.store.findPayment({ authorizationKey: p.key });
const change = (p: Payment, set: object) => (api.store.db as any).update(api.store.t.payments).set(set).where(eq((api.store.t.payments as any).authorizationKey, p.key));
const finalize = () => chain.test.mine({ blocks: 2 });
/** As after a crash or a failed write right behind the settlement. */
async function charged(p: Payment) {
  vi.spyOn(api.store, "saveCandidate").mockRejectedValueOnce(new Error("the process stopped"));
  await get(p.headers);
  expect(await row(p)).toMatchObject({ status: "settled" });
  // Long ago, so that the data has to be read again.
  await change(p, { readAt: 1 });
}

const STATES: Record<string, (p: Payment) => Promise<unknown>> = {
  "never sent": async () => {},
  "seen, and not checked": async (p) => (facilitator.failNext("verify", 500), get(p.headers)),
  "submitted, without an answer": async (p) => (facilitator.failNext("settle", 502), get(p.headers)),
  "taken by someone else after a failure": async (p) => (facilitator.failNext("verify", 500), await get(p.headers), submitDirectly(chain, p)),
  "taken before CANON ever saw it": (p) => submitDirectly(chain, p),
  charged: charged,
  "charged, and final": async (p) => (await charged(p), await finalize(), api.service.maintain()),
  delivered: (p) => get(p.headers),
  "delivered, and expired": async (p) => (await get(p.headers), change(p, { retainUntil: 1 })),
  "refund due": async (p) => (await charged(p), await finalize(), await api.service.maintain(), await change(p, { retainUntil: 1 }), api.service.maintain()),
  "its response lost": async (p) => (await charged(p), api.store.recordLost((await row(p))!.id)),
};
const RETRIES: Record<string, (p: Payment) => Promise<Answer>> = {
  "without the secret": ({ headers: { "x-canon-retrieval-nonce": _, ...headers } }) => get(headers),
  "with another secret": (p) => get(present(p.payload, randomNonce()).headers),
  "for something else": (p) => get(p.headers, `/v1/wallet/state?address=${accounts.payer.address}`),
  "with invalid input": (p) => get(p.headers, "/v1/wallet/state?address=nonsense"),
  "in another version of x402": (p) => get(present({ ...p.payload, x402Version: 1 }, p.headers["x-canon-retrieval-nonce"]).headers),
  "with an unreadable payment": (p) => get({ ...p.headers, "payment-signature": "nonsense" }),
  "with a payment of another kind": (p) => get(present({ ...p.payload, payload: { ...p.payload.payload, signature: "none" } }, p.headers["x-canon-retrieval-nonce"]).headers),
  "over MCP without the secret": (p) => tool(p, undefined, null),
  "over MCP with invalid input": (p) => tool(p, { address: "nonsense" }),
  "over MCP for something else": (p) => tool(p, { address: accounts.payer.address }),
  "while the chain cannot be reached": async (p) => {
    rpc.judge = () => "refuse";
    try {
      return await get(p.headers);
    } finally {
      rpc.judge = () => "pass";
    }
  },
  "while the service is busy": async (p) => {
    const other = await authorize(api);
    let reached!: () => void, go!: () => void;
    const [reading, gate] = [new Promise<void>((r) => (reached = r)), new Promise<void>((r) => (go = r))];
    // Only the read of a wallet asks for this. The first one keeps the only slot.
    rpc.judge = async ({ method }): Promise<"pass"> => {
      if (method === "eth_getTransactionCount") reached(), await gate;
      return "pass";
    };
    const first = get(other.headers);
    await reading;
    const answers = [await get(p.headers), await tool(p)];
    go();
    await first;
    return answers.find((a) => a.status !== 200) ?? answers[0]!;
  },
};

for (const [state, reach] of Object.entries(STATES))
  it(`tells the truth about a payment that is ${state}`, async () => {
    const p = await authorize(api);
    await reach(p);
    const known = await row(p);
    const wrong: string[] = [];
    const heard: Record<string, string> = {};
    for (const [name, retry] of Object.entries(RETRIES)) {
      const { status, body } = await retry(p);
      heard[name] = status === 200 ? "200" : `${body.error.code ?? status} ${body.payment?.status}`;
      wrong.push(...(await lies(chain, status, body, p)).map((lie) => `${name}, ${lie}`));
    }
    const before = await vaultBalance(chain);
    const last = await get(p.headers);
    wrong.push(...(await lies(chain, last.status, last.body, p)).map((lie) => `at last, ${lie}`));
    expect(wrong).toEqual([]);
    // A stranger learns nothing beyond what the chain shows everyone.
    if (known) for (const name of ["without the secret", "with another secret", "for something else"]) expect([name, heard[name]]).toEqual([name, expect.stringMatching(/ may_be_charged$/)]);
    // Whoever proves to be the payer is told what the chain says, even when nothing else works.
    if (state.startsWith("charged")) expect(heard["while the service is busy"]).toBe(`OVERLOADED ${state === "charged" ? "charged_not_final" : "charged_final"}`);
    expect((await vaultBalance(chain)) - before).toBeLessThanOrEqual(2000n);
  }, 60_000);

it("rules a charge out only once a finalized block has", async () => {
  const p = await authorize(api, WALLET, undefined, 20);
  facilitator.failNext("settle", 502);
  await get(p.headers);
  await chain.test.increaseTime({ seconds: 30 });
  await chain.test.mine({ blocks: 1 });
  const early = await get(p.headers);
  expect([early.status, early.body.payment.status, await lies(chain, early.status, early.body, p)]).toEqual([502, "may_be_charged", []]);
  await finalize();
  const late = await get(p.headers);
  expect([late.status, late.body.payment.status, await lies(chain, late.status, late.body, p)]).toEqual([402, "never_charged_final", []]);
  expect(await truth(chain, p)).toMatchObject({ never: true });
  // The record of a payment that was never prepared is deleted. The chain still answers for it.
  await (api.store.db as any).delete(api.store.t.payments).where(eq((api.store.t.payments as any).authorizationKey, p.key));
  expect((await get(p.headers)).body.payment.status).toBe("never_charged_final");
}, 60_000);

it("asks for another payment only if the first cannot be charged as well", async () => {
  // The facilitator has seen this one and refused it. It could still submit it, so another one could be a second charge.
  const { x402ResourceServer } = await import("@x402/core/server");
  const p = await authorize(api);
  vi.spyOn(x402ResourceServer.prototype, "verifyPayment").mockResolvedValue({ isValid: false, invalidReason: "it does not want to" } as never);
  for (const answer of [await get(p.headers), await tool(p)]) {
    expect(answer.status).not.toBe(402);
    expect(answer.body).toMatchObject({ error: { code: "PAYMENT_ERROR", message: expect.stringMatching(/does not want to.*Do not sign another/) }, payment: { status: "not_submitted" } });
  }
  vi.restoreAllMocks();
  expect((await get(p.headers)).status).toBe(200);
  // Nobody but the payer has had this one, so asking for a better one is safe.
  const wrong = await authorize(api);
  const refused = await get(present(wrong.payload, randomNonce()).headers);
  expect([refused.status, refused.body.payment.status]).toEqual([402, "not_submitted"]);
});

it("does not look at the chain for a request over the limit, and says so", async () => {
  const limited = await startApi({ ...env, TIER_RATE_LIMITS: "1,1,1,300" });
  try {
    const p = await authorize(limited);
    await get({}, "/v1/stats", limited);
    const { payload } = p;
    rpc.calls.length = 0;
    const [rest, mcp] = [await get(present(payload, randomNonce()).headers, WALLET, limited), (await limited.app.inject({ method: "POST", url: "/mcp", payload: { method: "tools/call", params: { name: "canon_wallet_state", arguments: {}, _meta: { "x402/payment": payload } } } })).json()];
    for (const body of [rest.body, mcp]) expect(body).toMatchObject({ error: { code: "RATE_LIMITED", message: expect.stringMatching(/not checked.*Do not sign another/) }, payment: { status: "may_be_charged" } });
    expect(rpc.calls.length).toBe(0);
  } finally {
    await limited.close();
  }
});

it("keeps every claim about a charge in one place", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const folder = new URL("../../src/", import.meta.url);
  const claims = readdirSync(folder).filter((name) => name.endsWith(".ts") && name !== "payment-state.ts" && name !== "docs.ts")
    .flatMap((name) => readFileSync(new URL(name, folder), "utf8").split("\n").filter((line) => /["`][^"`]*(not charged|nothing was charged|was charged|be charged|was paid for)/i.test(line) && !/^\s*(\/\/|\*|\/\*)|whether the call was paid for/.test(line)).map((line) => `${name}: ${line.trim()}`));
  expect(claims).toEqual([]);
});
