import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CanonicalEnvelope, randomNonce, checkAttestation, verifyEnvelopePayment } from "@canon/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { eq } from "drizzle-orm";
import { type Address, type Hex, encodeFunctionData, erc20Abi, parseAbi, parseSignature } from "viem";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PaymentRow, Store } from "../src/db/store.js";
import { startFacilitator } from "./facilitator.js";
import { type Api, type Chain, USDG, accounts, key, signPayment, startApi, startChain } from "./harness.js";

// Everything that can go wrong between asking and receiving. The chain, signatures and settlements are real, on a local chain.
const PRICE = 2000n;
const { payer, stranger } = accounts;
let chain: Chain;
let facilitator: Awaited<ReturnType<typeof startFacilitator>>;
let batcher: Address;
let env: Record<string, string>;
let api: Api;
const files: string[] = [];
const database = () => {
  const file = join(tmpdir(), `canon-${randomUUID()}.db`);
  files.push(file);
  return `file:${file}`;
};

beforeAll(async () => {
  chain = await startChain();
  facilitator = await startFacilitator(chain.rpcUrl, key(4), "t");
  batcher = await chain.deploy("Fixtures", "MockBatcher", []);
  env = { RPC_URL: chain.rpcUrl, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_URL: facilitator.url, X402_FACILITATOR_TOKEN: "t", TIER_RATE_LIMITS: "1000,1000,1000,1000" };
  api = await startApi(env);
}, 60_000);
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
afterAll(async () => {
  await api?.close();
  facilitator?.close();
  chain?.stop();
  for (const file of files) for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
});

const walletPath = (address: string = USDG) => `/v1/wallet/state?address=${address}`;
const vault = () => chain.read("MockUSDG", "MockUSDG", USDG, "balanceOf", [chain.vault]) as Promise<bigint>;
interface Payment {
  path: string;
  payload: any;
  secret: string;
  headers: Record<string, string>;
  nonce: Hex;
  key: string;
}
async function authorize(path = walletPath(), base = api, seconds?: number): Promise<Payment> {
  const terms = decodePaymentRequiredHeader((await fetch(base.url + path)).headers.get("payment-required") as string);
  const { payload, retrievalNonce: secret } = await signPayment(terms, payer, seconds);
  const { nonce, from } = payload.payload.authorization;
  return { path, payload, secret, nonce, headers: { "payment-signature": encodePaymentSignatureHeader(payload), "x-canon-retrieval-nonce": secret }, key: `eip155:4663:${USDG}:${from}:${nonce}`.toLowerCase() };
}
async function send(p: Payment, base = api, headers: Record<string, string> = {}, path = p.path) {
  const response = await fetch(base.url + path, { headers: { ...p.headers, ...headers } });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as any, headers: response.headers };
}
const row = async (p: Payment, store: Store = api.store) => (await store.findPayment({ authorizationKey: p.key })) as PaymentRow;
/** A payment that CANON has submitted without getting an answer, and that has not reached the chain. */
async function unanswered(p: Payment, base = api) {
  facilitator.failNext("settle", 502);
  expect(await send(p, base)).toMatchObject({ status: 502, body: { error: { code: "PAYMENT_ERROR" } } });
  expect((await row(p, base.store)).status).toBe("settling");
  return p;
}

const tokenAbi = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "function cancelAuthorization(address authorizer, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);
const domain = { name: "Global Dollar", version: "1", chainId: 4663, verifyingContract: USDG } as const;
const transferCall = (from: Address, to: Address, value: bigint, validAfter: bigint, validBefore: bigint, nonce: Hex, signature: Hex) =>
  encodeFunctionData({ abi: tokenAbi, functionName: "transferWithAuthorization", args: [from, to, value, validAfter, validBefore, nonce, signature] });
async function signedTransfer(to: Address, value: bigint, nonce = randomNonce() as Hex): Promise<Hex> {
  const message = { from: payer.address, to, value, validAfter: 0n, validBefore: 9_999_999_999n, nonce };
  const types = { TransferWithAuthorization: [["from", "address"], ["to", "address"], ["value", "uint256"], ["validAfter", "uint256"], ["validBefore", "uint256"], ["nonce", "bytes32"]].map(([name, type]) => ({ name: name as string, type: type as string })) };
  return transferCall(payer.address, to, value, 0n, 9_999_999_999n, nonce, await payer.signTypedData({ domain, types, primaryType: "TransferWithAuthorization", message }));
}
const genuine = ({ payload: { payload: { authorization: a, signature } } }: Payment): Hex =>
  transferCall(a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, signature);
const batch = (...calls: Hex[]) => chain.send("Fixtures", "MockBatcher", batcher, "run", [calls.map(() => USDG), calls]);
/** The chain finalizes a block once two more follow it. */
const finalize = () => chain.test.mine({ blocks: 2 });
/** Not decided yet, and the payer is not told to pay again. */
const undecided = { status: 502, body: { error: { code: "PAYMENT_ERROR", message: expect.stringMatching(/certain only once the chain has finalized/) } } };
const verified = async (envelope: CanonicalEnvelope, signer = accounts.oracle.address) => expect((await checkAttestation(envelope, signer)).reason).toBeNull();

describe("attributing payments inside shared transactions", () => {
  it("finds the exact transfer among unrelated authorizations and other transfers", async () => {
    const p = await unanswered(await authorize());
    const before = await vault();
    await chain.send("MockUSDG", "MockUSDG", USDG, "approve", [batcher, 10_000n], payer);
    const plain = encodeFunctionData({ abi: erc20Abi, functionName: "transferFrom", args: [payer.address, chain.vault, PRICE] });
    // The same amount also moves from payer to vault just before and just after, without CANON's authorization.
    const receipt = await batch(await signedTransfer(stranger.address, 5n), plain, genuine(p), plain, await signedTransfer(chain.vault, PRICE - 1n));
    const { status, body } = await send(p);
    expect(status).toBe(200);
    await verified(body);
    expect(body.attestation).toMatchObject({ paymentTransactionHash: receipt.transactionHash, paymentAuthorizationNonce: p.nonce });
    // Logs: used, transfer, transfer, used, transfer.
    expect((await row(p)).transferLogIndex).toBe(4);
    expect(await vault()).toBe(before + 4n * PRICE - 1n);
    expect(await verifyEnvelopePayment(body, chain.test as never, { asset: USDG, payTo: chain.vault as Address, payer: payer.address, amount: PRICE })).toMatchObject({ status: "confirmed" });
  });
  it("serves each of several genuine payments that share one transaction", async () => {
    const [a, b] = [await unanswered(await authorize()), await unanswered(await authorize(walletPath(payer.address)))];
    const before = await vault();
    const receipt = await batch(genuine(a), genuine(b));
    const [first, second] = [await send(a), await send(b)];
    for (const [p, r] of [[a, first], [b, second]] as const) {
      expect(r.status).toBe(200);
      await verified(r.body);
      expect(r.body.attestation).toMatchObject({ paymentTransactionHash: receipt.transactionHash, paymentAuthorizationNonce: p.nonce });
    }
    expect((await row(a)).transferLogIndex).not.toBe((await row(b)).transferLogIndex);
    expect(await vault()).toBe(before + 2n * PRICE);
  });
  it("does not let a worthless authorization with the same nonce borrow another payment", async () => {
    const [cheat, honest] = [await unanswered(await authorize()), await unanswered(await authorize())];
    const before = await vault();
    // The payer spends the nonce shown to CANON on a transfer to self, beside one genuine payment.
    await batch(await signedTransfer(payer.address, 0n, cheat.nonce), genuine(honest));
    expect(await send(cheat)).toMatchObject(undecided);
    await finalize();
    expect(await send(cheat)).toMatchObject({ status: 402, body: { error: expect.stringMatching(/spent on something else/) } });
    expect((await send(honest)).status).toBe(200);
    expect(await row(cheat)).toMatchObject({ status: "void", payload: null });
    expect(await vault()).toBe(before + PRICE);
  });
  it("refuses an authorization that was spent on another recipient", async () => {
    const p = await unanswered(await authorize());
    await batch(await signedTransfer(stranger.address, PRICE, p.nonce), await signedTransfer(chain.vault, PRICE));
    expect(await send(p)).toMatchObject(undecided);
    await finalize();
    expect((await send(p)).status).toBe(402);
    expect((await row(p)).status).toBe("void");
  });
  it.each([["a smaller amount", PRICE - 1n], ["a larger amount", PRICE + 1n]] as const)("delivers nothing for %s that reached the vault, and never says that nothing was charged", async (_, value) => {
    const p = await unanswered(await authorize());
    await batch(await signedTransfer(chain.vault, value, p.nonce), await signedTransfer(chain.vault, PRICE));
    const early = await send(p);
    expect(early.status).not.toBe(200);
    expect((early.body as any).payment.status).not.toBe("never_charged_final");
    await finalize();
    await api.service.payments?.reconcile();
    for (let i = 0; i < 2; i++) expect(await send(p)).toMatchObject({ status: 409, body: { error: { code: "PAYMENT_HELD", message: expect.stringContaining(`${value} units instead of the ${PRICE}`) }, payment: { status: "charged_final" } } });
    expect(await row(p)).toMatchObject({ status: "paid_otherwise", paidUnits: String(value), envelope: null });
    // Money came in, so an operator finds it on the list.
    expect((await api.store.unsignedPayments()).map((r) => r.authorizationNonce)).toContain(p.nonce);
  });
  it("gives at most one response per authorization and per transfer, over everything above", async () => {
    const rows = await api.store.db.select().from(api.store.t.payments);
    const signed = rows.filter((r) => r.status === "signed");
    expect(signed.length).toBeGreaterThanOrEqual(4);
    expect(new Set(signed.map((r) => `${r.transactionHash}:${r.transferLogIndex}`)).size).toBe(signed.length);
    expect(new Set(rows.map((r) => r.authorizationKey)).size).toBe(rows.length);
    const calls = await api.store.db.select().from(api.store.t.calls);
    expect(calls.map((c) => c.paymentId).sort()).toEqual(signed.map((r) => r.id).sort());
  });
});

describe("a payment that never happens", () => {
  it("is void once the payer cancels it, and only then asks for a new one", async () => {
    const p = await unanswered(await authorize());
    const { r, s, v } = parseSignature(await payer.signTypedData({
      domain, primaryType: "CancelAuthorization", message: { authorizer: payer.address, nonce: p.nonce },
      types: { CancelAuthorization: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }] },
    }));
    await batch(encodeFunctionData({ abi: tokenAbi, functionName: "cancelAuthorization", args: [payer.address, p.nonce, Number(v), r, s] }));
    expect(await send(p)).toMatchObject(undecided);
    await finalize();
    expect(await send(p)).toMatchObject({ status: 402, body: { error: expect.stringMatching(/cancelled/) } });
    expect(await send(p)).toMatchObject({ status: 402 });
  });
  it("is void once it has expired unused by the chain's clock, not before, and frees the client's nonce", async () => {
    const mine = { "x-canon-nonce": randomNonce() };
    const p = await authorize(walletPath(), api, 8);
    facilitator.failNext("settle", 502);
    expect((await send(p, api, mine)).status).toBe(502);
    await api.service.payments?.reconcile();
    expect((await row(p)).status).toBe("settling");
    await new Promise((r) => setTimeout(r, Math.max(0, p.payload.payload.authorization.validBefore * 1000 - Date.now()) + 1100));
    await chain.test.mine({ blocks: 1 });
    await api.service.payments?.reconcile();
    expect((await row(p)).status).toBe("settling");
    expect(await send(p, api, mine)).toMatchObject(undecided);
    await finalize();
    const settles = facilitator.calls.filter((c) => c === "settle").length;
    await api.service.payments?.reconcile();
    expect(await row(p)).toMatchObject({ status: "void", failureReason: "the authorization expired unused", payload: null });
    expect(facilitator.calls.filter((c) => c === "settle")).toHaveLength(settles);
    expect((await send(p, api, mine)).status).toBe(402);
    const again = await send(await authorize(), api, mine);
    expect(again).toMatchObject({ status: 200, body: { attestation: { nonce: mine["x-canon-nonce"] } } });
  }, 20_000);
  it("is refused at once if it could stay open for long, and stays usable by the payer", async () => {
    await expect(authorize(walletPath(), api, 3600)).rejects.toThrow(/900 is the most/); // The client does not even sign it.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_480_000);
    const p = await authorize().finally(() => clock.mockRestore());
    expect(await send(p)).toMatchObject({ status: 402, body: { error: expect.stringMatching(/within 900 seconds/) } });
    expect(await row(p)).toBeNull();
  });
});

describe("confirmations", () => {
  it("counts a payment only at the required depth, and survives a reorganization before that", async () => {
    const deep = await startApi({ ...env, X402_CONFIRMATIONS: "3" });
    const p = await unanswered(await authorize(walletPath(), deep), deep);
    const look = async () => (await deep.service.payments?.reconcile(), row(p, deep.store));
    const snapshot = await chain.test.snapshot();
    await batch(genuine(p));
    await chain.test.mine({ blocks: 1 });
    expect((await look()).status).toBe("settling");
    await chain.test.revert({ id: snapshot }); // The block with the payment is gone.
    expect((await look()).status).toBe("settling");
    const receipt = await batch(genuine(p));
    await chain.test.mine({ blocks: 2 });
    expect(await look()).toMatchObject({ status: "settled", transactionHash: receipt.transactionHash });
    expect((await send(p, deep)).status).toBe(200);
    await deep.close();
  });
});

describe("recovery after a crash", () => {
  /** Makes a store step fail before or after it takes effect. */
  const crash = (store: Store, step: keyof Store, when: "before" | "after") => {
    const original = (store[step] as (...args: unknown[]) => Promise<unknown>).bind(store);
    vi.spyOn(store, step as "ping").mockImplementationOnce((async (...args: unknown[]) => {
      if (when === "after") await original(...args);
      throw new Error("process died");
    }) as never);
    // A dead process cleans up nothing.
    vi.spyOn(store, "unlease").mockResolvedValue();
  };
  it.each([
    ["claimed", "preparePayment", "before", 1],
    ["prepared", "markSettling", "before", 0],
    ["settling", "markSettling", "after", 0],
    ["settling", "markSettled", "before", 0],
    ["settled", "markSettled", "after", 0],
    ["settled", "recordSigned", "before", 0],
    ["signed", "recordSigned", "after", 0],
  ] as const)("continues from %s (%s, %s) with the saved response and one charge", async (status, step, when, reads) => {
    const file = database();
    const first = await startApi({ ...env, DATABASE_URL: file });
    const [p, before] = [await authorize(walletPath(payer.address), first), await vault()];
    crash(first.store, step, when);
    const failed = await send(p, first);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const left = await row(p, first.store);
    expect(left.status).toBe(status);
    await first.close();
    vi.restoreAllMocks();
    const charged = (await vault()) - before;

    // The data changes, the price changes, and where the money has moved the facilitator is gone too.
    await chain.send("MockUSDG", "MockUSDG", USDG, "mint", [payer.address, 1n]);
    const second = await startApi({ ...env, DATABASE_URL: file, PRICE_WALLET: "0.004", ...(charged && { X402_FACILITATOR_URL: "http://127.0.0.1:1" }) });
    const sources = vi.spyOn(second.service.chain.client, "getBalance");
    if (status !== "signed") {
      expect(await send(p, second)).toMatchObject({ status: 409, body: { error: { code: "PAYMENT_IN_PROGRESS" } } });
      await second.store.db.update(second.store.t.payments).set({ leaseUntil: 0 }).where(eq(second.store.t.payments.id, left.id)); // The lease lapses.
    }
    let recovered = await send(p, second);
    // The housekeeping done at startup may be looking at it.
    for (let i = 0; i < 20 && recovered.status === 409; i++) recovered = await new Promise((r) => setTimeout(r, 50)).then(() => send(p, second));
    expect(recovered.status).toBe(200);
    await verified(recovered.body);
    expect(sources).toHaveBeenCalledTimes(reads);
    if (left.payloadHash) expect(recovered.body.attestation).toMatchObject({ payloadHash: left.payloadHash, nonce: left.responseNonce });
    expect(await vault()).toBe(before + PRICE);
    // And from then on it is the same bytes for ever, over either transport.
    expect((await send(p, second)).text).toBe(recovered.text);
    expect(await second.store.stats()).toMatchObject({ verifiedCalls: 1, paidCalls: 1 });
    expect(await vault()).toBe(before + PRICE);
    await second.close();
  }, 20_000);

  it("settles in the background without the payer, who can collect later", async () => {
    const p = await unanswered(await authorize());
    await batch(genuine(p));
    const settles = facilitator.calls.length;
    await api.service.maintain();
    expect((await row(p)).status).toBe("settled");
    expect(facilitator.calls).toHaveLength(settles);
    const sources = vi.spyOn(api.service.chain.client, "getBalance");
    expect((await send(p)).status).toBe(200);
    expect(sources).not.toHaveBeenCalled();
  });
  it("returns the same response over MCP as over REST", async () => {
    const p = await authorize();
    const rest = await send(p);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${api.url}/mcp`)));
    const mcp = await client.callTool({ name: "canon_wallet_state", arguments: { address: USDG }, _meta: { "x402/payment": p.payload, "canon/retrieval-nonce": p.secret } });
    expect(mcp.structuredContent).toEqual(rest.body);
    await client.close();
  });
  it("does not charge if signing is broken, and recovers if it breaks after payment", async () => {
    const [p, before] = [await authorize(), await vault()];
    const { signer } = api.service;
    const original = signer.signTypedData;
    const spy = vi.spyOn(signer, "signTypedData").mockRejectedValueOnce(new Error("no key"));
    expect((await send(p)).status).toBe(500);
    expect(await vault()).toBe(before);
    expect((await row(p)).status).toBe("claimed");
    // The trial signature works, the real one does not.
    spy.mockImplementationOnce(original as never).mockRejectedValueOnce(new Error("no key"));
    expect(await send(p)).toMatchObject({ status: 502, body: { error: { code: "PAYMENT_ERROR", message: expect.stringMatching(/cannot be charged twice/) } } });
    const { payloadHash } = await row(p);
    expect(await vault()).toBe(before + PRICE);
    expect((await send(p)).body.attestation.payloadHash).toBe(payloadHash);
    expect(await vault()).toBe(before + PRICE);
  });
  it("lets a new signer finish an old payment, but never re-signs a finished one", async () => {
    const file = database();
    const first = await startApi({ ...env, DATABASE_URL: file });
    const [done, waiting] = [await authorize(walletPath(), first), await authorize(walletPath(), first)];
    const original = await send(done, first);
    crash(first.store, "recordSigned", "before");
    await send(waiting, first);
    await first.store.db.update(first.store.t.payments).set({ leaseUntil: 0 });
    await first.close();
    const second = await startApi({ ...env, DATABASE_URL: file, ORACLE_PRIVATE_KEY: key(6) });
    expect((await send(done, second)).text).toBe(original.text);
    // The new process looks at open payments when it starts, and may be busy with this one.
    let finished = await send(waiting, second);
    for (let i = 0; i < 50 && finished.body.error?.code === "PAYMENT_IN_PROGRESS"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      finished = await send(waiting, second);
    }
    await verified(finished.body, stranger.address);
    await second.close();
  });
  it("never signs a saved payload that was altered", async () => {
    const p = await unanswered(await authorize());
    await batch(genuine(p));
    const { payload } = await row(p);
    await api.store.db.update(api.store.t.payments).set({ payload: (payload as string).replace('"accountType":"contract"', '"accountType":"wallet"') }).where(eq(api.store.t.payments.authorizationKey, p.key));
    expect((await send(p)).status).toBe(502);
    expect((await row(p)).status).toBe("settled");
  });
});

describe("the retrieval nonce", () => {
  it("is required with every payment, and nothing is charged or recorded without it", async () => {
    const [p, before] = [await authorize(), await vault()];
    const mine = randomNonce();
    const bad: Record<string, string>[] = [{ "x-canon-retrieval-nonce": "" }, { "x-canon-retrieval-nonce": "0x12" }, { "x-canon-retrieval-nonce": `0x${"00".repeat(32)}` }, { "x-canon-retrieval-nonce": p.nonce }, { "x-canon-retrieval-nonce": mine, "x-canon-nonce": mine }];
    for (const headers of bad) expect((await send(p, api, headers)).status, JSON.stringify(headers)).toBe(400);
    const { "x-canon-retrieval-nonce": _, ...without } = p.headers;
    expect((await fetch(api.url + p.path, { headers: without })).status).toBe(400);
    expect(await row(p)).toBeNull();
    expect(await vault()).toBe(before);
    expect((await send(p)).status).toBe(200);
  });
  it("guards the response in every state, without saying what was wrong or what state it is in", async () => {
    const [signed, settling] = [await authorize(), await unanswered(await authorize())];
    expect((await send(signed)).status).toBe(200);
    const answers = new Set<string>();
    for (const p of [signed, settling]) {
      const others = [
        await send(p, api, { "x-canon-retrieval-nonce": randomNonce() }), // Someone who copied the payment from the chain.
        await send(p, api, {}, walletPath(payer.address)), // Another question for the same money.
        await send(p, api, { "x-canon-nonce": randomNonce() }),
        await send(p, api, { "payment-signature": encodePaymentSignatureHeader({ ...p.payload, payload: { ...p.payload.payload, signature: `0x${"11".repeat(65)}` } }) }),
      ];
      for (const o of others) {
        expect(o.status).toBe(403);
        const { requestId: _, payment: { authorizationNonce, validBefore, ...payment }, error } = o.body;
        // These two only repeat what the caller sent.
        expect([authorizationNonce, Date.parse(validBefore) / 1000]).toEqual([p.nonce, Number(p.payload.payload.authorization.validBefore)]);
        answers.add(JSON.stringify({ error, payment }));
      }
    }
    expect(answers.size).toBe(1);
    expect((await send(settling)).status).toBe(200);
  });
  it("appears in no response, receipt, stored row or log line", async () => {
    const lines: string[] = [];
    const file = database();
    const logged = await startApi({ ...env, DATABASE_URL: file, LOG_LEVEL: "trace" }, { write: (line) => void lines.push(line) });
    const p = await authorize(walletPath(), logged);
    const seen: string[] = [];
    facilitator.failNext("settle", 502);
    seen.push((await send(p, logged)).text); // An error is logged on the way.
    seen.push((await send(p, logged)).text);
    seen.push((await send(p, logged, { "x-canon-nonce": randomNonce() })).text);
    seen.push((await send({ ...p, headers: { ...p.headers, "x-canon-retrieval-nonce": `${p.secret}00` } }, logged)).text);
    for (const path of ["/v1/receipts", "/v1/stats", "/v1/oracle/info", `/v1/receipts/${(await logged.store.listReceipts({ limit: 1 })).receipts[0]?.call.id}`]) seen.push(await (await fetch(logged.url + path)).text());
    seen.push(JSON.stringify(await logged.store.db.select().from(logged.store.t.payments)), JSON.stringify(await logged.store.db.select().from(logged.store.t.nonces)));
    await logged.close();
    expect(lines.length).toBeGreaterThan(5);
    expect(seen.join()).toContain("canon/3");
    const everything = [...seen, ...lines].join("\n").toLowerCase();
    expect(everything).not.toContain(p.secret.slice(2));
    expect(lines.join()).not.toContain(p.headers["payment-signature"]);
  });
  it("cannot be combined with a response nonce that was used before, and then nothing is charged", async () => {
    const mine = { "x-canon-nonce": randomNonce() };
    expect((await send(await authorize(), api, mine)).status).toBe(200);
    const [p, before] = [await authorize(), await vault()];
    expect(await send(p, api, mine)).toMatchObject({ status: 409, body: { error: { code: "NONCE_REUSED" } } });
    expect(await vault()).toBe(before);
    expect((await row(p)).status).toBe("claimed");
  });
});

describe("retention and refunds", () => {
  it("gives a payer who lost the answer the same bytes for 30 days, then 410, and does not charge or sign again", async () => {
    const [p, before] = [await authorize(), await vault()];
    const first = await send(p);
    expect(first.status).toBe(200);
    for (const later of [301_000, 29 * 86_400_000]) {
      vi.useFakeTimers({ now: Date.now() + later, toFake: ["Date"] });
      await api.service.maintain();
      const again = await send(p);
      vi.useRealTimers();
      expect(again).toMatchObject({ status: 200, body: first.body });
    }
    vi.useFakeTimers({ now: Date.now() + 30 * 86_400_000 + 1_000, toFake: ["Date"] });
    expect(await send(p)).toMatchObject({ status: 410, body: { error: { code: "RESPONSE_EXPIRED", message: expect.stringMatching(/was charged, in transaction 0x.*cannot be charged again/) } } });
    await api.service.maintain();
    vi.useRealTimers();
    expect(await row(p)).toMatchObject({ status: "signed", envelope: null, payload: null });
    expect((await send(p)).status).toBe(410);
    expect(await vault()).toBe(before + PRICE);
  });
  it("turns an uncollected payment into a refund that is due, and sends none", async () => {
    const pay = async () => {
      const p = await unanswered(await authorize());
      await batch(genuine(p));
      await api.service.maintain();
      return { p, id: (await row(p)).id };
    };
    const [a, b] = [await pay(), await pay()];
    expect(await api.store.giveUp(b.id, "too early")).toBeNull();
    await finalize();
    await api.service.maintain();
    const held = async () => (await chain.read("MockUSDG", "MockUSDG", USDG, "balanceOf", [payer.address])) as bigint;

    // Thirty days pass for one of them. The operator closes the other early.
    const funds = await held();
    const { payments } = api.store.t;
    await api.store.db.update(payments).set({ retainUntil: Date.now() - 1 }).where(eq(payments.id, a.id));
    await api.store.giveUp(b.id, "signer lost");
    await api.service.maintain();
    for (const { p } of [a, b]) {
      expect(await send(p)).toMatchObject({ status: 410, body: { error: { code: "REFUND_DUE", message: expect.stringMatching(/by hand/) } } });
      expect(await row(p)).toMatchObject({ status: "refund_due", payload: null, payloadHash: expect.stringMatching(/^0x/), transactionHash: expect.stringMatching(/^0x/) });
    }
    // No code path sends one.
    await api.service.maintain();
    expect(await held()).toBe(funds);
  });
});
