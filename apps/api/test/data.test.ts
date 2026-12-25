import { verifyCanonicalEnvelope } from "@canon/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type Address, encodeFunctionData, erc20Abi, maxUint256 } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import { ENDPOINTS } from "../src/service.js";
import { type Api, type Chain, USDG, accounts, deployMarket, startApi, startChain } from "./harness.js";

// Exercises every reader through REST, against real EVM execution on a local chain. The prices are test inputs.
let chain: Chain;
let api: Api;
let stock: Address;
let weth: Address;
let marketEnv: Record<string, string>;

beforeAll(async () => {
  chain = await startChain();
  const market = await deployMarket(chain);
  ({ stock, weth, env: marketEnv } = market);
  api = await startApi({ RPC_URL: chain.rpcUrl, ...market.env });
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
    expect(body).toMatchObject({ endpoint: "/v1/quote", sourceType: "onchain", isStale: false, validation: { status: "passed" }, attestation: { paymentTransactionHash: null, paymentAuthorizationNonce: null } });
    expect(body.validation.checks).toEqual(["data_schema", "chain_id", "feed_matches_symbol", "token_matches_symbol", "price_positive", ...(body.validation.checks.includes("oracle_not_paused") ? ["oracle_not_paused"] : [])]);
    expect(body.request).toEqual({ symbol: "AAPL", source: "auto" });
  });
  it("marks an old answer stale", async () => expect((await get("/v1/quote?symbol=OLD")).body).toMatchObject({ isStale: true, maxAgeSeconds: 86_400 }));
  it("reports a paused oracle as unavailable", async () => {
    expect((await get("/v1/quote?symbol=PAUSED")).body.error).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", message: expect.stringMatching(/paused/) });
  });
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
    const [v2, v3, empty] = body.data.pools;
    expect(v2).toMatchObject({ venue: "uniswap-v2", price: { decimal: "250" }, reserves: { token: { decimal: "2" }, pair: { decimal: "500" } } });
    expect(v3).toMatchObject({ venue: "uniswap-v3", feePips: 3000, activeLiquidity: "999", reserves: { pair: { decimal: "700" } } });
    expect(Math.abs(Number(v3.price.decimal) - 256)).toBeLessThan(1e-9);
    expect(body.data.venues).toEqual([{ venue: "uniswap-v2", status: "ok", poolCount: 1 }, { venue: "uniswap-v3", status: "ok", poolCount: 2 }, { venue: "uniswap-v4", status: "no_pool", poolCount: 0 }, { venue: "aero", status: "ok", poolCount: 2 }, { venue: "ramses", status: "ok", poolCount: 5 }]);
    expect(empty).toMatchObject({ venue: "uniswap-v3", feePips: 10_000, activeLiquidity: "0", price: null });
    expect(body.data.reference.venue).toBe("uniswap-v3");
    expect(body.validation).toMatchObject({ status: "passed", checks: expect.arrayContaining(["reference_pools_agree"]) });
  });
  it("prices Aero Slipstream and volatile pools", async () => {
    const { body } = await get(`/v1/dex/liquidity?token=${stock}&venue=aero`);
    await authentic(body);
    const [slipstream, volatile] = body.data.pools;
    expect(slipstream).toMatchObject({ venue: "aero", type: "concentrated", feePips: 138, activeLiquidity: "77", tick: -5 });
    expect(Math.abs(Number(slipstream.price.decimal) - 256)).toBeLessThan(1e-9);
    expect(volatile).toMatchObject({ venue: "aero", type: "constant_product", feePips: null, price: { decimal: "250" }, reserves: { pair: { decimal: "500" } } });
  });
  it("prices Ramses v3, classic and DLMM pools in either token order", async () => {
    const { body } = await get(`/v1/dex/liquidity?token=${stock}&venue=ramses`);
    await authentic(body);
    const [v3, classic, dlmm, reversed, empty] = body.data.pools;
    expect(v3).toMatchObject({ venue: "ramses", type: "concentrated", feePips: 900 });
    expect(classic).toMatchObject({ venue: "ramses", type: "constant_product", feePips: 2500, price: { decimal: "250" } });
    expect(dlmm).toMatchObject({ type: "liquidity_book", feePips: 500, reserves: { token: { decimal: "1" }, pair: { decimal: "5" } } });
    expect(reversed).toMatchObject({ type: "liquidity_book", feePips: 1250, reserves: { token: { decimal: "0" }, pair: { decimal: "6" } } });
    for (const pool of [v3, dlmm, reversed]) expect(Math.abs(Number(pool.price.decimal) - 256)).toBeLessThan(1e-9);
    expect(empty.price).toBeNull();
  });
  it("reports a venue that is turned off instead of an empty result", async () => {
    const off = await startApi({ RPC_URL: chain.rpcUrl, ...marketEnv, AERO_SLIPSTREAM_FACTORY: "off", AERO_VOLATILE_FACTORY: "off" });
    const read = async (venue: string) => (await fetch(`${off.url}/v1/dex/liquidity?token=${stock}&venue=${venue}`)).json() as any;
    expect((await read("aero")).error.code).toBe("SOURCE_NOT_CONFIGURED");
    expect((await read("all")).data.venues).toContainEqual({ venue: "aero", status: "not_configured", poolCount: 0 });
    await off.close();
  });
  it("inverts correctly when the pair is reversed", async () => {
    const { body } = await get(`/v1/dex/liquidity?token=${USDG}&pair=${stock}&venue=uniswap-v2`);
    expect(body.data.pools[0].price.decimal).toBe("0.004");
  });
  it("signs the pair it used, including the USDG default", async () => {
    const { body } = await get(`/v1/dex/liquidity?token=${stock}`);
    expect(body.request).toEqual({ token: stock, pair: USDG, venue: "all" });
    expect(body.data).toMatchObject({ pair: { address: USDG }, reference: { basis: "deepest_pair_balance" } });
    expect(body.data).not.toHaveProperty("quote");
    expect((await get(`/v1/dex/liquidity?token=${stock}&pair=${USDG}`)).body.data.pools).toEqual(body.data.pools);
  });
  it("refuses the old name `quote` and a pool address, rather than pricing against something else", async () => {
    const old = await get(`/v1/dex/liquidity?token=${stock}&quote=${weth}`);
    expect(old.status).toBe(400);
    expect(JSON.stringify(old.body)).toMatch(/quote/);
    const pools = (await get(`/v1/dex/liquidity?token=${stock}&venue=uniswap-v2`)).body.data.pools;
    const pool = await get(`/v1/dex/liquidity?token=${stock}&pair=${pools[0].pool}`);
    expect(pool.status).toBe(400);
    expect(pool.body.error.message).toMatch(/pair is a pool/);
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
    expect(first.body.attestation.nonce).toBe(nonce);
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
    expect((await get(`/v1/receipts/${report.receiptId}`)).body.payloadHash).toBe(envelope.attestation.payloadHash);
    const { body } = await get("/v1/receipts?limit=1&endpoint=/v1/normalize");
    expect(body.receipts[0].id).toBe(report.receiptId);
  });
  it("describes the same inputs in OpenAPI, MCP and llms.txt as the handlers accept", async () => {
    const spec = (await get("/openapi.json")).body;
    const llms = await (await fetch(`${api.url}/llms.txt`)).text();
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${api.url}/mcp`)));
    const { tools } = await client.listTools();
    for (const { method, path, tool, input } of ENDPOINTS) {
      const accepted = Object.keys((input as z.ZodObject).shape).sort();
      const operation = spec.paths[path][method.toLowerCase()];
      const documented = method === "GET" ? operation.parameters.filter((p: any) => p.in === "query").map((p: any) => p.name) : Object.keys(operation.requestBody.content["application/json"].schema.properties);
      expect(documented.sort(), path).toEqual(accepted);
      const schema = tools.find((t) => t.name === tool)?.inputSchema as any;
      expect(Object.keys(schema.properties).sort(), tool).toEqual(accepted);
      expect(schema.additionalProperties, tool).toBe(false);
      for (const name of accepted) expect(llms, path).toContain(`\`${name}\``);
    }
    const dex = spec.paths["/v1/dex/liquidity"].get.parameters.filter((p: any) => p.in === "query");
    expect(dex.map((p: any) => [p.name, p.required])).toEqual([["token", true], ["pair", false], ["venue", false]]);

    // An ignored argument would mean a signed answer to a question the agent did not ask.
    const ask = async (args: Record<string, unknown>) => (await client.callTool({ name: "canon_dex_liquidity", arguments: args })) as any;
    expect((await ask({ token: stock, quote: weth })).isError).toBe(true);
    const answer = await ask({ token: stock, pair: weth });
    expect(answer.structuredContent.request).toEqual({ token: stock, pair: weth, venue: "all" });
    expect((await get(`/v1/dex/liquidity?token=${stock}&pair=${weth}`)).body.request).toEqual(answer.structuredContent.request);
    await client.close();
  });
  it("publishes the envelope schema that verification enforces", async () => {
    const { CanonicalEnvelope } = (await get("/openapi.json")).body.components.schemas;
    const { body } = await get("/v1/quote?symbol=AAPL");
    expect(CanonicalEnvelope.required.slice().sort()).toEqual(Object.keys(body).sort());
    expect(CanonicalEnvelope.additionalProperties).toBe(false);
    // A paid one has one part more, and a client that was generated from this must not refuse it.
    expect(CanonicalEnvelope.properties.release.required).toEqual(["bundle", "receipt", "signatures", "register"]);
  });
  it("says that limits and priority apply to one instance", async () => {
    expect((await get("/v1/oracle/info")).body.capacity).toEqual({ scope: "instance", maxConcurrentReads: 32, maxConcurrentDocuments: 16, maxDocumentsPerCaller: 4, maxConcurrentReadsPerProvider: 8, maxProviderReadsPerCaller: 4, queueSize: 500, queueTimeoutMs: 10_000 });
  });
  it("serves info, health, docs and errors", async () => {
    const { body: info } = await get("/v1/oracle/info");
    expect(info.signer).toEqual({ address: accounts.oracle.address, free: accounts.oracle.address, authorizedOnchain: null });
    expect((await get("/health")).body).toMatchObject({ status: "ok", payments: "disabled" });
    const spec = (await get("/openapi.json")).body;
    for (const path of ["/v1/normalize", "/v1/quote", "/v1/dex/liquidity", "/v1/wallet/state", "/v1/tx/decode", "/v1/oracle/info", "/v1/stats", "/v1/operators", "/v1/receipts", "/v1/verify", "/health"]) expect(spec.paths).toHaveProperty([path]);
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
