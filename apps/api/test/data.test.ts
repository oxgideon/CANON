import { v4PoolId, verifyCanonicalEnvelope } from "@canon/core";
import { type Address, encodeFunctionData, erc20Abi, maxUint256, zeroAddress } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, type Chain, USDG, accounts, startApi, startChain } from "./harness.js";

// Exercises every reader through REST, against real EVM execution on a local chain. The prices are test inputs.
let chain: Chain;
let api: Api;
let stock: Address;
let weth: Address;
const Q96 = 2n ** 96n;

beforeAll(async () => {
  chain = await startChain();
  const now = BigInt(Math.floor(Date.now() / 1000));
  [stock, weth] = [await chain.deploy("Fixtures", "MockToken", ["AAPL", 18]), await chain.deploy("Fixtures", "MockToken", ["WETH", 18])];
  const venues = await chain.deploy("Fixtures", "MockVenues", []);
  const feed = await chain.deploy("Fixtures", "MockFeed", ["AAPL / USD", 25_012_345_678n, now - 10n]);
  const staleFeed = await chain.deploy("Fixtures", "MockFeed", ["OLD / USD", 1n, now - 200_000n]);
  const old = await chain.deploy("Fixtures", "MockToken", ["OLD", 18]);
  // USDG sorts either side of the stock token depending on its address, so work out reserves by order.
  const stockIs0 = stock.toLowerCase() < USDG.toLowerCase();
  const pair = await chain.deploy("Fixtures", "MockV2Pair", stockIs0 ? [2n * 10n ** 18n, 500_000_000n] : [500_000_000n, 2n * 10n ** 18n]);
  await chain.send("Fixtures", "MockVenues", venues, "setPair", [stock, USDG, pair]);
  // sqrt(1e-12 * 256) = 1.6e-5, so one 18-decimal token is worth 256 units of a 6-decimal one.
  const sqrt = stockIs0 ? (Q96 * 16n) / 1_000_000n : (Q96 * 1_000_000n) / 16n;
  const pool = await chain.deploy("Fixtures", "MockV3Pool", [sqrt, 999n]);
  await chain.send("Fixtures", "MockToken", stock, "mint", [pool, 10n ** 18n]);
  await chain.send("MockUSDG", "MockUSDG", USDG, "mint", [pool, 700_000_000n]);
  await chain.send("Fixtures", "MockVenues", venues, "setPool", [stock, USDG, 3000, pool]);
  await chain.send("Fixtures", "MockVenues", venues, "setV4Price", [v4PoolId(zeroAddress, USDG, 500, 10), (Q96 * 50n) / 1_000_000n]);
  api = await startApi({
    RPC_URL: chain.rpcUrl, WETH_ADDRESS: weth, UNISWAP_V2_FACTORY: venues, UNISWAP_V3_FACTORY: venues, UNISWAP_V4_STATE_VIEW: venues,
    EQUITY_LISTINGS: JSON.stringify({ AAPL: { token: stock, feed }, OLD: { token: old, feed: staleFeed }, WRONG: { token: stock, feed }, EMPTY: { token: stock, feed: accounts.payer.address } }),
  });
}, 60_000);
afterAll(async () => {
  await api?.close();
  chain?.stop();
});

const get = async (path: string, headers: Record<string, string> = {}) => {
  const response = await fetch(api.url + path, { headers });
  return { status: response.status, headers: response.headers, body: (await response.json()) as any };
};
const authentic = async (envelope: unknown) => expect((await verifyCanonicalEnvelope(envelope, accounts.oracle.address)).reason).toBeNull();

describe("quotes", () => {
  it("reads a Chainlink feed", async () => {
    const { status, body } = await get("/v1/quote?symbol=aapl");
    expect(status).toBe(200);
    await authentic(body);
    expect(body.data).toMatchObject({ symbol: "AAPL", provider: "chainlink", basis: "per_token", price: { decimal: "250.12345678", units: "25012345678", decimals: 8 }, uiMultiplier: { decimal: "1.0005" } });
    expect(body.freshness.status).toBe("fresh");
    expect(body.request).toEqual({ symbol: "AAPL", source: "auto" });
  });
  it("marks an old answer stale", async () => expect((await get("/v1/quote?symbol=OLD")).body.freshness.status).toBe("stale"));
  it("refuses feeds that do not describe the symbol, non-feeds, unknown symbols and missing keys", async () => {
    expect((await get("/v1/quote?symbol=WRONG")).body.error).toMatchObject({ code: "UPSTREAM_INVALID", message: expect.stringMatching(/describes itself/) });
    expect((await get("/v1/quote?symbol=EMPTY")).body.error.code).toBe("UPSTREAM_INVALID");
    expect((await get("/v1/quote?symbol=ZZZZ")).status).toBe(404);
    expect((await get("/v1/quote?symbol=AAPL&source=finnhub")).body.error.code).toBe("SOURCE_NOT_CONFIGURED");
  });
});

describe("dex", () => {
  it("prices a pair on v2 and v3 at one block", async () => {
    const { body } = await get(`/v1/dex/liquidity?token=${stock}`);
    await authentic(body);
    const [v2, v3] = body.data.pools;
    expect(v2).toMatchObject({ venue: "uniswap-v2", price: { decimal: "250" }, reserves: { token: { decimal: "2" }, quote: { decimal: "500" } } });
    expect(v3).toMatchObject({ venue: "uniswap-v3", feePips: 3000, activeLiquidity: "999", reserves: { quote: { decimal: "700" } } });
    expect(Math.abs(Number(v3.price.decimal) - 256)).toBeLessThan(1e-9);
    expect(body.data.venues).toEqual([{ venue: "uniswap-v2", status: "ok", poolCount: 1 }, { venue: "uniswap-v3", status: "ok", poolCount: 1 }, { venue: "uniswap-v4", status: "no_pool", poolCount: 0 }]);
    expect(body.data.reference.venue).toBe("uniswap-v3");
  });
  it("inverts correctly when the pair is reversed", async () => {
    const { body } = await get(`/v1/dex/liquidity?token=${USDG}&quote=${stock}&venue=uniswap-v2`);
    expect(body.data.pools[0].price.decimal).toBe("0.004");
  });
  it("finds v4 pools held in native ETH when asked about WETH", async () => {
    const { body } = await get(`/v1/dex/liquidity?token=${weth}&venue=uniswap-v4`);
    expect(Math.abs(Number(body.data.pools[0].price.decimal) - 2500)).toBeLessThan(1e-6);
  });
  it("rejects non-tokens and identical tokens", async () => {
    expect((await get(`/v1/dex/liquidity?token=${accounts.payer.address}`)).status).toBe(404);
    expect((await get(`/v1/dex/liquidity?token=${USDG}`)).status).toBe(400);
  });
});

describe("wallet and transactions", () => {
  it("reads balances", async () => {
    const { body } = await get(`/v1/wallet/state?address=${accounts.payer.address}&tokens=${stock},${accounts.stranger.address}`);
    await authentic(body);
    expect(body.data).toMatchObject({ accountType: "wallet", native: { balance: { decimal: "100" } } });
    expect(body.data.tokens).toMatchObject([{ symbol: "USDG", balance: { decimal: "1000" } }, { symbol: "AAPL", balance: { units: "0" } }, { status: "not_a_token", balance: null }]);
    expect((await get(`/v1/wallet/state?address=${USDG}`)).body.data.accountType).toBe("contract");
    expect((await get("/v1/wallet/state?address=0x12")).status).toBe(400);
  });
  it("decodes a transfer", async () => {
    const receipt = await chain.send("MockUSDG", "MockUSDG", USDG, "transfer", [accounts.stranger.address, 1_500_000n], accounts.payer);
    const { body } = await get(`/v1/tx/decode?hash=${receipt.transactionHash}`);
    await authentic(body);
    expect(body.data).toMatchObject({ status: "success", from: accounts.payer.address, to: USDG, call: { status: "decoded", name: "transfer", args: [accounts.stranger.address, "1500000"] } });
    expect(body.data.transfers).toMatchObject([{ standard: "erc20", symbol: "USDG", amount: { decimal: "1.5" } }]);
  });
  it("labels what it cannot decode, and reports reverts and missing transactions", async () => {
    const stranger = accounts.stranger;
    const send = (data: `0x${string}`, to: Address) => chain.test.request({ method: "eth_sendTransaction", params: [{ from: stranger.address, to, data, gas: "0x30000" }] } as never) as Promise<string>;
    await chain.test.impersonateAccount({ address: stranger.address });
    const unknown = (await get(`/v1/tx/decode?hash=${await send("0xdeadbeef01", accounts.payer.address)}`)).body;
    expect(unknown.data.call).toMatchObject({ status: "unknown_selector", selector: "0xdeadbeef", name: null });
    const reverted = await send(encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [USDG, maxUint256] }), USDG);
    expect((await get(`/v1/tx/decode?hash=${reverted}`)).body.data).toMatchObject({ status: "reverted", transfers: [] });
    expect((await get(`/v1/tx/decode?hash=0x${"ab".repeat(32)}`)).status).toBe(404);
  });
});

describe("api behaviour", () => {
  it("binds a caller's nonce once", async () => {
    const nonce = `0x${"cd".repeat(32)}`;
    const first = await get("/v1/quote?symbol=AAPL", { "x-canon-nonce": nonce });
    expect(first.body.nonce).toBe(nonce);
    expect((await get("/v1/quote?symbol=AAPL", { "x-canon-nonce": nonce })).body.error.code).toBe("NONCE_REUSED");
    expect((await get("/v1/quote?symbol=AAPL", { "x-canon-nonce": "0x1" })).status).toBe(400);
  });
  it("normalizes, verifies and reports receipts", async () => {
    const post = (path: string, body: unknown) => fetch(api.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const response = await post("/v1/normalize", { format: "csv", content: "a\n1.10\n" });
    const envelope = (await response.json()) as any;
    expect(envelope.data.records).toEqual([{ a: "1.1" }]);
    const report = (await (await post("/v1/verify", { envelope })).json()) as any;
    expect(report).toMatchObject({ signature: { valid: true }, receiptId: response.headers.get("x-canon-receipt"), paymentReceipt: { status: "not_paid" }, checkpointProof: { status: "not_checkpointed" } });
    envelope.data.records[0].a = "2";
    expect((await (await post("/v1/verify", { envelope })).json()) as any).toMatchObject({ signature: { valid: false }, receiptId: null, paymentReceipt: null });
    expect((await post("/v1/normalize", { format: "json", content: "{" })).status).toBe(422);
    expect((await post("/v1/normalize", { format: "json", content: "1", nope: 1 })).status).toBe(400);
    expect((await get(`/v1/receipts/${report.receiptId}`)).body.payloadHash).toBe(envelope.payloadHash);
    const { body } = await get("/v1/receipts?limit=1&kind=normalize");
    expect(body.receipts[0].id).toBe(report.receiptId);
  });
  it("serves info, health, docs and errors", async () => {
    const { body: info } = await get("/v1/oracle/info");
    expect(info.signer).toEqual({ address: accounts.oracle.address, authorizedOnchain: null });
    expect((await get("/health")).body).toMatchObject({ status: "ok", payments: "disabled" });
    const spec = (await get("/openapi.json")).body;
    for (const path of ["/v1/normalize", "/v1/quote", "/v1/dex/liquidity", "/v1/wallet/state", "/v1/tx/decode", "/v1/oracle/info", "/v1/stats", "/v1/receipts", "/v1/verify", "/health"]) expect(spec.paths).toHaveProperty([path]);
    expect(await (await fetch(`${api.url}/llms.txt`)).text()).toMatch(/canon_stock_quote/);
    expect((await get("/nope")).body.error.code).toBe("NOT_FOUND");
    expect((await get("/health")).headers.get("x-content-type-options")).toBe("nosniff");
  });
  it("reports an outage instead of inventing data", async () => {
    const offline = await startApi({ RPC_URL: "http://127.0.0.1:1" });
    const response = await fetch(`${offline.url}/v1/wallet/state?address=${USDG}`);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/127\.0\.0\.1/);
    expect(((await (await fetch(`${offline.url}/health`)).json()) as any)).toMatchObject({ status: "degraded", rpc: { status: "unavailable" } });
    expect(((await (await fetch(`${offline.url}/v1/stats`)).json()) as any).verifiedCalls).toBe(0);
    await offline.close();
  });
  it("refuses an RPC for another chain", async () => {
    const wrong = await startApi({ RPC_URL: chain.rpcUrl, CHAIN_ID: "46630" });
    expect((await fetch(`${wrong.url}/v1/wallet/state?address=${USDG}`)).status).toBe(502);
    await wrong.close();
  });
});
