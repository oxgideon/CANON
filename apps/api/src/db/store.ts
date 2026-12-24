import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { type SQL, and, asc, count, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import * as pgSchema from "./schema.pg.js";
import * as sqliteSchema from "./schema.sqlite.js";

type Schema = typeof sqliteSchema;
/**
 * Queries are written once, against the SQLite types. Both schemas have the same columns and JavaScript
 * value types, and only SQL common to both databases is used. The store tests run against each.
 */
export type Database = LibSQLDatabase<Schema>;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

export type PaymentRow = Schema["payments"]["$inferSelect"];
export type CallRow = Schema["calls"]["$inferSelect"];
export type CheckpointRow = Schema["checkpoints"]["$inferSelect"];
export interface Receipt {
  call: CallRow;
  payment: PaymentRow | null;
  checkpoint: CheckpointRow | null;
}

const folder = (dialect: string) => fileURLToPath(new URL(`../../migrations/${dialect}`, import.meta.url));

export async function openStore(url: string): Promise<Store> {
  if (url.startsWith("postgres")) {
    const { default: pg } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    const pool = new pg.Pool({ connectionString: url, max: 10 });
    const db = drizzle(pool, { schema: pgSchema });
    await migrate(db, { migrationsFolder: folder("pg") });
    return new Store(db as unknown as Database, pgSchema as unknown as Schema, () => pool.end());
  }
  const { createClient } = await import("@libsql/client");
  const { drizzle } = await import("drizzle-orm/libsql");
  const { migrate } = await import("drizzle-orm/libsql/migrator");
  const client = createClient({ url });
  if (url.startsWith("file:")) await client.execute("PRAGMA journal_mode = WAL");
  const db = drizzle(client, { schema: sqliteSchema });
  await migrate(db, { migrationsFolder: folder("sqlite") });
  return new Store(db, sqliteSchema, async () => client.close());
}

export type Claim =
  | { outcome: "new"; payment: PaymentRow }
  /** An earlier attempt with this authorization did not finish, and may have moved money. */
  | { outcome: "resumed"; payment: PaymentRow }
  | { outcome: "used" }
  | { outcome: "busy" };

/** Longer than any request can take (queue, read, facilitator and confirmation limits together), so a live one is never resumed. */
const ABANDONED_MS = 300_000;

export class Store {
  constructor(
    readonly db: Database,
    readonly t: Schema,
    readonly close: () => Promise<void>,
  ) {}

  async ping(): Promise<void> {
    await this.db.select({ n: count() }).from(this.t.checkpoints);
  }

  /** Returns false if the nonce was ever used. */
  async claimNonce(nonce: string): Promise<boolean> {
    const rows = await this.db.insert(this.t.nonces).values({ nonce, createdAt: Date.now() }).onConflictDoNothing().returning();
    return rows.length === 1;
  }

  async releaseNonce(nonce: string): Promise<void> {
    await this.db.delete(this.t.nonces).where(eq(this.t.nonces.nonce, nonce));
  }

  /** Takes exclusive hold of an authorization, so concurrent requests cannot both spend it. */
  async claimPayment(input: Omit<PaymentRow, "id" | "status" | "transactionHash" | "blockNumber" | "failureReason" | "createdAt" | "updatedAt">): Promise<Claim> {
    const { payments } = this.t;
    const now = Date.now();
    const [created] = await this.db
      .insert(payments)
      .values({ ...input, id: randomUUID(), status: "pending", createdAt: now, updatedAt: now })
      .onConflictDoNothing()
      .returning();
    if (created) return { outcome: "new", payment: created };
    const [existing] = await this.db.select().from(payments).where(eq(payments.authorizationKey, input.authorizationKey));
    if (!existing) return { outcome: "busy" };
    // The payer and nonce become public once settled. Only the holder of the original request may resume it.
    if (existing.status === "paid" || existing.signatureHash !== input.signatureHash || existing.kind !== input.kind) return { outcome: "used" };
    const [resumed] = await this.db
      .update(payments)
      .set({ status: "pending", updatedAt: now })
      .where(
        and(
          eq(payments.id, existing.id),
          eq(payments.updatedAt, existing.updatedAt),
          or(inArray(payments.status, ["settled", "failed"]), and(eq(payments.status, "pending"), lt(payments.updatedAt, now - ABANDONED_MS))),
        ),
      )
      .returning();
    return resumed ? { outcome: "resumed", payment: resumed } : { outcome: "busy" };
  }

  async updatePayment(id: string, change: Partial<Pick<PaymentRow, "status" | "transactionHash" | "blockNumber" | "failureReason">>): Promise<void> {
    await this.db.update(this.t.payments).set({ ...change, updatedAt: Date.now() }).where(eq(this.t.payments.id, id));
  }

  async findPayment(authorizationNonce: string): Promise<PaymentRow | null> {
    const [row] = await this.db.select().from(this.t.payments).where(eq(this.t.payments.authorizationNonce, authorizationNonce.toLowerCase())).limit(1);
    return row ?? null;
  }

  /** Forgets an authorization that was never submitted for settlement, so the payer can use it again. */
  async releasePayment(id: string): Promise<void> {
    await this.db.delete(this.t.payments).where(and(eq(this.t.payments.id, id), eq(this.t.payments.status, "pending")));
  }

  /** Records a delivered response, together with its confirmed payment if there was one. */
  async recordCall(call: Omit<CallRow, "id" | "checkpointId" | "leafIndex">, paid?: { transactionHash: string; blockNumber: string }): Promise<string> {
    const id = randomUUID();
    await this.db.transaction(async (tx) => {
      if (call.paymentId && paid)
        await tx.update(this.t.payments).set({ ...paid, status: "paid", failureReason: null, updatedAt: Date.now() }).where(eq(this.t.payments.id, call.paymentId));
      await tx.insert(this.t.calls).values({ ...call, id });
    });
    return id;
  }

  async stats() {
    const { calls, payments } = this.t;
    const [[all], [paid], kinds] = await Promise.all([
      this.db.select({ n: count() }).from(calls),
      this.db
        .select({ n: count(), units: sql<string | null>`cast(sum(cast(${payments.amountUnits} as numeric)) as text)` })
        .from(payments)
        .innerJoin(calls, eq(calls.paymentId, payments.id))
        .where(eq(payments.status, "paid")),
      this.db.select({ kind: calls.kind, n: count() }).from(calls).groupBy(calls.kind),
    ]);
    return {
      verifiedCalls: all?.n ?? 0,
      paidCalls: paid?.n ?? 0,
      feeUnits: BigInt(paid?.units ?? 0),
      byKind: Object.fromEntries(kinds.map((k) => [k.kind, k.n])),
    };
  }

  #receipts(where: SQL | undefined, limit: number): Promise<Receipt[]> {
    const { calls, payments, checkpoints } = this.t;
    return this.db
      .select({ call: calls, payment: payments, checkpoint: checkpoints })
      .from(calls)
      .leftJoin(payments, eq(calls.paymentId, payments.id))
      .leftJoin(checkpoints, eq(calls.checkpointId, checkpoints.id))
      .where(where)
      .orderBy(desc(calls.issuedAt), desc(calls.id))
      .limit(limit);
  }

  async listReceipts(options: { limit: number; cursor?: string; kind?: string; paid?: boolean }): Promise<{ receipts: Receipt[]; nextCursor: string | null }> {
    const { calls } = this.t;
    const filters: (SQL | undefined)[] = [];
    if (options.cursor) {
      const [last] = await this.db.select({ issuedAt: calls.issuedAt, id: calls.id }).from(calls).where(eq(calls.id, options.cursor));
      if (!last) return { receipts: [], nextCursor: null };
      filters.push(or(lt(calls.issuedAt, last.issuedAt), and(eq(calls.issuedAt, last.issuedAt), lt(calls.id, last.id))));
    }
    if (options.kind) filters.push(eq(calls.kind, options.kind));
    if (options.paid !== undefined) filters.push(options.paid ? sql`${calls.paymentId} is not null` : isNull(calls.paymentId));
    const rows = await this.#receipts(and(...filters), options.limit + 1);
    const receipts = rows.slice(0, options.limit);
    return { receipts, nextCursor: rows.length > options.limit ? (receipts.at(-1)?.call.id ?? null) : null };
  }

  async findReceipt(key: { id: string } | { payloadHash: string }): Promise<Receipt | null> {
    const { calls } = this.t;
    const [row] = await this.#receipts("id" in key ? eq(calls.id, key.id) : eq(calls.payloadHash, key.payloadHash), 1);
    return row ?? null;
  }

  async pendingCheckpoint(): Promise<CheckpointRow | null> {
    const [row] = await this.db.select().from(this.t.checkpoints).where(ne(this.t.checkpoints.status, "committed")).limit(1);
    return row ?? null;
  }

  async checkpointCalls(id: string): Promise<Receipt[]> {
    const { calls, payments, checkpoints } = this.t;
    return this.db
      .select({ call: calls, payment: payments, checkpoint: checkpoints })
      .from(calls)
      .leftJoin(payments, eq(calls.paymentId, payments.id))
      .leftJoin(checkpoints, eq(calls.checkpointId, checkpoints.id))
      .where(eq(calls.checkpointId, id))
      .orderBy(asc(calls.leafIndex));
  }

  /** Assigns uncommitted calls to a new checkpoint. `build` computes the root from the chosen calls. */
  async createCheckpoint(before: number, limit: number, build: (receipts: Receipt[]) => string): Promise<CheckpointRow | null> {
    const { calls, payments, checkpoints } = this.t;
    return this.db.transaction(async (tx: Tx) => {
      const chosen = (
        await tx
          .select({ call: calls, payment: payments })
          .from(calls)
          .leftJoin(payments, eq(calls.paymentId, payments.id))
          .where(and(isNull(calls.checkpointId), lte(calls.issuedAt, before)))
          .orderBy(asc(calls.issuedAt), asc(calls.id))
          .limit(limit)
      ).map((row) => ({ ...row, checkpoint: null }));
      const [first, last] = [chosen[0], chosen.at(-1)];
      if (!first || !last) return null;
      const [row] = await tx
        .insert(checkpoints)
        .values({
          id: randomUUID(), root: build(chosen), leafCount: chosen.length, status: "pending", createdAt: Date.now(),
          periodStart: Math.floor(first.call.issuedAt / 1000), periodEnd: Math.floor(last.call.issuedAt / 1000),
        })
        .returning();
      if (!row) throw new Error("checkpoint insert returned no row");
      for (const [leafIndex, { call }] of chosen.entries())
        await tx.update(calls).set({ checkpointId: row.id, leafIndex }).where(eq(calls.id, call.id));
      return row;
    });
  }

  async markCheckpoint(id: string, change: Partial<Pick<CheckpointRow, "onchainId" | "transactionHash" | "status">>): Promise<void> {
    await this.db.update(this.t.checkpoints).set(change).where(eq(this.t.checkpoints.id, id));
  }
}
