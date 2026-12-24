import { afterAll, beforeAll, expect, it } from "vitest";
import { randomNonce } from "@canon/core";
import { type Api, type Chain, USDG, accounts, key, startApi, startChain } from "../harness.js";
import { WALLET, type Payment, accessHeaders, authorize, present, send, vaultBalance } from "./client.js";

// M2: who shares a rate limit with whom. The ordinary limits are used: 60 requests a minute for the public, 6,000 for the top tier.
let chain: Chain;
beforeAll(async () => void (chain = await startChain()), 60_000);
afterAll(() => chain?.stop());

const status = async (api: Api, remoteAddress: string, headers: Record<string, string> = {}, url = "/v1/receipts?limit=1") => (await api.app.inject({ url, remoteAddress, headers })).statusCode;
async function allowed(api: Api, count: number, address: (i: number) => string): Promise<number> {
  let passed = 0;
  for (let i = 0; i < count; i++) if ((await status(api, address(i))) === 200) passed++;
  return passed;
}
async function withApi(env: Record<string, string>, body: (api: Api) => Promise<void>) {
  const api = await startApi({ RPC_URL: chain.rpcUrl, ...env });
  try {
    await body(api);
  } finally {
    await api.close();
  }
}
const hex = (n: number) => n.toString(16);

it("counts a whole IPv6 /64 as one caller, and an IPv4 address however it is written", () => withApi({}, async (api) => {
  expect(await allowed(api, 200, (i) => `2600:1f18::${hex(i + 1)}`)).toBe(60);
  expect(await allowed(api, 200, (i) => (i % 2 ? "9.9.9.9" : "::ffff:9.9.9.9"))).toBe(60);
}));

it("gives each of 100 homes in one /48 its full limit", () => withApi({}, async (api) => {
  expect(await allowed(api, 6000, (i) => `2a02:8070:1:${hex(i % 100)}::1`)).toBe(6000);
}), 60_000);

it("does not let a caller who changes /64 within a /48 exceed the top tier's limit", () => withApi({}, async (api) => {
  expect(await allowed(api, 7000, (i) => `2a02:8070:2:${hex(i % 1000)}::1`)).toBe(6000);
  // The neighbours in the next /48 are not affected.
  expect(await status(api, "2a02:8070:3::1")).toBe(200);
}), 60_000);

it("keeps counting a caller while thousands of other addresses arrive", () => withApi({}, async (api) => {
  expect(await allowed(api, 60, () => "9.9.9.9")).toBe(60);
  await allowed(api, 6000, (i) => `2a02:${hex(i + 1)}::1`);
  expect(await status(api, "9.9.9.9")).toBe(429);
}), 60_000);

it("says in the refusal that the limit is shared", () => withApi({}, async (api) => {
  await allowed(api, 60, () => "2600:1f18::1");
  const refused = await api.app.inject({ url: "/v1/receipts", remoteAddress: "2600:1f18::2" });
  expect(refused.statusCode).toBe(429);
  expect(refused.json().error).toMatchObject({ code: "RATE_LIMITED", message: expect.stringMatching(/shared.*2600:1f18::\/64/) });
}));

it("gives customers of a listed hosting range their own limits, and leaves unlisted ones sharing", () => withApi({ SHARED_IPV6_RANGES: "2604:a880::/32=124" }, async (api) => {
  // One provider unit is a /124: 16 addresses.
  expect(await allowed(api, 100, (i) => `2604:a880:1:2::1${hex(i % 16)}`)).toBe(60);
  expect(await status(api, "2604:a880:1:2::20")).toBe(200);
  // Known limit: in a range nobody listed, strangers who share a /64 share its allowance.
  expect(await allowed(api, 60, () => "2a01:4f8:1:2::10")).toBe(60);
  expect(await status(api, "2a01:4f8:1:2::20")).toBe(429);
}));

it("rejects a shared range that is malformed or no narrower than a /64", async () => {
  for (const SHARED_IPV6_RANGES of ["2604::/32", "2604::/32=48", "9.9.9.0/24=32", "2604::/200=128", "x/32=128"]) await expect(startApi({ SHARED_IPV6_RANGES })).rejects.toThrow(/SHARED_IPV6_RANGES/);
});

it("does not let a noisy neighbour block a staked wallet", async () => {
  await chain.send("Fixtures", "MockToken", chain.stakeToken, "mint", [accounts.payer.address, 1000n]);
  await chain.send("Fixtures", "MockToken", chain.stakeToken, "approve", [chain.staking, 1000n], accounts.payer);
  await chain.send("CanonStaking", "CanonStaking", chain.staking, "stake", [1000n], accounts.payer);
  await withApi({ STAKING_ADDRESS: chain.staking }, async (api) => {
    await allowed(api, 61, () => "2600:1f18::1");
    expect(await status(api, "2600:1f18::2")).toBe(429);
    expect(await status(api, "2600:1f18::2", await accessHeaders(accounts.payer))).toBe(200);
  });
});

it("lets a payer fetch a response already paid for although neighbours used up the limit", () => withApi({ X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_PRIVATE_KEY: key(4) }, async (api) => {
  const p = await authorize(api);
  const office = "2600:1f18::1";
  const first = await api.app.inject({ url: WALLET, headers: p.headers, remoteAddress: office });
  expect(first.statusCode).toBe(200);
  await allowed(api, 60, () => office);
  expect(await status(api, office)).toBe(429);
  const charged = await vaultBalance(chain);
  // The first ten retries a minute do not count towards the shared limit.
  const retries = [];
  for (let i = 0; i < 12; i++) retries.push(await api.app.inject({ url: WALLET, headers: p.headers, remoteAddress: office }));
  expect(retries.map((r) => r.statusCode)).toEqual([...Array(10).fill(200), 429, 429]);
  expect(retries[0]!.body).toBe(first.body);
  // Neither a new payment nor a wrong secret gets past the limit, and a wrong secret does not use up the payer's retries.
  const fresh = await authorize({ url: api.url });
  expect(await status(api, office, fresh.headers, WALLET)).toBe(429);
  expect(await status(api, office, present(p.payload, randomNonce()).headers, WALLET)).toBe(429);
  expect(await vaultBalance(chain)).toBe(charged);
}));

// H1 of the phase 2 review: a payment header that anyone can make up must not open the way past the limit.
const paid = () => ({ X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_PRIVATE_KEY: key(4) });
const madeUp = () => present({ x402Version: 2, payload: { signature: `0x${"11".repeat(65)}`, authorization: { from: accounts.payer.address, to: USDG, value: "1", validAfter: "0", validBefore: "1", nonce: randomNonce() } } });
type Request = { method: "GET" | "POST"; url: string; payload?: object };
const HASH = `0x${"ab".repeat(32)}`;
const REST: Request[] = [
  { method: "GET", url: WALLET }, { method: "GET", url: `/v1/tx/decode?hash=${HASH}` }, { method: "GET", url: "/v1/quote?symbol=AAPL" }, { method: "GET", url: `/v1/dex/liquidity?token=${USDG}` },
  { method: "POST", url: "/v1/normalize", payload: { format: "json", content: "[1]" } }, { method: "POST", url: "/v1/verify", payload: { envelope: {} } },
  { method: "GET", url: "/v1/receipts?limit=1" }, { method: "GET", url: "/v1/receipts/none" }, { method: "GET", url: "/v1/stats" }, { method: "GET", url: "/v1/oracle/info" },
];
const mcp = (name: string, args: object, p: Payment) => ({
  method: "POST" as const, url: "/mcp", headers: { accept: "application/json, text/event-stream" },
  payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "x402/payment": p.payload, "canon/retrieval-nonce": p.headers["x-canon-retrieval-nonce"] } } },
});
const WALLET_TOOL = ["canon_wallet_state", { address: USDG }] as const;
const TOOLS = [WALLET_TOOL, ["canon_tx_decode", { hash: HASH }], ["canon_stock_quote", { symbol: "AAPL" }], ["canon_dex_liquidity", { token: USDG }], ["canon_normalize", { format: "json", content: "[1]" }], ["canon_oracle_info", {}], ["canon_verify_receipt", { envelope: {} }]] as const;
/** How many of these requests got past the limits. */
async function past(api: Api, count: number, make: (i: number) => object): Promise<number> {
  let passed = 0;
  for (let i = 0; i < count; i++) if ((await api.app.inject(make(i))).statusCode !== 429) passed++;
  return passed;
}

for (const on of [false, true])
  it(`gives a made-up payment not one extra request on any route or tool, with payments ${on ? "on" : "off"}`, () => withApi(on ? paid() : {}, async (api) => {
    const remoteAddress = "9.9.9.9";
    expect(await allowed(api, 61, () => remoteAddress)).toBe(60);
    for (const request of REST) expect([request.url, await past(api, 25, () => ({ ...request, remoteAddress, headers: madeUp().headers }))]).toEqual([request.url, 0]);
    for (const [name, args] of TOOLS) expect([name, await past(api, 25, () => ({ ...mcp(name, args, madeUp()), remoteAddress }))]).toEqual([name, 0]);
  }), 60_000);

it("does not let made-up payments past the limit of a /48", () => withApi({}, async (api) => {
  expect(await past(api, 9000, (i) => ({ url: "/v1/receipts?limit=1", remoteAddress: `2a02:8070:9:${hex(i % 200)}::1`, headers: madeUp().headers }))).toBe(6000);
  // Nor on a route where a payment can be proven.
  expect(await past(api, 1000, (i) => ({ url: WALLET, remoteAddress: `2a02:8070:9:${hex(i % 200)}::1`, headers: madeUp().headers }))).toBe(0);
}), 90_000);

it("gives a real payment extra requests only for its own response, and only with its secret", () => withApi(paid(), async (api) => {
  const p = await authorize(api);
  const office = "2600:1f18::1";
  expect((await send(api, p.headers)).status).toBe(200);
  await allowed(api, 60, () => office);
  // Its payment and signature are public once it is settled, so a stranger can copy both.
  expect(await past(api, 25, () => ({ url: WALLET, remoteAddress: office, headers: present(p.payload, randomNonce()).headers }))).toBe(0);
  // The payer's own proof is worth nothing for any other request.
  for (const request of REST.slice(1)) expect([request.url, await past(api, 12, () => ({ ...request, remoteAddress: office, headers: p.headers }))]).toEqual([request.url, 0]);
  expect(await past(api, 12, () => ({ url: `/v1/wallet/state?address=${accounts.payer.address}`, remoteAddress: office, headers: p.headers }))).toBe(0);
}), 60_000);

it("counts the retries of a payment over REST and MCP together", () => withApi(paid(), async (api) => {
  const p = await authorize(api);
  const office = "2600:1f18::1";
  expect((await send(api, p.headers)).status).toBe(200);
  await allowed(api, 60, () => office);
  // Made-up payments from the same address do not use up what the payer is owed.
  await past(api, 200, () => ({ url: WALLET, remoteAddress: office, headers: madeUp().headers }));
  expect(await past(api, 6, () => ({ ...mcp(...WALLET_TOOL, p), remoteAddress: office }))).toBe(6);
  expect(await past(api, 6, () => ({ url: WALLET, headers: p.headers, remoteAddress: office }))).toBe(4);
  // Once its response has expired there is nothing left to collect.
  const { payments } = api.store.t;
  await (api.store.db as any).update(payments).set({ retainUntil: 1 });
  const other = "2600:1f18:0:1::1";
  await allowed(api, 60, () => other);
  expect(await past(api, 3, () => ({ url: WALLET, headers: p.headers, remoteAddress: other }))).toBe(0);
}), 60_000);

it("does not answer an over-limit request for free if its payment disappears meanwhile", () => withApi({}, async (api) => {
  const input = { endpoint: "/v1/wallet/state" as const, description: "", url: "", units: 0n, requestHash: HASH as `0x${string}`, payment: madeUp().payload, retrievalNonce: randomNonce(), onlyRecorded: true };
  await expect(api.service.payments.open(input)).rejects.toMatchObject({ code: "RATE_LIMITED" });
}));
