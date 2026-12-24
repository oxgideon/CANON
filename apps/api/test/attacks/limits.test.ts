import { afterAll, beforeAll, expect, it } from "vitest";
import { randomNonce } from "@canon/core";
import { type Api, type Chain, accounts, key, startApi, startChain } from "../harness.js";
import { WALLET, accessHeaders, authorize, present, vaultBalance } from "./client.js";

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
  expect(await status(api, office, present(p.payload, randomNonce()).headers, WALLET)).toBe(403);
  expect(await vaultBalance(chain)).toBe(charged);
}));
