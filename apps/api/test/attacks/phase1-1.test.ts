import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFacilitator } from "../facilitator.js";
import { type Api, type Chain, USDG, accounts, key, startApi, startChain } from "../harness.js";
import { PRICE, WALLET, authorize, post, send, sleep, submitDirectly, vaultBalance } from "./client.js";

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
      await rounds(1);
      // The one that was taken is owed back, and the others are forgotten.
      expect(await rows(api)).toMatchObject([{ status: "refund_due", payer: accounts.payer.address }]);
      expect(await rounds(5)).toBeLessThanOrEqual(5);
    } finally {
      await api.close();
      counter.closeAllConnections();
      counter.close();
    }
  }, 40_000);
});
