import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PARSER_LIMITS, createParser, randomNonce } from "@canon/core";
import type { Address } from "viem";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startFacilitator } from "../facilitator.js";
import { type Chain, USDG, accounts, deployMarket, key, startApi, startChain } from "../harness.js";
import { PRICE, WALLET, authorize, longestFreeze, post, present, send, sleep, submitDirectly, termsOf, vaultBalance } from "./client.js";
import { boot } from "./process.js";
import { openFinding } from "./finding.js";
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
    const parser = createParser({ ...DEFAULT_PARSER_LIMITS, workers: 1, timeoutMs: 400, memoryMb: 48 });
    const options = { format: "json" as const, limit: 1000 };
    const wide = `[${"{},".repeat(330_000)}{}]`;
    await expect(parser.parse(wide, options)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE", message: expect.stringMatching(/memory|seconds/) });
    expect((await parser.parse("[1]", options)).data.records).toEqual([{ value: "1" }]);
    await parser.close();
  });
});

describe("H4: a payer must not be able to drain the gas wallet", () => {
  /** A payment from a contract wallet, whose signature can be anything because its own code checks it. */
  async function fromContract(api: { url: string }, burn: bigint, hide = false) {
    const from = await chain.deploy("Fixtures", "MockWallet", [burn, hide]);
    await chain.send("MockUSDG", "MockUSDG", USDG, "mint", [from, 100_000n]);
    const terms = await termsOf(api);
    const now = Math.floor(Date.now() / 1000);
    const { amount, payTo } = terms.accepts[0]!;
    return present({
      x402Version: 2, resource: terms.resource, accepted: terms.accepts[0],
      payload: { signature: `0x${"11".repeat(70)}`, authorization: { from, to: payTo as Address, value: amount, validAfter: "0", validBefore: String(now + 100), nonce: randomNonce() } },
    });
  }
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
      let status = 0;
      expect(await spentOnGas(async () => (status = (await send(api, p.headers)).status))).toBe(0n);
      expect(status).toBe(402);
    } finally {
      await api.close();
    }
  });
  it("a contract wallet that behaves only in simulations costs about one transfer a time, and is soon refused", async () => {
    const api = await startApi(selfHosted);
    try {
      const p = await fromContract(api, 28_000_000n, true);
      const costs: bigint[] = [];
      for (let i = 0; i < 6; i++) costs.push(await spentOnGas(() => send(api, p.headers)));
      for (const gas of costs.slice(0, 3)) expect(gas).toBeLessThan(120_000n);
      expect(costs[0]).toBeGreaterThan(0n);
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
  openFinding("a pool at 100 times the price, with dust to trade and the largest balance", /reference price is 25600/, async () => {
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
      const price = Number(body.data.reference?.price.decimal ?? 256);
      if (Math.abs(price - 256) > 1) throw new Error(`the signed reference price is ${Math.round(price)}`);
    } finally {
      await api.close();
      chain.stop();
    }
  }, 60_000);
});

describe("M5: CANON must not forget an authorization that can still be spent", () => {
  openFinding("the facilitator settles after CANON gave up", /charged 2000 units and got HTTP 402/, async () => {
    const api = await startApi(hosted);
    try {
      const [p, before] = [await authorize(api), await vaultBalance(chain)];
      vi.spyOn(api.service.chain.client, "getBalance").mockRejectedValueOnce(new Error("source down"));
      expect((await send(api, p.headers)).status).toBeGreaterThanOrEqual(500);
      await submitDirectly(chain, p);
      const { status } = await send(api, p.headers);
      const charged = (await vaultBalance(chain)) - before;
      if (status !== 200) throw new Error(`the payer was charged ${charged} units and got HTTP ${status}`);
      expect(charged).toBe(PRICE);
    } finally {
      await api.close();
    }
  });
});

describe("M8: a payment must not be written off before the chain is final", () => {
  openFinding("the block that proved an expiry disappears, and the payment then lands", /charged 2000 units, got HTTP 402 and the row says void/, async () => {
    const api = await startApi(hosted);
    try {
      const p = await authorize(api, WALLET, undefined, 8);
      facilitator.failNext("settle", 502);
      expect((await send(api, p.headers)).status).toBe(502);
      const [snapshot, before] = [await chain.test.snapshot(), await vaultBalance(chain)];
      const validBefore = Number(p.payload.payload.authorization.validBefore);
      await sleep(Math.max(0, validBefore * 1000 - Date.now()) + 1100);
      await chain.test.mine({ blocks: 1 });
      await api.service.payments?.reconcile();
      // A reorganization replaces that block with one that has the payment, before it expired.
      await chain.test.revert({ id: snapshot });
      await chain.test.setNextBlockTimestamp({ timestamp: BigInt(validBefore - 2) });
      await submitDirectly(chain, p);
      const { status } = await send(api, p.headers);
      const row = await api.store.findPayment({ authorizationKey: p.key });
      const charged = (await vaultBalance(chain)) - before;
      if (status !== 200) throw new Error(`the payer was charged ${charged} units, got HTTP ${status} and the row says ${row?.status}`);
      expect(charged).toBe(PRICE);
    } finally {
      await api.close();
    }
  }, 40_000);
});
