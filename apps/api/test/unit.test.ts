import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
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
