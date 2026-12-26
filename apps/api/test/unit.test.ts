import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { parseEnv } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { PriorityScheduler } from "../src/scheduler.js";
import * as pgSchema from "../src/db/schema.pg.js";
import { type Database, LEASE_MS, Store, RESPONSE_RETENTION_MS, UNSIGNED_RETENTION_MS, openStore } from "../src/db/store.js";

const A = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const KEY = `0x${"11".repeat(32)}`;

describe("configuration", () => {
  it("has working defaults and treats empty values as unset", () => {
    const config = loadConfig({ PORT: "", X402_PAY_TO: "" });
    expect(config.env).toMatchObject({ PORT: 4000, X402_ENFORCE: false, CHAIN_ID: 4663 });
    expect(config.prices["/v1/quote"]).toBe(5000n);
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
    [{ ORACLE_PRIVATE_KEY: KEY, X402_FACILITATOR_PRIVATE_KEY: KEY }, /wallet of its own/],
    [{ CHECKPOINT_PRIVATE_KEY: KEY, X402_FACILITATOR_PRIVATE_KEY: KEY }, /wallet of its own/],
    [{ PRICE_QUOTE: "0.0000001" }, /PRICE_QUOTE/],
    [{ CHECKPOINT_INTERVAL_SECONDS: "60" }, /REGISTRY_ADDRESS/],
    [{ CORS_ORIGINS: "*" }, /CORS_ORIGINS/],
    [{ EQUITY_LISTINGS: "{" }, /EQUITY_LISTINGS/],
    [{ RPC_URL: "https://a.example/one", RPC_URL_SECOND: "https://a.example/two" }, /RPC_URL_SECOND: must be another provider/],
    [{ NODE_ENV: "production", RPC_URL: "https://one.provider.example/k", RPC_URL_SECOND: "https://two.provider.example/k" }, /RPC_URL_SECOND: must be another provider/],
    [{ NODE_ENV: "production", RPC_URL: "http://10.0.0.5:1", RPC_URL_SECOND: "http://10.0.0.5:2" }, /RPC_URL_SECOND: must be another provider/],
  ])("rejects %o", (env, message) => expect(() => loadConfig(env as Record<string, string>)).toThrow(message));
  it("lets the oracle key send checkpoints when no separate key is set", () => {
    const env = { CHECKPOINT_INTERVAL_SECONDS: "60", REGISTRY_ADDRESS: A };
    expect(() => loadConfig({ ...env, ORACLE_PRIVATE_KEY: KEY, RPC_URL: "https://rpc.one.example", RPC_URL_SECOND: "https://rpc.other-one.test" })).not.toThrow();
    expect(() => loadConfig({ ...env, ORACLE_PRIVATE_KEY: KEY, RPC_URL: "http://10.0.0.5:1", RPC_URL_SECOND: "http://11.0.0.5:1" })).not.toThrow();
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

// The first test that opens the built-in Postgres loads all of it, which can take longer than 5 seconds next to other suites.
describe.each([["sqlite", () => openStore(":memory:")], ["postgres", pgStore]] as const)("store on %s", { timeout: 30_000 }, (_, open) => {
  const payment = (n = "1") => ({
    payer: "0xp", authorizationNonce: n, authorizationKey: `k${n}`, signatureHash: "s", requestHash: "r", retrievalHash: "h", endpoint: "/v1/quote", network: "eip155:4663",
    asset: "0xa", payTo: "0xt", amountUnits: "5000", validBefore: 2_000_000_000, claimedAtBlock: "1",
  });
  const call = (issuedAt: number) => ({
    endpoint: "/v1/quote", transport: "rest" as const, payloadHash: "same for all", nonce: randomUUID(), signer: "0xs", signature: randomUUID(), issuedAt, expiresAt: issuedAt + 1000,
    isStale: false, latencyMs: 1, paymentId: null, format: "canon/3",
  });
  const content = (n = "1") => ({ payload: `{"n":${n}}`, payloadHash: `ph${n}`, responseNonce: `rn${n}`, readAt: 1, clientNonce: false });
  const transfer = (tx = "0x1", transferLogIndex = 1) => ({ transactionHash: tx, transferLogIndex, blockNumber: "9" });
  const claimed = async (store: Store, n = "1") => (await store.claimPayment(payment(n), "L")) as NonNullable<Awaited<ReturnType<Store["claimPayment"]>>>;
  const settled = async (store: Store, n = "1", at = transfer(`0x${n}`)) => {
    const { id } = await claimed(store, n);
    await store.preparePayment(id, content(n));
    await store.markSettling(id);
    await store.markSettled(id, at);
    await store.unlease(id, "L");
    return id;
  };

  it("starts at zero, then counts only signed payments", async () => {
    const store = await open();
    expect(await store.stats()).toEqual({ verifiedCalls: 0, paidCalls: 0, feeUnits: 0n, byEndpoint: {} });
    const id = await settled(store);
    await claimed(store, "2");
    expect((await store.stats()).paidCalls).toBe(0);
    await store.recordSigned(id, "{}", call(1_800_000_000_000), "0x1");
    await store.recordCall(call(1_800_000_000_001));
    expect(await store.stats()).toEqual({ verifiedCalls: 2, paidCalls: 1, feeUnits: 5000n, byEndpoint: { "/v1/quote": 2 } });
    await store.close();
  });
  it("claims an authorization once, and leases it to one request at a time", async () => {
    const store = await open();
    const claims = await Promise.all(["A", "B", "C"].map((lease) => store.claimPayment(payment(), lease)));
    const [mine] = claims.filter((c) => c !== null);
    expect(claims.filter((c) => c !== null)).toHaveLength(1);
    const { id, lease } = mine!;
    expect(await store.lease(id, "other")).toBeNull();
    expect((await store.lease(id, lease as string))?.id).toBe(id);
    // A crash: nothing renews the lease, so it lapses.
    vi.useFakeTimers({ now: Date.now() + LEASE_MS + 1000, toFake: ["Date"] });
    expect((await store.lease(id, "other"))?.id).toBe(id);
    vi.useRealTimers();
    await store.close();
  });
  it("keeps the first payload, the first settlement and the first signature", async () => {
    const store = await open();
    const { id } = await claimed(store);
    expect(await store.preparePayment(id, content("1"))).toMatchObject({ status: "prepared", payloadHash: "ph1" });
    expect(await store.preparePayment(id, content("2"))).toMatchObject({ status: "prepared", payloadHash: "ph1", payload: '{"n":1}' });
    await store.voidPayment(id, "too late", "claimed"); // Only a claim can be forgotten.
    expect((await store.markSettling(id)).status).toBe("settling");
    expect(await store.markSettled(id, transfer("0xa"))).toMatchObject({ status: "settled", transactionHash: "0xa" });
    expect(await store.markSettled(id, transfer("0xb"))).toMatchObject({ status: "settled", transactionHash: "0xa" });
    expect((await store.voidPayment(id, "too late", "settling"))?.status).toBe("settled");
    const results = await Promise.all(["first", "second"].map((e) => store.recordSigned(id, e, call(Date.now()), "0xa")));
    expect(new Set(results.map((r) => r.envelope)).size).toBe(1);
    expect(results[0]).toMatchObject({ status: "signed", payload: null, payloadHash: "ph1" });
    expect((await store.stats()).verifiedCalls).toBe(1);
    expect((await store.markSettling(id)).status).toBe("signed");
    await store.close();
  });
  it("accepts several payments from one transaction, but never the same transfer twice", async () => {
    const store = await open();
    await settled(store, "1", transfer("0xbatch", 1));
    await settled(store, "2", transfer("0xbatch", 3));
    await expect(settled(store, "3", transfer("0xbatch", 3))).rejects.toThrow();
    expect(await store.findPayment({ authorizationKey: "k3" })).toMatchObject({ status: "settling", transactionHash: null });
    await store.close();
  });
  it("spends the client's nonce together with the payload, and frees it if the payment is void", async () => {
    const store = await open();
    const [a, b] = [await claimed(store, "1"), await claimed(store, "2")];
    const same = { ...content(), responseNonce: "n", clientNonce: true };
    expect(await store.preparePayment(a.id, same)).toMatchObject({ status: "prepared" });
    expect(await store.preparePayment(b.id, same)).toBe(false);
    expect(await store.findPayment({ id: b.id })).toMatchObject({ status: "claimed", payload: null });
    expect(await store.claimNonce("n")).toBe(false);
    expect(await store.voidPayment(a.id, "expired", "prepared")).toMatchObject({ status: "void", payload: null });
    expect(await store.claimNonce("n")).toBe(true);
    await store.close();
  });
  it("applies the retention policy", async () => {
    const store = await open();
    const [signed, waiting] = [await settled(store, "1"), await settled(store, "2")];
    const at = Date.now();
    await store.recordSigned(signed, "{}", call(at), "0x1");
    await store.saveCandidate({ hash: "c", paymentId: signed, envelope: "{}", transactionHash: "0x1", expiresAt: at + 1000 });
    await store.purge();
    expect(await store.findPayment({ id: signed })).toMatchObject({ envelope: "{}" });
    expect(await store.findCandidate("c")).toMatchObject({ envelope: "{}" });
    // The attestation is over long before that. A payer who never got the text can still fetch it.
    await store.purge(at + RESPONSE_RETENTION_MS - 60_000);
    expect([(await store.findPayment({ id: signed }))?.envelope, (await store.findCandidate("c"))?.envelope]).toEqual(["{}", "{}"]);
    // What was signed for an open payment may be what was decided on, however old it is.
    await store.saveCandidate({ hash: "open", paymentId: waiting, envelope: "{}", transactionHash: "0x2", expiresAt: at + 1000 });
    await store.purge(at + RESPONSE_RETENTION_MS + 60_000);
    expect((await store.findCandidate("open"))?.envelope).toBe("{}");
    expect(await store.findCandidate("c")).toBeNull();
    expect(await store.findPayment({ id: signed })).toMatchObject({ status: "signed", envelope: null, payloadHash: "ph1", transactionHash: "0x1" });
    const overdue = async (later: number) => (await store.overduePayments(10, at + later)).map((p) => p.id);
    // Nobody is owed a refund for a payment that a reorganization could still undo.
    expect(await overdue(UNSIGNED_RETENTION_MS + 60_000)).toEqual([]);
    await store.finalizePayment(waiting, transfer("0x2"));
    expect(await overdue(UNSIGNED_RETENTION_MS - 60_000)).toEqual([]);
    expect(await overdue(UNSIGNED_RETENTION_MS + 60_000)).toEqual([waiting]);
    expect(await store.markRefundDue(waiting)).toMatchObject({ status: "refund_due", payload: null, payloadHash: "ph2", transactionHash: "0x2", failureReason: expect.stringMatching(/retention/) });
    expect((await store.recordSigned(waiting, "late", call(at), "0x2")).status).toBe("refund_due");
    await store.close();
  });
  it("leaves a claimed payment to its payer until it expires, and keeps one that was paid but never served for a later retry", async () => {
    const store = await open();
    const { id } = await claimed(store);
    // It is due once a finalized block is past its expiry, whatever our own clock says.
    const due = async (finalizedTime: bigint) => (await store.unresolvedPayments(10, finalizedTime, 3_000_000_000_000)).map((p) => p.id);
    expect(await due(1_999_999_999n)).toEqual([]);
    expect(await due(2_000_000_000n)).toEqual([id]);
    expect(await store.markSettled(id, transfer())).toMatchObject({ status: "settled", payload: null, transactionHash: "0x1", retainUntil: expect.any(Number) });
    expect(await store.preparePayment(id, content("1"))).toMatchObject({ status: "settled", payloadHash: "ph1", readAt: 1 });
    // What was read may grow too old before it is signed.
    expect(await store.preparePayment(id, { ...content("1"), payloadHash: "newer", readAt: 2 })).toMatchObject({ status: "settled", payloadHash: "newer", readAt: 2 });
    const { id: unspent } = await claimed(store, "2");
    expect(await store.voidPayment(unspent, "expired", "claimed")).toBeNull();
    await store.close();
  });
  it("counts what a payer still has open, and withdraws only an untouched claim", async () => {
    const store = await open();
    const [a, b, other] = [await claimed(store, "1"), await claimed(store, "2"), (await store.claimPayment({ ...payment("3"), payer: "0xq" }, "L"))!];
    await store.claimPayment({ ...payment("4"), validBefore: 1 }, "L"); // Expired, so it can no longer be charged.
    const [first, last] = [a, b].sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1)) as [typeof a, typeof b];
    expect(await store.openPayments(first)).toEqual({ count: 1, units: 5000n });
    expect(await store.openPayments(last)).toEqual({ count: 2, units: 10_000n });
    expect(await store.openPayments(other)).toEqual({ count: 1, units: 5000n });
    await store.withdrawClaim(a.id, "someone else");
    expect(await store.findPayment({ id: a.id })).not.toBeNull();
    await store.withdrawClaim(a.id, "L");
    expect(await store.findPayment({ id: a.id })).toBeNull();
    await store.preparePayment(b.id, content("2"));
    await store.withdrawClaim(b.id, "L");
    expect(await store.findPayment({ id: b.id })).toMatchObject({ status: "prepared" });
    await store.close();
  });
  it("checks each payment once its block is finalized, and undoes one that is gone", async () => {
    const store = await open();
    const [a, b] = [await settled(store, "1", { ...transfer("0x1"), blockNumber: "9" }), await settled(store, "2", { ...transfer("0x2"), blockNumber: "10" })];
    const due = async (block: bigint) => (await store.unfinalPayments(block, Date.now(), 10)).map((p) => p.id);
    expect(await due(9n)).toEqual([a]);
    expect(await due(10n)).toEqual([a, b]);
    await store.recordSigned(a, "{}", call(1000), "0x1");
    await store.recordSigned(b, "{}", call(2000), "0x2");
    await store.recordCall(call(3000));
    const leaves = async () => {
      const checkpoint = await store.createCheckpoint(4000, 10, () => randomUUID());
      return checkpoint?.leafCount ?? 0;
    };
    // A leaf names its payment, so a call waits until that is settled for good. Free calls do not.
    expect(await leaves()).toBe(1);
    await store.finalizePayment(a, { ...transfer("0x1"), blockNumber: "8" });
    expect(await leaves()).toBe(1);
    expect(await store.voidPayment(b, "gone", "signed")).toMatchObject({ status: "reversed", envelope: null, transactionHash: "0x2" });
    // Its envelope names a payment that does not exist, so it is never put on the chain.
    expect(await leaves()).toBe(0);
    expect(await due(10n)).toEqual([]);
    expect((await store.stats()).paidCalls).toBe(1);
    await store.close();
  });
  it("keeps the transaction that a signed response names when the payment moves, and leaves it out of checkpoints", async () => {
    const store = await open();
    const [signed, waiting, still] = [await settled(store, "1"), await settled(store, "2"), await settled(store, "3")];
    await store.recordSigned(signed, "{}", call(1000), "0x1");
    await store.finalizePayment(signed, transfer("0xa"));
    expect(await store.findPayment({ id: signed })).toMatchObject({ status: "signed", transactionHash: "0xa", signedTransactionHash: "0x1", finalizedAt: expect.any(Number) });
    // The decision for a response stands, even if the payment moved just before that was recorded.
    await store.finalizePayment(waiting, transfer("0xb"));
    expect(await store.recordSigned(waiting, "{}", call(1000), "0x2")).toMatchObject({ status: "signed", transactionHash: "0xb", signedTransactionHash: "0x2" });
    await store.finalizePayment(waiting, transfer("0x2"));
    expect(await store.findPayment({ id: waiting })).toMatchObject({ transactionHash: "0x2", signedTransactionHash: null });
    // Another block is not another transaction.
    await store.recordSigned(still, "{}", call(1000), "0x3");
    await store.finalizePayment(still, { ...transfer("0x3"), blockNumber: "12" });
    expect(await store.findPayment({ id: still })).toMatchObject({ blockNumber: "12", signedTransactionHash: null });
    const chosen: (string | undefined)[] = [];
    await store.createCheckpoint(4000, 10, (receipts) => (chosen.push(...receipts.map((r) => r.payment?.id)), "root"));
    expect(chosen.sort()).toEqual([waiting, still].sort());
    await store.close();
  });
  it("keeps one refund for each payment, and lets only the chain end it", async () => {
    const store = await open();
    const [a, b] = [await settled(store, "1"), await settled(store, "2")];
    expect(await store.giveUp(a, "x")).toBeNull();
    for (const id of [a, b]) await store.finalizePayment(id, transfer(id));
    expect(await store.giveUp(a, "x")).toMatchObject({ status: "settled" });
    expect((await store.overduePayments(10)).map((p) => p.id)).toEqual([a]);
    expect(await store.markRefundDue(a)).toMatchObject({ status: "refund_due", payload: null, failureReason: "x" });
    expect(await store.giveUp(a, "x")).toBeNull();
    await store.markRefundDue(b);
    const start = (paymentId: string, nonce: string) => store.startRefund({ paymentId, wallet: "0xw", nonce, requestedBy: "alice", approvedBy: "bob", validBefore: 1 });
    const row = (await start(a, "n1"))!;
    expect(row).toMatchObject({ status: "approved" });
    expect(await start(a, "n2")).toBeNull();
    expect(await start(b, "n1")).toBeNull();
    // Two people working on it at once: one of them is told to look again.
    const moves = await Promise.all([store.moveRefund(row, { status: "signed", signature: "0x1" }), store.moveRefund(row, { status: "signed", signature: "0x2" })]);
    expect(moves.filter(Boolean)).toHaveLength(1);
    expect((await store.submittedRefunds()).map((r) => r.paymentId)).toEqual([a]);
    const at = { refundTransactionHash: "0xr", refundLogIndex: 4 };
    await store.moveRefund((await store.findRefund(a))!, { status: "refunded" });
    expect(await store.findPayment({ id: a })).toMatchObject({ status: "refund_due" });
    expect((await store.unsettledRefunds(9)).map((r) => r.payment.id)).toEqual([a]);
    await store.recordRefunded(a, at);
    expect(await store.unsettledRefunds(9)).toEqual([]);
    expect(await store.findPayment({ id: a })).toMatchObject({ status: "refunded", ...at });
    expect(await store.findRefund(a)).toMatchObject({ status: "refunded" });
    // One transfer cannot stand for two refunds.
    await start(b, "n3");
    await expect(store.recordRefunded(b, at)).rejects.toThrow();
    expect(await store.findPayment({ id: b })).toMatchObject({ status: "refund_due" });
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

describe("migration from canon/1", () => {
  const file = (dialect: string, name: string) => readFileSync(new URL(`../migrations/${dialect}/${name}`, import.meta.url), "utf8").split("--> statement-breakpoint");
  const seed = [
    ...["paid", "settled", "pending", "failed"].map(
      (status) => `INSERT INTO payments (id, payer, authorization_nonce, authorization_key, signature_hash, kind, network, asset, pay_to, amount_units, status, transaction_hash, claimed_at_block, created_at, updated_at)
        VALUES ('${status}', '0xp', '${status}', '${status}', 's', 'tx.decode', 'n', 'a', 't', '5', '${status}', ${status === "paid" ? "'0x1'" : "null"}, '1', 1000000, 1)`,
    ),
    `INSERT INTO calls (id, kind, transport, payload_hash, nonce, signer, signature, issued_at, expires_at, freshness, latency_ms, payment_id) VALUES ('c1', 'stock.quote', 'rest', 'p1', 'n1', 's', 'g1', 5, 6, 'fresh', 1, 'paid')`,
    `INSERT INTO calls (id, kind, transport, payload_hash, nonce, signer, signature, issued_at, expires_at, freshness, latency_ms) VALUES ('c2', 'normalize', 'mcp', 'p2', 'n2', 's', 'g2', 5, 6, 'unknown', 1)`,
  ];
  const run = {
    sqlite: async () => {
      const client = createClient({ url: ":memory:" });
      return { exec: async (q: string) => (await client.execute(q)).rows as unknown as Record<string, unknown>[], close: async () => client.close() };
    },
    pg: async () => {
      const client = new PGlite();
      return { exec: async (q: string) => (await client.query(q)).rows as Record<string, unknown>[], close: () => client.close() };
    },
  };
  it.each(["sqlite", "pg"] as const)("keeps receipts and never hides a payment that was not delivered, on %s", async (dialect) => {
    const db = await run[dialect]();
    for (const statement of [...file(dialect, "0000_init.sql"), ...seed, ...file(dialect, "0001_canon2.sql")]) await db.exec(statement);
    const payments = await db.exec("SELECT id, status, endpoint, valid_before, payload, lease_until FROM payments ORDER BY id");
    expect(payments.map((p) => [p.id, p.status])).toEqual([["failed", "settling"], ["paid", "signed"], ["pending", "settling"], ["settled", "settling"]]);
    for (const p of payments) expect(p).toMatchObject({ endpoint: "/v1/tx/decode", payload: null });
    expect(payments.map((p) => Number(p.valid_before))).toEqual([4600, 4600, 4600, 4600]);
    const calls = await db.exec("SELECT endpoint, is_stale, payload_hash, signature, payment_id FROM calls ORDER BY id");
    expect(calls.map((c) => [c.endpoint, Boolean(c.is_stale), c.payload_hash, c.signature, c.payment_id])).toEqual([["/v1/quote", false, "p1", "g1", "paid"], ["/v1/normalize", true, "p2", "g2", null]]);
    await db.close();
  });
  it.each(["sqlite", "pg"] as const)("0012 changes nothing that an older record says, and calls it what it is, on %s", async (dialect) => {
    const db = await run[dialect]();
    const names = readdirSync(new URL(`../migrations/${dialect}`, import.meta.url)).filter((name) => name.endsWith(".sql")).sort();
    const last = names.indexOf("0012_keepers.sql");
    expect(last).toBe(12);
    for (const statement of [...file(dialect, names[0]!), ...seed, ...names.slice(1, last).flatMap((name) => file(dialect, name))]) if (statement.trim()) await db.exec(statement);
    const all = async () => ({ calls: await db.exec("SELECT * FROM calls ORDER BY id"), payments: await db.exec("SELECT * FROM payments ORDER BY id") });
    const before = await all();
    expect([before.calls.length, before.payments.length]).toEqual([2, 4]);
    for (const statement of file(dialect, names[last]!)) await db.exec(statement);
    const after = await all();
    expect(after.calls.map(({ format, ...rest }) => (expect(format).toBe("canon/2"), { ...rest }))).toEqual(before.calls.map((row) => ({ ...row })));
    expect(after.payments.map(({ release, ...rest }) => (expect(release).toBeNull(), { ...rest }))).toEqual(before.payments.map((row) => ({ ...row })));
    await db.close();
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
  it("holds one caller to its share, and lets others past it", async () => {
    const scheduler = new PriorityScheduler({ concurrency: 4, perCaller: 2, queue: 100, timeoutMs: 1000 });
    const running: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const add = (caller: string) => scheduler.run(0, async () => (running.push(caller), gate), caller);
    const greedy = Array.from({ length: 10 }, () => add("greedy"));
    await expect(add("greedy")).rejects.toMatchObject({ code: "OVERLOADED" });
    const others = [add("a"), add("b"), add("c")];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(running).toEqual(["greedy", "greedy", "a", "b"]);
    release();
    await Promise.all([...greedy, ...others]);
    expect(running.filter((name) => name === "greedy")).toHaveLength(10);
    expect(await scheduler.run(0, async () => "free", "greedy")).toBe("free");
  });
  it("frees its slot when the work fails", async () => {
    const scheduler = new PriorityScheduler({ concurrency: 1, queue: 0, timeoutMs: 50 });
    await expect(scheduler.run(0, () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(await scheduler.run(0, async () => 1)).toBe(1);
  });
});
