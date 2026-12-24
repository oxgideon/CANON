import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { PriorityScheduler } from "../src/scheduler.js";
import * as pgSchema from "../src/db/schema.pg.js";
import { type Database, Store, openStore } from "../src/db/store.js";

const A = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const KEY = `0x${"11".repeat(32)}`;

describe("configuration", () => {
  it("has working defaults and treats empty values as unset", () => {
    const config = loadConfig({ PORT: "", X402_PAY_TO: "" });
    expect(config.env).toMatchObject({ PORT: 4000, X402_ENFORCE: false, CHAIN_ID: 4663 });
    expect(config.prices["stock.quote"]).toBe(5000n);
  });
  it("documents every setting in .env.example, and the example loads", () => {
    const example = parseEnv(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8"));
    const config = loadConfig(example as Record<string, string>);
    for (const name of Object.keys(loadConfig({ ...example, ...Object.fromEntries(Object.keys(config.env).map((k) => [k, ""])) }).env)) expect(example, name).toHaveProperty(name);
  });
  it.each([
    [{ X402_ENFORCE: "true" }, /X402_PAY_TO/],
    [{ X402_ENFORCE: "true", X402_PAY_TO: A }, /exactly one/],
    [{ X402_ENFORCE: "true", X402_PAY_TO: A, X402_FACILITATOR_URL: "https://f.example", X402_FACILITATOR_PRIVATE_KEY: KEY }, /exactly one/],
    [{ NODE_ENV: "production" }, /ORACLE_PRIVATE_KEY[\s\S]*PUBLIC_API_URL/],
    [{ PRICE_QUOTE: "0.0000001" }, /PRICE_QUOTE/],
    [{ CHECKPOINT_INTERVAL_SECONDS: "60" }, /REGISTRY_ADDRESS/],
    [{ CORS_ORIGINS: "*" }, /CORS_ORIGINS/],
    [{ EQUITY_LISTINGS: "{" }, /EQUITY_LISTINGS/],
  ])("rejects %o", (env, message) => expect(() => loadConfig(env as Record<string, string>)).toThrow(message));
  it("lets the oracle key send checkpoints when no separate key is set", () => {
    const env = { CHECKPOINT_INTERVAL_SECONDS: "60", REGISTRY_ADDRESS: A };
    expect(() => loadConfig(env)).toThrow(/ORACLE_PRIVATE_KEY/);
    expect(() => loadConfig({ ...env, ORACLE_PRIVATE_KEY: KEY })).not.toThrow();
    expect(() => loadConfig({ ...env, CHECKPOINT_PRIVATE_KEY: KEY })).not.toThrow();
  });
  it("never prints a rejected secret", () => {
    try {
      loadConfig({ ORACLE_PRIVATE_KEY: "0xsecret-value" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toMatch(/ORACLE_PRIVATE_KEY/);
      expect((error as Error).message).not.toMatch(/secret-value/);
    }
  });
});

async function pgStore() {
  const client = new PGlite();
  const db = drizzle(client, { schema: pgSchema });
  await migrate(db, { migrationsFolder: new URL("../migrations/pg", import.meta.url).pathname });
  return new Store(db as unknown as Database, pgSchema as never, () => client.close());
}

describe.each([["sqlite", () => openStore(":memory:")], ["postgres", pgStore]] as const)("store on %s", (_, open) => {
  const payment = (n = "1") => ({
    payer: "0xp", authorizationNonce: n, authorizationKey: `k${n}`, signatureHash: "s", kind: "stock.quote", network: "eip155:4663", asset: "0xa", payTo: "0xt", amountUnits: "5000", claimedAtBlock: "1",
  });
  const call = (issuedAt: number, paymentId: string | null = null) => ({
    kind: "stock.quote", transport: "rest" as const, payloadHash: randomUUID(), nonce: randomUUID(), signer: "0xs", signature: "0x", issuedAt, expiresAt: issuedAt + 1, freshness: "fresh", latencyMs: 1, paymentId,
  });

  it("starts at zero, then counts only confirmed payments", async () => {
    const store = await open();
    expect(await store.stats()).toEqual({ verifiedCalls: 0, paidCalls: 0, feeUnits: 0n, byKind: {} });
    const first = await store.claimPayment(payment("1"));
    await store.claimPayment(payment("2"));
    if (first.outcome !== "new") throw new Error("expected a new claim");
    expect((await store.stats()).paidCalls).toBe(0);
    await store.recordCall(call(1_800_000_000_000, first.payment.id), { transactionHash: "0x1", blockNumber: "9" });
    await store.recordCall(call(1_800_000_000_001));
    expect(await store.stats()).toEqual({ verifiedCalls: 2, paidCalls: 1, feeUnits: 5000n, byKind: { "stock.quote": 2 } });
    await store.close();
  });
  it("lets an authorization be spent once", async () => {
    const store = await open();
    const claims = await Promise.all([1, 2, 3].map(() => store.claimPayment(payment())));
    expect(claims.map((c) => c.outcome).sort()).toEqual(["busy", "busy", "new"]);
    const mine = claims.find((c) => c.outcome === "new");
    if (mine?.outcome !== "new") throw new Error("unreachable");
    await store.updatePayment(mine.payment.id, { status: "settled" });
    expect((await store.claimPayment({ ...payment(), signatureHash: "forged" })).outcome).toBe("used");
    expect((await store.claimPayment({ ...payment(), kind: "normalize" })).outcome).toBe("used");
    expect((await store.claimPayment(payment())).outcome).toBe("resumed");
    await store.updatePayment(mine.payment.id, { status: "paid" });
    expect((await store.claimPayment(payment())).outcome).toBe("used");
    expect(await store.claimNonce("n")).toBe(true);
    expect(await store.claimNonce("n")).toBe(false);
    await store.close();
  });
  it("pages receipts and assigns each call to one checkpoint", async () => {
    const store = await open();
    for (let i = 0; i < 5; i++) await store.recordCall(call(1000 + Math.floor(i / 2)));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.listReceipts({ limit: 2, cursor });
      seen.push(...page.receipts.map((r) => r.call.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(new Set(seen).size).toBe(5);
    const first = await store.createCheckpoint(1001, 100, () => "r1");
    expect(first).toMatchObject({ leafCount: 4, periodStart: 1, periodEnd: 1 });
    expect((await store.pendingCheckpoint())?.id).toBe(first?.id);
    expect((await store.checkpointCalls(first?.id ?? "")).map((r) => r.call.leafIndex)).toEqual([0, 1, 2, 3]);
    expect((await store.createCheckpoint(9999, 100, () => "r2"))?.leafCount).toBe(1);
    expect(await store.createCheckpoint(9999, 100, () => "r3")).toBeNull();
    await store.close();
  });
});

describe("priority scheduler", () => {
  const setup = (limits: Partial<PriorityScheduler["limits"]> = {}) => {
    let clock = 0;
    const scheduler = new PriorityScheduler({ concurrency: 1, queue: 10, timeoutMs: 1000, ...limits }, () => clock);
    const order: string[] = [];
    let release = () => {};
    const blocker = scheduler.run(0, () => new Promise<void>((resolve) => (release = resolve)));
    const add = (name: string, tier: number) => scheduler.run(tier, async () => void order.push(name));
    return { order, add, blocker, open: () => release(), tick: (ms: number) => (clock += ms) };
  };
  it("runs higher tiers first, and equal tiers in order of arrival", async () => {
    const s = setup();
    const all = [s.add("a0", 0), s.add("b2", 2), s.add("c0", 0), s.add("d3", 3), s.add("e2", 2)];
    s.open();
    await Promise.all([s.blocker, ...all]);
    expect(s.order).toEqual(["d3", "b2", "e2", "a0", "c0"]);
  });
  it("does not starve the public tier", async () => {
    const s = setup();
    const old = s.add("public", 0);
    s.tick(6001);
    const late = s.add("institutional", 3);
    s.open();
    await Promise.all([s.blocker, old, late]);
    expect(s.order).toEqual(["public", "institutional"]);
  });
  it("turns away the lowest tier when full, and anything that waits too long", async () => {
    const s = setup({ queue: 1, timeoutMs: 50 });
    const low = s.add("low", 0);
    const high = s.add("high", 1);
    await expect(low).rejects.toMatchObject({ code: "OVERLOADED", status: 503 });
    await expect(high).rejects.toMatchObject({ code: "OVERLOADED" });
    s.open();
    await s.blocker;
    await s.add("after", 0);
    expect(s.order).toEqual(["after"]);
  });
  // Documents a limit, not a goal: see "Running several API instances" in docs/DEPLOYMENT.md.
  it("orders only its own queue, so a second instance can serve a lower tier first", async () => {
    const [busy, idle] = [setup(), setup()];
    idle.open();
    await idle.blocker;
    const high = busy.add("institutional", 3);
    await idle.add("public", 0);
    expect(idle.order).toEqual(["public"]);
    expect(busy.order).toEqual([]);
    busy.open();
    await Promise.all([busy.blocker, high]);
  });
  it("frees its slot when the work fails", async () => {
    const scheduler = new PriorityScheduler({ concurrency: 1, queue: 0, timeoutMs: 50 });
    await expect(scheduler.run(0, () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(await scheduler.run(0, async () => 1)).toBe(1);
  });
});
