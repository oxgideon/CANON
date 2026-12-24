import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PARSER_LIMITS, createParser } from "@canon/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startFacilitator } from "../facilitator.js";
import { type Api, type Chain, USDG, accounts, deployMarket, key, startApi, startChain } from "../harness.js";
import { PRICE, type Payment, WALLET, authorize, authorizeAs, longestFreeze, post, send, sleep, submitDirectly, vaultBalance } from "./client.js";
import { boot } from "./process.js";
import { SLOW_DOCUMENTS, WIDE_JSON } from "./inputs.js";

// Launch blockers from the security review, with the inputs that worked then. See docs/SECURITY.md.
let chain: Chain;
let facilitator: Awaited<ReturnType<typeof startFacilitator>>;
let hosted: Record<string, string>;
let selfHosted: Record<string, string>;
beforeAll(async () => {
  chain = await startChain();
  facilitator = await startFacilitator(chain.rpcUrl, key(4), "facilitator-token");
  const paid = { RPC_URL: chain.rpcUrl, X402_ENFORCE: "true", X402_PAY_TO: chain.vault, TIER_RATE_LIMITS: "9000,9000,9000,9000" };
  hosted = { ...paid, X402_FACILITATOR_URL: facilitator.url, X402_FACILITATOR_TOKEN: "facilitator-token" };
  selfHosted = { ...paid, X402_FACILITATOR_PRIVATE_KEY: key(4) };
}, 60_000);
afterEach(() => void vi.restoreAllMocks());
afterAll(() => {
  facilitator?.close();
  chain?.stop();
});

const attempt = (url: string, init: RequestInit) => fetch(`${url}/v1/normalize`, init).then(async (r) => (await r.arrayBuffer(), r.status), () => "connection lost");

describe("H1: one small document must not kill the API", () => {
  it("a free 457 KB request, 1 GB heap", async () => {
    const api = await boot({ RPC_URL: chain.rpcUrl }, 1024);
    try {
      expect(await attempt(api.url, post(WIDE_JSON))).toBe(413);
      expect(await api.alive()).toBe("alive");
      expect((await fetch(`${api.url}/health`)).status).toBe(200);
    } finally {
      api.kill();
    }
  }, 60_000);
  it("three paid requests, repeated with the same unspent authorizations, 2 GB heap", async () => {
    const file = join(tmpdir(), `canon-${randomUUID()}.db`);
    const api = await boot({ ...hosted, DATABASE_URL: `file:${file}` }, 2048);
    try {
      const before = await vaultBalance(chain);
      const payments = await Promise.all([1, 2, 3].map(() => authorize(api, "/v1/normalize", post(WIDE_JSON))));
      const volley = () => Promise.all(payments.map((p) => attempt(api.url, { ...post(WIDE_JSON), headers: { ...post("").headers, ...p.headers } })));
      expect(await volley()).toEqual([413, 413, 413]);
      expect(await volley()).toEqual([413, 413, 413]);
      expect(await api.alive()).toBe("alive");
      expect(await vaultBalance(chain)).toBe(before);
    } finally {
      api.kill();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
    }
  }, 90_000);
});

describe("H2: small documents must not freeze the API", () => {
  for (const [name, body] of Object.entries(SLOW_DOCUMENTS))
    it(name, async () => {
      const api = await startApi({ RPC_URL: chain.rpcUrl });
      try {
        let status: number | string = 0;
        const freeze = await longestFreeze(async () => (status = await attempt(api.url, post(body))));
        if (freeze > 500) throw new Error(`the API was frozen for ${Math.round(freeze)} ms`);
        expect([200, 413, 422]).toContain(status);
      } finally {
        await api.close();
      }
    }, 60_000);
  it("stops a document that is too slow or too large for a worker, and keeps answering", async () => {
    const parser = createParser({ ...DEFAULT_PARSER_LIMITS, workers: 1, timeoutMs: 300, memoryMb: 64 });
    const options = { format: "json" as const, limit: 1000 };
    const wide = `[${"{},".repeat(1_500_000)}{}]`;
    await expect(parser.parse(wide, options)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE", message: expect.stringMatching(/memory|seconds/) });
    expect((await parser.parse("[1]", options)).data.records).toEqual([{ value: "1" }]);
    await parser.close();
  });
});

describe("H4: a payer must not be able to drain the gas wallet", () => {
  /** A payment from a contract wallet, whose signature can be anything because its own code checks it. */
  async function contractWallet(burn: bigint, onlyWhenReal = false) {
    const from = await chain.deploy("Fixtures", "MockWallet", [burn, onlyWhenReal]);
    await chain.send("MockUSDG", "MockUSDG", USDG, "mint", [from, 1_000_000n]);
    return from;
  }
  const fromContract = async (api: { url: string }, burn: bigint) => authorizeAs(await contractWallet(burn), api);
  const spentOnGas = async (work: () => Promise<unknown>) => {
    const wallet = { address: accounts.facilitator.address };
    const before = await chain.test.getBalance(wallet);
    await work();
    return (before - (await chain.test.getBalance(wallet))) / (await chain.test.getGasPrice());
  };
  it("a contract wallet whose signature check burns 28 million gas is refused for free", async () => {
    const api = await startApi(selfHosted);
    try {
      const p = await fromContract(api, 28_000_000n);
      let answer: Awaited<ReturnType<typeof send>> | undefined;
      expect(await spentOnGas(async () => (answer = await send(api, p.headers)))).toBe(0n);
      // Not a 402. The authorization is still good, so a second one could be charged as well.
      expect(answer).toMatchObject({ status: 502, body: { error: { code: "PAYMENT_ERROR" }, payment: { status: "not_submitted" } } });
    } finally {
      await api.close();
    }
  });
  it("a contract wallet that behaves only in simulations costs about one transfer a time, and is soon refused", async () => {
    const api = await startApi(selfHosted);
    try {
      const wallet = await contractWallet(28_000_000n, true);
      const costs: bigint[] = [];
      for (let i = 0; i < 6; i++) {
        const p = await authorizeAs(wallet, api);
        // Asking again with the same payment does not send it again.
        costs.push(await spentOnGas(async () => (await send(api, p.headers), await send(api, p.headers))));
      }
      for (const gas of costs.slice(0, 3)) {
        expect(gas).toBeGreaterThan(0n);
        expect(gas).toBeLessThan(120_000n);
      }
      expect(costs.slice(3)).toEqual([0n, 0n, 0n]);
    } finally {
      await api.close();
    }
  }, 40_000);
  it("an honest contract wallet can still pay", async () => {
    const api = await startApi(selfHosted);
    try {
      expect((await send(api, (await fromContract(api, 0n)).headers)).status).toBe(200);
    } finally {
      await api.close();
    }
  });
});

describe("H5: a pool anyone can create must not set the signed reference price", () => {
  it("a pool at 100 times the price, with dust to trade and the largest balance", async () => {
    const chain = await startChain(); // Its own, because this moves the clock.
    const market = await deployMarket(chain);
    await chain.test.mine({ blocks: 50 });
    const api = await startApi({ ...market.env, RPC_URL: chain.rpcUrl });
    try {
      const Q96 = 2n ** 96n;
      const stockIs0 = market.stock.toLowerCase() < USDG.toLowerCase();
      const evil = await chain.deploy("Fixtures", "MockV3Pool", [stockIs0 ? (Q96 * 160n) / 1_000_000n : (Q96 * 1_000_000n) / 160n, 1n, 500]);
      await chain.send("Fixtures", "MockVenues", market.env.UNISWAP_V3_FACTORY, "setPool", [market.stock, USDG, 500, evil]);
      await chain.send("MockUSDG", "MockUSDG", USDG, "mint", [evil, 701_000_000n]);
      const { body } = await send(api, {}, `/v1/dex/liquidity?token=${market.stock}`);
      expect(body.data.pools.map((p: any) => p.pool)).toContain(evil);
      expect(body.data.reference).toBeNull();
      expect(body.validation).toMatchObject({ status: "passed_with_warnings", warnings: [{ code: "reference_pools_disagree", field: "reference" }] });
    } finally {
      await api.close();
      chain.stop();
    }
  }, 60_000);
});

/** Waits until the authorization has expired, by our clock and by the chain's, which reorganizations can set back. */
async function expire({ payload }: Payment) {
  const validBefore = Number(payload.payload.authorization.validBefore);
  await sleep(Math.max(0, validBefore * 1000 - Date.now()) + 1100);
  await chain.test.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(Date.now() / 1000)) }).catch(() => {}); // Refused if it is later already.
  await chain.test.mine({ blocks: 1 });
}

describe("M5: CANON must not forget an authorization that can still be spent", () => {
  /** A paid call whose data cannot be read, so that nothing is submitted. */
  const failed = async (api: Api, seconds?: number) => {
    const p = await authorize(api, WALLET, undefined, seconds);
    vi.spyOn(api.service.chain.client, "getBalance").mockRejectedValueOnce(new Error("source down"));
    expect((await send(api, p.headers)).status).toBeGreaterThanOrEqual(500);
    return p;
  };
  it("the facilitator settles after CANON gave up, and the payer still gets the response", async () => {
    const api = await startApi(hosted);
    try {
      const before = await vaultBalance(chain);
      const p = await failed(api);
      await submitDirectly(chain, p);
      const { status, body } = await send(api, p.headers);
      expect(status).toBe(200);
      expect(body.attestation.paymentAuthorizationNonce).toBe(p.payload.payload.authorization.nonce);
      expect((await vaultBalance(chain)) - before).toBe(PRICE);
    } finally {
      await api.close();
    }
  });
  it("the same, when the facilitator's check fails instead", async () => {
    const api = await startApi(hosted);
    try {
      const p = await authorize(api);
      facilitator.failNext("verify", 500);
      expect((await send(api, p.headers)).status).toBe(503);
      await submitDirectly(chain, p);
      expect((await send(api, p.headers)).status).toBe(200);
    } finally {
      await api.close();
    }
  });
  it("a payer who never comes back can still get a response if it was charged, and is forgotten if not", async () => {
    const api = await startApi(hosted);
    try {
      const [charged, unspent] = [await failed(api, 8), await failed(api, 8)];
      await submitDirectly(chain, charged);
      const find = (p: typeof charged) => api.store.findPayment({ authorizationKey: p.key });
      await api.service.maintain();
      expect([(await find(charged))?.status, (await find(unspent))?.status]).toEqual(["claimed", "claimed"]);
      await expire(unspent);
      await chain.test.mine({ blocks: 2 });
      await api.service.maintain();
      expect(await find(charged)).toMatchObject({ status: "settled", payload: null, transactionHash: expect.stringMatching(/^0x/) });
      expect(await find(unspent)).toBeNull();
      // The payment expired and was finalized, but the money is gone, so the payer still gets what it paid for.
      const late = await send(api, charged.headers);
      expect([late.status, Date.parse(late.body.attestation?.expiresAt) > Date.now()]).toEqual([200, true]);
    } finally {
      await api.close();
    }
  }, 40_000);
});

describe("M8: a payment must not be decided before the chain is final", () => {
  it("the block that proved an expiry disappears, and the payment then lands", async () => {
    const api = await startApi(hosted);
    try {
      const p = await authorize(api, WALLET, undefined, 8);
      facilitator.failNext("settle", 502);
      expect((await send(api, p.headers)).status).toBe(502);
      const [snapshot, before] = [await chain.test.snapshot(), await vaultBalance(chain)];
      const validBefore = Number(p.payload.payload.authorization.validBefore);
      await expire(p);
      await api.service.payments?.reconcile();
      // A reorganization replaces that block with one that has the payment, before it expired.
      await chain.test.revert({ id: snapshot });
      await chain.test.setNextBlockTimestamp({ timestamp: BigInt(validBefore - 2) });
      await submitDirectly(chain, p);
      expect((await send(api, p.headers)).status).toBe(200);
      expect((await vaultBalance(chain)) - before).toBe(PRICE);
    } finally {
      await api.close();
    }
  }, 40_000);
  it("a reorganization undoes a payment that was already served, or already counted", async () => {
    const file = `file:${join(tmpdir(), `canon-${randomUUID()}.db`)}`;
    const api = await startApi({ ...hosted, DATABASE_URL: file });
    try {
      const [served, counted] = [await authorize(api, WALLET, undefined, 10), await authorize(api, WALLET, undefined, 10)];
      const snapshot = await chain.test.snapshot();
      const first = await send(api, served.headers);
      vi.spyOn(api.store, "recordSigned").mockRejectedValueOnce(new Error("process died"));
      expect((await send(api, counted.headers)).status).toBe(502);
      const find = (p: typeof served) => api.store.findPayment({ authorizationKey: p.key });
      const receipt = async () => (await send(api, {}, `/v1/receipts/${first.headers.get("x-canon-receipt")}`)).body.payment;
      expect([(await find(served))?.status, (await find(counted))?.status]).toEqual(["signed", "settled"]);
      expect(await receipt()).toMatchObject({ status: "paid", final: false });

      await chain.test.revert({ id: snapshot }); // Both payments are gone.
      // A payment that vanished is not signed for. It settles again first.
      const again = await send(api, counted.headers);
      expect(again.status).toBe(200);
      const landed = await find(counted);
      expect(landed?.transactionHash).toBe(again.body.attestation.paymentTransactionHash);
      expect(await chain.test.getTransactionReceipt({ hash: landed?.transactionHash as `0x${string}` })).toMatchObject({ status: "success" });

      await expire(served);
      await chain.test.mine({ blocks: 2 });
      await api.service.payments?.reconcile();
      expect(await find(served)).toMatchObject({ status: "reversed", envelope: null });
      expect(await find(counted)).toMatchObject({ status: "signed", finalizedAt: expect.any(Number) });
      expect(await receipt()).toMatchObject({ status: "reversed" });
      expect((await api.store.stats()).paidCalls).toBe(1);
      expect(await send(api, served.headers)).toMatchObject({ status: 410, body: { error: { message: expect.stringMatching(/undid its payment/) } } });
    } finally {
      await api.close();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(file.slice(5) + suffix, { force: true });
    }
  }, 40_000);
  it("nothing can be written off through a node that knows no finalized blocks", async () => {
    const api = await startApi(hosted);
    const { client } = api.service.chain;
    const getBlock = client.getBlock;
    vi.spyOn(client, "getBlock").mockImplementation((async (args: any) => (args.blockTag === "finalized" ? Promise.reject(new Error("unsupported tag")) : getBlock(args))) as never);
    await expect(api.service.payments?.ready()).rejects.toThrow();
    expect((await fetch(api.url + WALLET)).status).toBe(503);
    await api.close();
  });
});
