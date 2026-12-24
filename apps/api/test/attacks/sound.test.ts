import { assertPublicHttpsUrl, randomNonce } from "@canon/core";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startFacilitator } from "../facilitator.js";
import { type Chain, key, startApi, startChain } from "../harness.js";
import { WALLET, authorize, post, present } from "./client.js";

// Attacks from the security review that CANON already withstood.
let chain: Chain;
beforeAll(async () => void (chain = await startChain()), 60_000);
afterAll(() => chain?.stop());

it("refuses every way of writing an internal address", () => {
  const urls = [
    "https://127.0.0.1/", "https://0x7f.1/", "https://2130706433/", "https://0177.0.0.1/", "https://127.0.0.1./", "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[::ffff:7f00:1]/",
    "https://[64:ff9b::7f00:1]/", "https://[fd00:ec2::254]/", "https://[fe80::1]/", "https://169.254.169.254/", "https://100.100.100.200/", "https://localhost/", "https://metadata.google.internal/",
    "https://a.internal./", "https://user@example.com/", "https://example.com:8443/", "http://example.com/", "file:///etc/passwd", "https://[2002:7f00:1::]/", "https://①②⑦.0.0.1/",
  ];
  for (const url of urls) expect(() => assertPublicHttpsUrl(url), url).toThrow();
});

it("never repeats a retrieval nonce in an MCP error", async () => {
  const api = await startApi({ RPC_URL: chain.rpcUrl, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_PRIVATE_KEY: key(4) });
  const secret = randomNonce();
  const _meta = { "canon/retrieval-nonce": secret, "x402/payment": { x402Version: 2, payload: { signature: "0x12" } } };
  const calls = [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope", arguments: {}, _meta } },
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "canon_wallet_state", arguments: { address: 1 }, _meta } },
    { jsonrpc: "2.0", id: 1, method: "bad", params: { _meta } },
    { jsonrpc: "2.0", id: {}, method: "tools/call", params: { _meta } },
  ];
  for (const call of calls) {
    const response = await fetch(`${api.url}/mcp`, { ...post(JSON.stringify(call)), headers: { ...post("").headers, accept: "application/json, text/event-stream" } });
    expect(await response.text()).not.toContain(secret.slice(2));
  }
  await api.close();
});

it("does not let forged payments use up the facilitator", async () => {
  const facilitator = await startFacilitator(chain.rpcUrl, key(4), "facilitator-token");
  const api = await startApi({ RPC_URL: chain.rpcUrl, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_URL: facilitator.url, X402_FACILITATOR_TOKEN: "facilitator-token" });
  const { payload } = await authorize(api);
  const stranger = privateKeyToAccount(key(9)).address;
  const forged = Array.from({ length: 200 }, () =>
    present({ ...payload, payload: { ...payload.payload, authorization: { ...payload.payload.authorization, from: stranger, nonce: randomNonce() } } }));
  const statuses = await Promise.all(forged.map(async (p) => (await fetch(api.url + WALLET, { headers: p.headers })).status));
  expect(new Set(statuses)).toEqual(new Set([402, 429]));
  // The public limit is 60 requests a minute.
  expect(facilitator.calls.filter((c) => c === "verify").length).toBeLessThanOrEqual(60);
  await api.close();
  facilitator.close();
});
