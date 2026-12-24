import { randomNonce, verifyCanonicalEnvelope, verifyMerkleProof } from "@canon/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import type { Hex, LocalAccount } from "viem";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ACCESS_TYPES } from "../src/access.js";
import { startFacilitator } from "./facilitator.js";
import { type Api, type Chain, USDG, accounts, key, startApi, startChain } from "./harness.js";

let chain: Chain;
let api: Api;
let env: Record<string, string>;
beforeAll(async () => {
  chain = await startChain();
  env = {
    RPC_URL: chain.rpcUrl, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_PRIVATE_KEY: key(4), REGISTRY_ADDRESS: chain.registry,
    STAKING_ADDRESS: chain.staking, TIER_RATE_LIMITS: "100,200,300,400",
  };
  api = await startApi(env);
}, 60_000);
afterAll(async () => {
  await api?.close();
  chain?.stop();
});

const path = `/v1/wallet/state?address=${USDG}`;
const payerClient = (account: LocalAccount = accounts.payer) => new x402Client().register("eip155:4663", new ExactEvmScheme(account));
const balance = (address: string) => chain.read("MockUSDG", "MockUSDG", USDG, "balanceOf", [address]) as Promise<bigint>;
const stats = async () => (await (await fetch(`${api.url}/v1/stats`)).json()) as any;
const get = (headers: Record<string, string> = {}, target = path, base = api.url) => fetch(base + target, { headers });
async function authorize(target = path, account?: LocalAccount, base = api.url) {
  const terms = decodePaymentRequiredHeader((await get({}, target, base)).headers.get("payment-required") as string);
  const payload = await payerClient(account).createPaymentPayload(terms);
  return { terms, payload, header: { "payment-signature": encodePaymentSignatureHeader(payload), "x-canon-retrieval-nonce": randomNonce() } };
}
const authorizationKey = (payload: any) => `eip155:4663:${USDG}:${payload.payload.authorization.from}:${payload.payload.authorization.nonce}`.toLowerCase();

describe("x402 over REST", () => {
  it("asks for payment, and leaves no record of an unpaid request", async () => {
    const response = await get();
    expect(response.status).toBe(402);
    const terms = decodePaymentRequiredHeader(response.headers.get("payment-required") as string);
    expect(terms).toMatchObject({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:4663", asset: USDG, amount: "2000", payTo: chain.vault, extra: { name: "Global Dollar", version: "1" } }] });
    expect(await stats()).toMatchObject({ verifiedCalls: 0, paidCalls: 0, usdgFees: { decimal: "0" } });
  });
  it("validates the request before asking for money", async () => {
    expect((await get({}, "/v1/wallet/state?address=nope")).status).toBe(400);
  });
  it("settles onchain, returns the data and records the payment", async () => {
    const { header } = await authorize();
    const response = await get(header);
    expect(response.status).toBe(200);
    const text = await response.text();
    const envelope = JSON.parse(text);
    expect((await verifyCanonicalEnvelope(envelope, accounts.oracle.address)).valid).toBe(true);
    const settlement = decodePaymentResponseHeader(response.headers.get("payment-response") as string);
    expect(settlement).toMatchObject({ success: true, payer: accounts.payer.address });
    expect((await chain.test.getTransactionReceipt({ hash: settlement.transaction as Hex })).status).toBe("success");
    expect(await balance(chain.vault)).toBe(2000n);
    expect(await stats()).toMatchObject({ verifiedCalls: 1, paidCalls: 1, usdgFees: { decimal: "0.002" } });
    const report = await (await fetch(`${api.url}/v1/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ envelope }) })).json();
    expect(report).toMatchObject({ signature: { valid: true }, paymentReceipt: { status: "paid", transactionHash: settlement.transaction, amount: { decimal: "0.002" } } });

    expect(envelope.attestation).toMatchObject({ paymentTransactionHash: settlement.transaction, paymentAuthorizationNonce: ((await api.store.findReceipt({ id: response.headers.get("x-canon-receipt") as string }))?.payment?.authorizationNonce) });

    const retry = await get(header);
    expect(retry.status).toBe(200);
    expect(await retry.text()).toBe(text);
    for (const name of ["x-canon-receipt", "payment-response"]) expect(retry.headers.get(name)).toBe(response.headers.get(name));
    expect(await stats()).toMatchObject({ verifiedCalls: 1, paidCalls: 1 });
    expect(await balance(chain.vault)).toBe(2000n);
  });
  it("rejects altered terms, forged signatures, poor payers and junk", async () => {
    const before = await balance(chain.vault);
    const { payload } = await authorize();
    const send = (p: object) => get({ "payment-signature": encodePaymentSignatureHeader(p as typeof payload), "x-canon-retrieval-nonce": `0x${"5e".repeat(32)}` });
    expect((await send({ ...payload, accepted: { ...payload.accepted, amount: "1" } })).status).toBe(402);
    const inner = payload.payload as { signature: string; authorization: Record<string, string> };
    // Terms claim the full price while the signed authorization is changed underneath them.
    expect((await send({ ...payload, payload: { ...inner, authorization: { ...inner.authorization, value: "1" } } })).status).toBe(402);
    expect((await send({ ...payload, payload: { ...inner, authorization: { ...inner.authorization, from: accounts.stranger.address } } })).status).toBe(402);
    expect((await get((await authorize(path, accounts.stranger)).header)).status).toBe(402);
    expect((await get({ "payment-signature": "junk" })).status).toBe(400);
    expect((await get({ "payment-signature": Buffer.from("{}").toString("base64") })).status).toBeGreaterThanOrEqual(400);
    expect(await balance(chain.vault)).toBe(before);
    // None of that consumed the genuine authorization.
    expect((await send(payload)).status).toBe(200);
  });
  it("does not charge when no data could be produced", async () => {
    const missing = `/v1/tx/decode?hash=0x${"ab".repeat(32)}`;
    const before = await balance(chain.vault);
    const { header, payload } = await authorize(missing);
    expect((await get(header, missing)).status).toBe(404);
    expect(await balance(chain.vault)).toBe(before);
    const { nonce } = (payload.payload as any).authorization;
    expect(await chain.read("MockUSDG", "MockUSDG", USDG, "authorizationState", [accounts.payer.address, nonce])).toBe(false);
  });
  it("spends one authorization once when requests race", async () => {
    const before = await balance(chain.vault);
    const { header } = await authorize();
    const results = await Promise.all(Array.from({ length: 5 }, () => get(header)));
    expect(results.map((r) => r.status).filter((s) => s !== 200 && s !== 409)).toEqual([]);
    const bodies = await Promise.all(results.filter((r) => r.status === 200).map((r) => r.text()));
    expect(new Set([...bodies, await (await get(header)).text()]).size).toBe(1);
    for (const r of results.filter((r) => r.status === 409)) expect(r.headers.get("retry-after")).toBe("2");
    expect(await balance(chain.vault)).toBe(before + 2000n);
  });
  it("never trusts a facilitator that claims success without a transfer", async () => {
    const before = await stats();
    const { x402ResourceServer } = await import("@x402/core/server");
    const lie = vi.spyOn(x402ResourceServer.prototype, "settlePayment");
    // A made-up success with someone else's genuine transaction hash.
    const real = (await (await fetch(`${api.url}/v1/receipts?paid=true`)).json()) as any;
    lie.mockResolvedValueOnce({ success: true, transaction: real.receipts[0].payment.transactionHash, network: "eip155:4663", payer: accounts.payer.address });
    const { header } = await authorize();
    const refused = await get(header);
    expect(refused.status).toBe(502);
    expect(((await refused.json()) as any).error).toMatchObject({ code: "PAYMENT_ERROR", message: expect.stringMatching(/Do not sign another/) });
    lie.mockRestore();
    expect((await stats()).paidCalls).toBe(before.paidCalls);
  });
  it("recovers a payment that settled although the facilitator reported a failure", async () => {
    const before = await balance(chain.vault);
    const { x402ResourceServer } = await import("@x402/core/server");
    const original = x402ResourceServer.prototype.settlePayment;
    const spy = vi.spyOn(x402ResourceServer.prototype, "settlePayment").mockImplementationOnce(async function (this: any, ...args) {
      await original.apply(this, args);
      throw new Error("connection reset");
    });
    const { header } = await authorize();
    expect((await get(header)).status).toBe(200);
    spy.mockRestore();
    expect(await balance(chain.vault)).toBe(before + 2000n);
  });
});

describe("hosted facilitator protocol, against a local HTTP server", () => {
  let facilitator: Awaited<ReturnType<typeof startFacilitator>>;
  let hosted: Api;
  beforeAll(async () => {
    facilitator = await startFacilitator(chain.rpcUrl, key(4), "secret-token");
    const { X402_FACILITATOR_PRIVATE_KEY: _, ...rest } = env;
    hosted = await startApi({ ...rest, X402_FACILITATOR_URL: facilitator.url, X402_FACILITATOR_TOKEN: "secret-token" });
  });
  afterAll(async () => {
    await hosted.close();
    facilitator.close();
  });
  const paidCalls = async () => ((await (await fetch(`${hosted.url}/v1/stats`)).json()) as any).paidCalls as number;

  it("verifies and settles over HTTP, sending the bearer token", async () => {
    const before = await balance(chain.vault);
    const response = await get((await authorize(path, undefined, hosted.url)).header, path, hosted.url);
    expect(response.status).toBe(200);
    expect(await balance(chain.vault)).toBe(before + 2000n);
    expect(facilitator.calls).toEqual(["supported", "verify", "settle"]);
    expect(facilitator.unauthorized).toBe(0);
  });
  it("does not charge or record anything if verification is down, and the payment still works afterwards", async () => {
    const [funds, paid] = [await balance(chain.vault), await paidCalls()];
    const { header } = await authorize(path, undefined, hosted.url);
    facilitator.failNext("verify", 500);
    expect((await get(header, path, hosted.url)).status).toBe(503);
    expect(await balance(chain.vault)).toBe(funds);
    expect(await paidCalls()).toBe(paid);
    expect((await get(header, path, hosted.url)).status).toBe(200);
    expect(await balance(chain.vault)).toBe(funds + 2000n);
  });
  it("reports an unanswered settlement as unconfirmed, then completes the same payment once", async () => {
    const [funds, paid] = [await balance(chain.vault), await paidCalls()];
    const { header } = await authorize(path, undefined, hosted.url);
    facilitator.failNext("settle", 502);
    const failed = await get(header, path, hosted.url);
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as any).error).toMatchObject({ code: "PAYMENT_ERROR", message: expect.stringMatching(/Retry with the same payment[\s\S]*Do not sign another/) });
    expect(await paidCalls()).toBe(paid);
    expect((await get(header, path, hosted.url)).status).toBe(200);
    expect(await balance(chain.vault)).toBe(funds + 2000n);
    expect((await get(header, path, hosted.url)).status).toBe(200);
    expect(await balance(chain.vault)).toBe(funds + 2000n);
  });
  it("delivers when the transfer landed but the reply was lost", async () => {
    const funds = await balance(chain.vault);
    const { header } = await authorize(path, undefined, hosted.url);
    facilitator.failNext("settle", 502, { afterSettling: true });
    expect((await get(header, path, hosted.url)).status).toBe(200);
    expect(await balance(chain.vault)).toBe(funds + 2000n);
  });
  it("finds the real transfer when the facilitator names the wrong transaction", async () => {
    const funds = await balance(chain.vault);
    const { header } = await authorize(path, undefined, hosted.url);
    const [{ payment: older }] = ((await (await fetch(`${api.url}/v1/receipts?paid=true`)).json()) as any).receipts;
    facilitator.lieAboutNextTransaction(older.transactionHash);
    const response = await get(header, path, hosted.url);
    expect(response.status).toBe(200);
    const { transaction } = decodePaymentResponseHeader(response.headers.get("payment-response") as string);
    expect(transaction).not.toBe(older.transactionHash);
    const [{ payment: saved }] = ((await (await fetch(`${hosted.url}/v1/receipts?paid=true`)).json()) as any).receipts;
    expect(saved.transactionHash).toBe(transaction);
    expect(await balance(chain.vault)).toBe(funds + 2000n);
  });
  it("saves the transaction hash before delivery", async () => {
    const { header, payload } = await authorize(path, undefined, hosted.url);
    const crash = vi.spyOn(hosted.store, "recordSigned").mockRejectedValueOnce(new Error("disk full"));
    const paid = await paidCalls();
    expect((await get(header, path, hosted.url)).status).toBe(502);
    crash.mockRestore();
    expect(await paidCalls()).toBe(paid);
    const row = await hosted.store.findPayment({ authorizationKey: authorizationKey(payload) });
    expect(row).toMatchObject({ status: "settled", transferLogIndex: expect.any(Number), transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
  });
  it("is not ready with a facilitator that does not support this network", async () => {
    const wrong = await startFacilitator(chain.rpcUrl, key(4), "secret-token", "eip155:8453");
    const { X402_FACILITATOR_PRIVATE_KEY: _, ...rest } = env;
    const other = await startApi({ ...rest, X402_FACILITATOR_URL: wrong.url, X402_FACILITATOR_TOKEN: "secret-token" });
    expect((await get({}, path, other.url)).status).toBe(503);
    expect(((await (await fetch(`${other.url}/health`)).json()) as any).payments).toBe("unavailable");
    await other.close();
    wrong.close();
  });
});

describe("access tiers", () => {
  const sign = async (account: LocalAccount, audience = "http://canon.test", at = Math.floor(Date.now() / 1000)) => ({
    "x-canon-wallet": account.address, "x-canon-timestamp": String(at),
    "x-canon-signature": await account.signTypedData({ domain: { name: "CANON Access", version: "1", chainId: 4663 }, types: ACCESS_TYPES, primaryType: "AccessRequest", message: { wallet: account.address, audience, timestamp: BigInt(at) } }),
  });
  it("discounts and raises limits for stakers", async () => {
    await chain.send("Fixtures", "MockToken", chain.stakeToken, "mint", [accounts.payer.address, 1000n]);
    await chain.send("Fixtures", "MockToken", chain.stakeToken, "approve", [chain.staking, 1000n], accounts.payer);
    await chain.send("CanonStaking", "CanonStaking", chain.staking, "stake", [1000n], accounts.payer);
    const priced = async (headers: Record<string, string>) => decodePaymentRequiredHeader((await get(headers)).headers.get("payment-required") as string).accepts[0]?.amount;
    expect(await priced(await sign(accounts.payer))).toBe("1700");
    expect(await priced(await sign(accounts.stranger))).toBe("2000");
  });
  it("raises the request limit for a staker, and drops it soon after they unstake", async () => {
    const limited = await startApi({ RPC_URL: chain.rpcUrl, STAKING_ADDRESS: chain.staking, TIER_RATE_LIMITS: "2,3,5,50" });
    const headers = await sign(accounts.payer);
    const codes = async (count: number, h: Record<string, string>) => {
      const all = [];
      for (let i = 0; i < count; i++) all.push((await get(h, "/v1/oracle/info", limited.url)).status);
      return all;
    };
    expect(await codes(3, {})).toEqual([200, 200, 429]);
    expect(await codes(6, headers)).toEqual([200, 200, 200, 200, 200, 429]); // 1000 staked is tier 2
    expect(await limited.service.access.resolve(headers)).toMatchObject({ tier: 2 });
    await chain.send("CanonStaking", "CanonStaking", chain.staking, "unstake", [1000n], accounts.payer);
    expect(await chain.read("CanonStaking", "CanonStaking", chain.staking, "getTier", [accounts.payer.address])).toBe(0);
    vi.useFakeTimers({ now: Date.now() + 10_001, toFake: ["Date"] });
    expect(await limited.service.access.resolve(headers)).toMatchObject({ tier: 0 });
    vi.useRealTimers();
    await limited.close();
  });
  it("serves higher tiers first when reads are saturated", async () => {
    await chain.send("Fixtures", "MockToken", chain.stakeToken, "approve", [chain.staking, 1000n], accounts.payer);
    await chain.send("CanonStaking", "CanonStaking", chain.staking, "stake", [1000n], accounts.payer);
    const busy = await startApi({ RPC_URL: chain.rpcUrl, STAKING_ADDRESS: chain.staking, MAX_CONCURRENT_READS: "1", TIER_RATE_LIMITS: "100,100,100,100" });
    const headers = await sign(accounts.payer);
    await busy.service.access.resolve(headers);
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const original = busy.service.chain.client.getBlock;
    vi.spyOn(busy.service.chain.client, "getBlock").mockImplementationOnce((async (...args: any[]) => (await gate, (original as any)(...args))) as any);
    const finished: string[] = [];
    const call = (name: string, h: Record<string, string> = {}) => get(h, path, busy.url).then((r) => finished.push(`${name} ${r.status}`));
    const calls = [call("first")];
    const pause = () => new Promise((r) => setTimeout(r, 150));
    await pause();
    calls.push(call("public"));
    await pause();
    calls.push(call("staker", headers));
    await pause();
    open();
    await Promise.all(calls);
    expect(finished).toEqual(["first 200", "staker 200", "public 200"]);
    await busy.close();
  });
  it("rejects bad access signatures", async () => {
    const good = await sign(accounts.payer);
    expect((await get({ ...good, "x-canon-wallet": accounts.stranger.address })).status).toBe(401);
    expect((await get(await sign(accounts.payer, "http://other.test"))).status).toBe(401);
    expect((await get(await sign(accounts.payer, "http://canon.test", 1_700_000_000))).status).toBe(401);
    expect((await get({ "x-canon-wallet": accounts.payer.address })).status).toBe(401);
  });
  it("enforces the public limit", async () => {
    const limited = await startApi({ RPC_URL: chain.rpcUrl, TIER_RATE_LIMITS: "2,3,4,5" });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await get({}, "/v1/oracle/info", limited.url)).status);
    expect(codes).toEqual([200, 200, 429]);
    await limited.close();
  });
});

describe("mcp", () => {
  const connect = async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${api.url}/mcp`)));
    return client;
  };
  it("lists the seven tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["canon_dex_liquidity", "canon_normalize", "canon_oracle_info", "canon_stock_quote", "canon_tx_decode", "canon_verify_receipt", "canon_wallet_state"]);
    expect(tools.find((t) => t.name === "canon_wallet_state")?.inputSchema.properties).toHaveProperty("address");
    await client.close();
  });
  it("charges, answers and verifies through the same handlers", async () => {
    const client = await connect();
    const call = { name: "canon_wallet_state", arguments: { address: accounts.payer.address, tokens: [USDG] } };
    const unpaid = await client.callTool(call);
    expect(unpaid).toMatchObject({ isError: true, structuredContent: { x402Version: 2 } });
    const payment = await payerClient().createPaymentPayload(unpaid.structuredContent as any);
    const open = await client.callTool({ ...call, _meta: { "x402/payment": payment } });
    expect(open).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/retrieval nonce/) }] });
    const _meta = { "x402/payment": payment, "canon/retrieval-nonce": randomNonce() };
    const paid = await client.callTool({ ...call, _meta });
    expect((await client.callTool({ ...call, _meta })).structuredContent).toEqual(paid.structuredContent);
    const wrong = await client.callTool({ ...call, _meta: { ..._meta, "canon/retrieval-nonce": randomNonce() } });
    expect(wrong).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/PAYMENT_MISMATCH/) }] });
    expect(JSON.stringify([paid, wrong])).not.toContain(_meta["canon/retrieval-nonce"]);
    expect(paid.isError).toBeFalsy();
    expect((await verifyCanonicalEnvelope(paid.structuredContent, accounts.oracle.address)).valid).toBe(true);
    expect(paid._meta?.["x402/payment-response"]).toMatchObject({ success: true });
    const report = await client.callTool({ name: "canon_verify_receipt", arguments: { envelope: paid.structuredContent } });
    expect(report.structuredContent).toMatchObject({ signature: { valid: true }, paymentReceipt: { status: "paid" } });
    expect((await client.callTool({ name: "canon_oracle_info", arguments: {} })).structuredContent).toMatchObject({ signer: { authorizedOnchain: true } });
    expect((await client.callTool({ name: "canon_wallet_state", arguments: { address: "0x1" } })).isError).toBe(true);
    await client.close();
  });
  it("rejects foreign origins and unsupported methods", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    expect((await fetch(`${api.url}/mcp`, { method: "POST", headers: { ...headers, origin: "https://evil.example" }, body })).status).toBe(401);
    const allowed = await fetch(`${api.url}/mcp`, { method: "POST", headers: { ...headers, origin: "http://localhost:3000" }, body });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect((await fetch(`${api.url}/mcp`)).status).toBe(405);
  });
});

describe("checkpoints", () => {
  /** A paid receipt waits for its payment's block to be finalized, which takes two more here. */
  const finalize = async () => {
    await chain.test.mine({ blocks: 2 });
    await api.service.payments?.reconcile();
  };
  it("anchors receipts and proves inclusion onchain", async () => {
    expect((await stats()).checkpoint).toEqual({ status: "ok", latest: null });
    await new Promise((r) => setTimeout(r, 5100)); // receipts must be five seconds old
    await finalize();
    const checkpoint = await api.service.checkpoints.commit();
    expect(checkpoint).toMatchObject({ status: "committed", onchainId: "1" });
    expect(await api.service.checkpoints.commit()).toBeNull();
    const { checkpoint: onchain, verifiedCalls } = await stats();
    expect(onchain.latest).toMatchObject({ id: "1", root: checkpoint?.root, leafCount: verifiedCalls });
    const { receipts } = (await (await fetch(`${api.url}/v1/receipts`)).json()) as any;
    for (const { id } of receipts) {
      const { checkpointProof: p } = (await (await fetch(`${api.url}/v1/receipts/${id}`)).json()) as any;
      expect(p.status).toBe("proven");
      expect(verifyMerkleProof(p.leaf, p.proof, p.root)).toBe(true);
    }
  }, 20_000);
  it("finishes a checkpoint whose transaction landed before a crash", async () => {
    await get((await authorize()).header);
    await new Promise((r) => setTimeout(r, 5100));
    await finalize();
    const done = await api.service.checkpoints.commit();
    await api.store.markCheckpoint(done?.id ?? "", { status: "pending", onchainId: null, transactionHash: null });
    expect(await api.service.checkpoints.commit()).toMatchObject({ onchainId: "2", transactionHash: done?.transactionHash });
    expect(await chain.read("CanonRegistry", "CanonRegistry", chain.registry, "checkpointCount")).toBe(2n);
  }, 20_000);
  it("routes the collected fees out of the vault", async () => {
    const collected = await balance(chain.vault);
    const { feeVault: before } = await stats();
    // Counted while still unrouted, and not lost once routed.
    expect(before).toMatchObject({ status: "ok", address: chain.vault, collected: { units: collected.toString() }, routed: { units: "0" }, unrouted: { units: collected.toString() } });
    await chain.send("CanonFeeVault", "CanonFeeVault", chain.vault, "routeFees", []);
    expect(await balance(accounts.stranger.address)).toBe(collected);
    expect((await stats()).feeVault).toMatchObject({ collected: { units: collected.toString() }, routed: { units: collected.toString() }, unrouted: { units: "0" } });
    await get((await authorize()).header);
    expect((await stats()).feeVault).toMatchObject({ collected: { units: (collected + 2000n).toString() }, routed: { units: collected.toString() }, unrouted: { units: "2000" } });
  });
  it("matches the ledger to the vault, and says so when payments go to a plain wallet", async () => {
    const fresh = await chain.deploy("CanonFeeVault", "CanonFeeVault", [accounts.deployer.address, USDG, [{ recipient: accounts.stranger.address, bps: 10_000 }]]);
    const one = await startApi({ ...env, X402_PAY_TO: fresh });
    const read = async (base: string) => (await (await fetch(`${base}/v1/stats`)).json()) as any;
    expect((await read(one.url)).feeVault.collected.units).toBe("0");
    for (let i = 0; i < 2; i++) expect((await get((await authorize(path, undefined, one.url)).header, path, one.url)).status).toBe(200);
    expect((await get({}, path, one.url)).status).toBe(402);
    const after = await read(one.url);
    expect(after.usdgFees.units).toBe("4000");
    expect(after.feeVault.collected.units).toBe(after.usdgFees.units);
    await one.close();
    const wallet = await startApi({ ...env, X402_PAY_TO: accounts.stranger.address });
    expect((await read(wallet.url)).feeVault).toMatchObject({ status: "not_a_fee_vault", collected: null });
    await wallet.close();
  });
});
