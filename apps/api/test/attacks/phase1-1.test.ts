import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type CanonicalEnvelope, receiptLeaf, unixSeconds, verifyCorrection, verifyEnvelopePayment } from "@canon/core";
import { type Hex, zeroHash } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFacilitator } from "../facilitator.js";
import { leafOf } from "../../src/checkpoints.js";
import { type Api, type Chain, USDG, accounts, key, startApi, startChain } from "../harness.js";
import { PRICE, WALLET, authorize, authorizeAs, post, send, sleep, submitDirectly, vaultBalance } from "./client.js";

// Problems that the review of phase 1 found in its fixes, with the inputs that worked then. See docs/SECURITY.md.
let chain: Chain;
let facilitator: Awaited<ReturnType<typeof startFacilitator>>;
let paid: Record<string, string>;
beforeAll(async () => {
  chain = await startChain();
  facilitator = await startFacilitator(chain.rpcUrl, key(4), "facilitator-token");
  paid = { RPC_URL: chain.rpcUrl, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, X402_FACILITATOR_URL: facilitator.url, X402_FACILITATOR_TOKEN: "facilitator-token", TIER_RATE_LIMITS: "9000,9000,9000,9000" };
}, 60_000);
afterAll(() => {
  facilitator?.close();
  chain?.stop();
});

const newPayer = async (units = 0n) => {
  const account = privateKeyToAccount(generatePrivateKey());
  if (units) await chain.send("MockUSDG", "MockUSDG", USDG, "mint", [account.address, units]);
  return account;
};
const rows = (api: Api) => api.store.db.select().from(api.store.t.payments);
const now = () => Math.floor(Date.now() / 1000);

describe("R2: payments that cannot be taken must not cost CANON lasting work", () => {
  /** Costs the caller nothing, because there is no such transaction to decode. */
  const NO_SUCH_TX = `/v1/tx/decode?hash=0x${"ab".repeat(32)}`;

  it("50 wallets without USDG leave nothing behind, and the facilitator is not asked", async () => {
    const api = await startApi(paid);
    try {
      const payments = await Promise.all(Array.from({ length: 50 }, async () => authorize(api, WALLET, undefined, 60, await newPayer())));
      const before = facilitator.calls.filter((c) => c === "verify").length;
      const answers = await Promise.all(payments.map((p) => send(api, p.headers)));
      expect(new Set(answers.map((r) => r.status))).toEqual(new Set([402]));
      expect(answers[0]?.body.error).toMatch(/does not hold/);
      expect(await rows(api)).toEqual([]);
      expect(facilitator.calls.filter((c) => c === "verify").length).toBe(before);
    } finally {
      await api.close();
    }
  });

  it("a wallet that can pay for one call cannot keep more than 10 open, one after another or at once", async () => {
    const api = await startApi(paid);
    try {
      const payer = await newPayer(PRICE);
      const payments = await Promise.all(Array.from({ length: 30 }, () => authorize(api, NO_SUCH_TX, undefined, 60, payer)));
      const answers = [];
      for (const p of payments.slice(0, 15)) answers.push(await send(api, p.headers, NO_SUCH_TX));
      answers.push(...(await Promise.all(payments.slice(15).map((p) => send(api, p.headers, NO_SUCH_TX)))));
      expect(answers.filter((r) => r.status === 404)).toHaveLength(10);
      expect(answers.at(-1)).toMatchObject({ status: 402, body: { error: expect.stringMatching(/still open/) } });
      expect(await rows(api)).toHaveLength(10);
      // The first ones are still honoured.
      expect((await send(api, payments[0]!.headers, NO_SUCH_TX)).status).toBe(404);
    } finally {
      await api.close();
    }
  });

  it("an authorization that has already expired is not kept, even from a payer with the money", async () => {
    const api = await startApi(paid);
    try {
      const p = await authorize(api, NO_SUCH_TX, undefined, 1);
      await sleep(2100);
      expect(await send(api, p.headers, NO_SUCH_TX)).toMatchObject({ status: 402, body: { error: expect.stringMatching(/has expired/) } });
      expect(await rows(api)).toEqual([]);
    } finally {
      await api.close();
    }
  });

  it("a payer with the money can have as many open as it can pay for", async () => {
    const api = await startApi(paid);
    try {
      const payer = await newPayer(15n * PRICE);
      const payments = await Promise.all(Array.from({ length: 15 }, () => authorize(api, NO_SUCH_TX, undefined, 60, payer)));
      const answers = await Promise.all(payments.map((p) => send(api, p.headers, NO_SUCH_TX)));
      expect(answers.map((r) => r.status)).toEqual(payments.map(() => 404));
    } finally {
      await api.close();
    }
  });

  it("a payment that emptied the wallet is still recognized", async () => {
    const api = await startApi(paid);
    try {
      const payer = await newPayer(PRICE);
      const p = await authorize(api, WALLET, undefined, 60, payer);
      facilitator.failNext("verify", 500);
      expect((await send(api, p.headers)).status).toBe(503);
      const before = await vaultBalance(chain);
      await submitDirectly(chain, p);
      expect((await send(api, p.headers)).status).toBe(200);
      expect((await vaultBalance(chain)) - before).toBe(PRICE);
    } finally {
      await api.close();
    }
  });

  it("abandoned payments are looked up once, when a finalized block can decide them", async () => {
    let calls = 0;
    const counter = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body);
      calls += Array.isArray(parsed) ? parsed.length : 1;
      response.writeHead(200, { "content-type": "application/json" }).end(await (await fetch(chain.rpcUrl, post(body))).text());
    });
    await new Promise<void>((resolve) => counter.listen(0, "127.0.0.1", resolve));
    const api = await startApi({ ...paid, RPC_URL: `http://127.0.0.1:${(counter.address() as AddressInfo).port}` });
    try {
      const payments = await Promise.all(Array.from({ length: 10 }, () => authorize(api, NO_SUCH_TX, undefined, 8)));
      for (const p of payments) expect((await send(api, p.headers, NO_SUCH_TX)).status).toBe(404);
      await submitDirectly(chain, payments[0]!);
      const rounds = async (n: number) => {
        calls = 0;
        for (let i = 0; i < n; i++) await api.service.payments?.reconcile();
        return calls;
      };
      await sleep(9100);
      await chain.test.setNextBlockTimestamp({ timestamp: BigInt(now()) }).catch(() => {});
      await chain.test.mine({ blocks: 1 }); // Expired, and not final.
      expect(await rounds(5)).toBeLessThanOrEqual(5); // Only the finalized block itself.
      expect(await rows(api)).toHaveLength(10);
      await chain.test.mine({ blocks: 2 });
      await rounds(2);
      // The one that was taken is kept for a retry, and the others are forgotten.
      expect(await rows(api)).toMatchObject([{ status: "settled", payer: accounts.payer.address }]);
      expect(await rounds(5)).toBeLessThanOrEqual(5);
    } finally {
      await api.close();
      counter.closeAllConnections();
      counter.close();
    }
  }, 40_000);
});

describe("R3: a reorganization must not leave the envelope, receipt and checkpoint telling different stories", () => {
  /** The leaf that anyone holding only the signed envelope works out. */
  const leafOfEnvelope = ({ attestation: a }: CanonicalEnvelope) =>
    receiptLeaf({ payloadHash: a.payloadHash as Hex, nonce: a.nonce as Hex, signer: a.signer as Hex, issuedAt: unixSeconds(a.issuedAt), paymentTransaction: (a.paymentTransactionHash as Hex | null) ?? zeroHash });
  const finalize = async (api: Api) => {
    await sleep(5200); // Receipts must be five seconds old.
    await chain.test.mine({ blocks: 3 });
    await api.service.maintain();
    return api.service.checkpoints.commit();
  };
  const receiptOf = async (api: Api, r: Awaited<ReturnType<typeof send>>) => (await send(api, {}, `/v1/receipts/${r.headers.get("x-canon-receipt")}`)).body;

  it("a payment that moved to another transaction after its response was signed", async () => {
    const api = await startApi({ ...paid, REGISTRY_ADDRESS: chain.registry });
    try {
      const steady = await send(api, (await authorize(api)).headers);
      const p = await authorize(api);
      const snapshot = await chain.test.snapshot();
      const served = await send(api, p.headers);
      const signed = served.body.attestation.paymentTransactionHash;
      await chain.test.revert({ id: snapshot });
      const { transactionHash: landed } = await submitDirectly(chain, p);
      expect(landed).not.toBe(signed);
      const checkpoint = await finalize(api);

      // It was paid for, and the receipt says where, and that the envelope names another transaction.
      const receipt = await receiptOf(api, served);
      expect(receipt.payment).toMatchObject({ status: "paid", final: true, transactionHash: landed, signedTransactionHash: signed });
      // The oracle signed a correction, which anyone can check without asking CANON, and which is what goes on the chain.
      const { correction } = receipt.payment;
      expect(await verifyCorrection(served.body, correction, accounts.oracle.address)).toEqual({ valid: true, paymentTransactionHash: landed, reason: null });
      expect(await verifyEnvelopePayment({ attestation: correction }, chain.test, { asset: USDG, payTo: chain.vault, payer: accounts.payer.address, amount: PRICE })).toMatchObject({ status: "confirmed" });
      expect(receipt.checkpointProof).toMatchObject({ status: "proven", leaf: leafOfEnvelope({ ...served.body, attestation: correction }) });
      expect(checkpoint?.leafCount).toBe(2);
      // It is signed once, and is no new response: it has the same nonce and expires at the same time.
      await api.service.maintain();
      expect((await receiptOf(api, served)).payment.correction).toEqual(correction);
      expect(correction).toMatchObject({ nonce: served.body.attestation.nonce, payloadHash: served.body.attestation.payloadHash, expiresAt: served.body.attestation.expiresAt });
      // Its neighbour is not affected.
      const other = await receiptOf(api, steady);
      expect(other).toMatchObject({ payment: { status: "paid", final: true, signedTransactionHash: null }, checkpointProof: { status: "proven", leaf: leafOfEnvelope(steady.body) } });

      const report = (await (await fetch(`${api.url}/v1/verify`, post(JSON.stringify({ envelope: served.body })))).json()) as any;
      expect(report).toMatchObject({ signature: { valid: true }, paymentReceipt: { signedTransactionHash: signed, transactionHash: landed }, checkpointProof: { status: "proven" } });
      // A retry gets the same signed bytes, and the header names the transaction that exists.
      const again = await send(api, p.headers);
      expect(again).toMatchObject({ status: 200, text: served.text });
      expect(JSON.parse(Buffer.from(again.headers.get("payment-response") as string, "base64").toString())).toMatchObject({ transaction: landed });
      expect((await api.store.stats()).paidCalls).toBe(2);
    } finally {
      await api.close();
    }
  }, 40_000);

  it("a payment that a reorganization undid for good", async () => {
    const api = await startApi({ ...paid, REGISTRY_ADDRESS: chain.registry });
    try {
      const p = await authorize(api, WALLET, undefined, 8);
      const snapshot = await chain.test.snapshot();
      const served = await send(api, p.headers);
      expect(served.status).toBe(200);
      await chain.test.revert({ id: snapshot });
      await sleep(5000);
      await chain.test.setNextBlockTimestamp({ timestamp: BigInt(now() + 5) });
      const checkpoint = await finalize(api);
      expect(await receiptOf(api, served)).toMatchObject({ payment: { status: "reversed" }, checkpointProof: { status: "excluded", reason: expect.stringMatching(/undone/) } });
      expect(checkpoint).toBeNull();
      // Its leaf is still that of the envelope, never one that says the call was free.
      const row = await api.store.findReceipt({ id: served.headers.get("x-canon-receipt") as string });
      expect(leafOf(row!)).toBe(leafOfEnvelope(served.body));
    } finally {
      await api.close();
    }
  }, 40_000);

  it("a payment that moves while its response is being signed is signed for where it is", async () => {
    const api = await startApi(paid);
    try {
      const p = await authorize(api);
      const saveCandidate = api.store.saveCandidate.bind(api.store);
      const moved = `0x${"cd".repeat(32)}`;
      let signatures = 0;
      api.store.saveCandidate = async (candidate) => {
        // Housekeeping finds the payment in another transaction just before the response is decided on.
        if (!signatures++) await api.store.finalizePayment(candidate.paymentId, { transactionHash: moved, transferLogIndex: 0, blockNumber: "1" });
        return saveCandidate(candidate);
      };
      const served = await send(api, p.headers);
      expect(served.status).toBe(200);
      expect(served.body.attestation.paymentTransactionHash).toBe(moved);
      expect(await rows(api)).toMatchObject([{ status: "signed", transactionHash: moved, signedTransactionHash: null }]);
    } finally {
      await api.close();
    }
  });
});

describe("R4: what a settlement can cost the gas wallet, as docs/SECURITY.md states it", () => {
  it("a contract wallet can use far more than a typical transfer without being refused, and never more than the cap", async () => {
    const { X402_FACILITATOR_URL: _, X402_FACILITATOR_TOKEN: __, ...rest } = paid;
    const api = await startApi({ ...rest, X402_FACILITATOR_PRIVATE_KEY: key(4) });
    try {
      /** Gas used by each settlement for a contract wallet that openly burns `burn`. */
      const settle = async (burn: bigint, times: number) => {
        const from = await chain.deploy("Fixtures", "MockWallet", [burn, false]);
        await chain.send("MockUSDG", "MockUSDG", USDG, "mint", [from, BigInt(times) * PRICE]);
        const used: bigint[] = [];
        for (let i = 0; i < times; i++) {
          const { status, body } = await send(api, (await authorizeAs(from, api)).headers);
          expect(status).toBe(200);
          used.push((await chain.test.getTransactionReceipt({ hash: body.attestation.paymentTransactionHash })).gasUsed);
        }
        return used;
      };
      const [typical] = (await settle(0n, 1)) as [bigint];
      const cap = BigInt(api.config.env.X402_MAX_SETTLEMENT_GAS);
      expect(cap).toBe(250_000n);
      expect(typical).toBeLessThan(120_000n);
      // Five in a row: only failed transfers count against a payer.
      for (const gas of await settle(130_000n, 5)) {
        expect(gas).toBeGreaterThan(2n * typical);
        expect(gas).toBeLessThanOrEqual(cap);
      }
    } finally {
      await api.close();
    }
  }, 40_000);
});
