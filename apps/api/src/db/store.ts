import { randomUUID } from "node:crypto";
import { setImmediate as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Client, TransactionMode } from "@libsql/client";
import { type SQL, and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, sql } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import type { Pool, PoolClient } from "pg";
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
export type WitnessEntry = Omit<Schema["witnessLog"]["$inferSelect"], "id" | "generation">;
export type CandidateRow = Schema["candidates"]["$inferSelect"];
export type RefundRow = Schema["refunds"]["$inferSelect"];
export type GasRow = Schema["gasTransactions"]["$inferSelect"];
export type CheckpointRow = Schema["checkpoints"]["$inferSelect"];
export interface Receipt {
  call: CallRow;
  payment: PaymentRow | null;
  checkpoint: CheckpointRow | null;
}

/** What a checkpoint needs to know about a call, without its possibly large response. */
export interface LeafRow {
  call: Pick<CallRow, "id" | "payloadHash" | "nonce" | "signer" | "issuedAt" | "leafIndex">;
  payment: Pick<PaymentRow, "id" | "status" | "transactionHash" | "signedTransactionHash" | "correction"> | null;
}
/** Rows read or written at once, so that a full checkpoint does not keep the process from other work. */
const PAGE = 250;

const folder = (dialect: string) => fileURLToPath(new URL(`../../migrations/${dialect}`, import.meta.url));

/**
 * SQLite allows one writer, and its driver would block or fail rather than wait. So work waits its turn here, and a
 * transaction keeps its turn until it ends.
 */
function queued(client: Client): Client {
  let last: Promise<unknown> = Promise.resolve();
  const turn = async () => {
    const before = last;
    let done = () => {};
    last = new Promise<void>((resolve) => (done = resolve));
    await before;
    return done;
  };
  const once = <A extends unknown[], R>(work: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    const done = await turn();
    try {
      return await work(...args);
    } finally {
      done();
    }
  };
  const overrides: Partial<Client> = {
    execute: once((client.execute as (...args: never[]) => ReturnType<Client["execute"]>).bind(client)) as Client["execute"],
    batch: once(client.batch.bind(client)),
    migrate: once(client.migrate.bind(client)),
    async transaction(mode?: TransactionMode) {
      const done = await turn();
      try {
        const tx = await client.transaction(mode ?? "write");
        const close = tx.close.bind(tx);
        const ending = (end: () => Promise<void>) => () => end().finally(done);
        return Object.assign(tx, { commit: ending(tx.commit.bind(tx)), rollback: ending(tx.rollback.bind(tx)), close: () => (close(), done()) });
      } catch (error) {
        done();
        throw error;
      }
    },
  };
  return new Proxy(client, {
    get: (target, name) => {
      const value = overrides[name as keyof Client] ?? Reflect.get(target, name, target);
      return typeof value === "function" && !(name in overrides) ? value.bind(target) : value;
    },
  });
}

/**
 * Runs `work` in a Postgres transaction, and returns only once the database has confirmed the commit. Drizzle's own
 * version loses the connection if BEGIN fails, and gives back one whose query timed out with its transaction still open,
 * so that later writes would join it and vanish with it. Here a connection is used again only after a clean commit.
 */
async function pgTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    // Postgres answers COMMIT with ROLLBACK if any statement failed, even one whose error was caught.
    const { command } = await client.query("COMMIT");
    if (command !== "COMMIT") throw new Error("the transaction was rolled back");
    committed = true;
    return result;
  } finally {
    // Closing the connection is also what rolls the transaction back.
    client.release(!committed);
  }
}

export interface StoreOptions {
  /** Told about connections that the database or the network dropped. They are replaced when next needed. */
  onConnectionLost?: (error: Error) => void;
  /** The database stops a query after this long. If it does not say so soon after, the connection is closed. */
  timeoutMs?: number;
  /** For operators, whose own login to Postgres can read everything and change only refunds. The API migrates. */
  readOnly?: boolean;
}

export async function openStore(url: string, { onConnectionLost = () => {}, timeoutMs = 10_000, readOnly = false }: StoreOptions = {}): Promise<Store> {
  if (url.startsWith("postgres")) {
    const { default: pg } = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    if (!readOnly) {
      // A migration may rightly take longer than a query.
      const migrator = new pg.Client({ connectionString: url, connectionTimeoutMillis: timeoutMs });
      migrator.on("error", onConnectionLost);
      await migrator.connect();
      await migrate(drizzle(migrator), { migrationsFolder: folder("pg") }).finally(() => migrator.end());
    }
    const pool = new pg.Pool({
      connectionString: url, max: 10, keepAlive: true, connectionTimeoutMillis: timeoutMs, idle_in_transaction_session_timeout: timeoutMs,
      // The server gives up first, so that a slow query normally ends with a definite failure and not with a guess.
      statement_timeout: timeoutMs, query_timeout: timeoutMs * 1.2,
    });
    // Node ends the process on an "error" event that nobody handles. An idle connection reports to the pool, and one
    // that is in use, for example between the queries of a transaction, only to itself.
    pool.on("error", onConnectionLost);
    pool.on("connect", (client) => client.on("error", () => {}));
    const db = Object.assign(drizzle(pool, { schema: pgSchema }), {
      transaction: <T>(work: (tx: Tx) => Promise<T>) => pgTransaction(pool, (client) => work(drizzle(client, { schema: pgSchema }) as unknown as Tx)),
    });
    return new Store(db as unknown as Database, pgSchema as unknown as Schema, () => pool.end());
  }
  const { createClient } = await import("@libsql/client");
  const { drizzle } = await import("drizzle-orm/libsql");
  const { migrate } = await import("drizzle-orm/libsql/migrator");
  // The timeout is for other processes, such as the command-line tools.
  const client = queued(createClient({ url, timeout: 5000 }));
  if (url.startsWith("file:")) await client.execute("PRAGMA journal_mode = WAL");
  const db = drizzle(client, { schema: sqliteSchema });
  await migrate(db, { migrationsFolder: folder("sqlite") });
  return new Store(db, sqliteSchema, async () => client.close());
}

export type NewPayment = Pick<
  PaymentRow,
  "payer" | "authorizationNonce" | "authorizationKey" | "signatureHash" | "requestHash" | "retrievalHash" | "endpoint" | "network" | "asset" | "payTo" | "amountUnits" | "validBefore" | "claimedAtBlock"
>;
export type NewCall = Omit<CallRow, "id" | "createdAt" | "checkpointId" | "leafIndex">;
export interface Transfer {
  transactionHash: string;
  transferLogIndex: number;
  blockNumber: string;
}

/** A live request renews its lease well within this time, so a longer silence means that it crashed. */
export const LEASE_MS = 15_000;
/** Neither delivered nor written off. */
const OPEN: PaymentRow["status"][] = ["claimed", "prepared", "settling", "settled"];
/** How long a paid response that nobody has collected is kept. After that a refund is due. */
export const UNSIGNED_RETENTION_MS = 30 * 86_400_000;
/** How long the text of a response is kept once it was decided on. Its payer may never have received it. */
export const RESPONSE_RETENTION_MS = 30 * 86_400_000;

export class Store {
  constructor(
    readonly db: Database,
    readonly t: Schema,
    readonly close: () => Promise<void>,
  ) {}

  async ping(): Promise<void> {
    await this.db.select({ n: count() }).from(this.t.checkpoints);
  }

  /** Which deployment this database belongs to. Made up once, when it is first used for payments. */
  async deployment(): Promise<{ id: string; epoch: string }> {
    const { deployment } = this.t;
    await this.db.insert(deployment).values({ id: randomUUID(), epoch: randomUUID(), only: 1, createdAt: Date.now() }).onConflictDoNothing();
    const [row] = await this.db.select().from(deployment);
    if (!row) throw new Error("the deployment has no identity");
    return row;
  }

  /** The identity of the witness that this database was first used with. Remembers `found` if there was none yet. */
  async witnessDeployment(found?: string): Promise<string | null> {
    const { deployment } = this.t;
    if (found !== undefined) {
      await this.deployment();
      await this.db.update(deployment).set({ witness: found }).where(isNull(deployment.witness));
    }
    return (await this.db.select({ witness: deployment.witness }).from(deployment))[0]?.witness ?? null;
  }

  /** Returns false if the nonce was ever used. */
  async claimNonce(nonce: string): Promise<boolean> {
    const rows = await this.db.insert(this.t.nonces).values({ nonce, createdAt: Date.now() }).onConflictDoNothing().returning();
    return rows.length === 1;
  }

  async releaseNonce(nonce: string): Promise<void> {
    await this.db.delete(this.t.nonces).where(eq(this.t.nonces.nonce, nonce));
  }

  async findPayment(key: { authorizationKey: string } | { id: string }): Promise<PaymentRow | null> {
    const { payments } = this.t;
    const [row] = await this.db.select().from(payments).where("id" in key ? eq(payments.id, key.id) : eq(payments.authorizationKey, key.authorizationKey));
    return row ?? null;
  }

  /** Records an authorization the first time it is seen, held by `lease`. Null if it was seen before. */
  async claimPayment(input: NewPayment, lease: string): Promise<PaymentRow | null> {
    const now = Date.now();
    const [row] = await this.db
      .insert(this.t.payments)
      .values({ ...input, id: randomUUID(), status: "claimed", lease, leaseUntil: now + LEASE_MS, createdAt: now, updatedAt: now })
      .onConflictDoNothing()
      .returning();
    return row ?? null;
  }

  /** What a payer has promised and could still be charged for, up to and including this payment. */
  async openPayments({ id, payer, asset, createdAt }: PaymentRow): Promise<{ count: number; units: bigint }> {
    const { payments } = this.t;
    const earlier = or(lt(payments.createdAt, createdAt), and(eq(payments.createdAt, createdAt), lte(payments.id, id)));
    const [open] = await this.db
      .select({ n: count(), units: sql<string | null>`cast(sum(cast(${payments.amountUnits} as numeric)) as text)` })
      .from(payments)
      .where(and(inArray(payments.status, ["claimed", "prepared", "settling"]), eq(payments.payer, payer), eq(payments.asset, asset), gte(payments.validBefore, Math.floor(Date.now() / 1000)), earlier));
    return { count: open?.n ?? 0, units: BigInt(open?.units ?? 0) };
  }

  /** Forgets a claim that was refused before any facilitator saw it. */
  async withdrawClaim(id: string, lease: string): Promise<void> {
    const { payments } = this.t;
    await this.db.delete(payments).where(and(eq(payments.id, id), eq(payments.lease, lease), eq(payments.status, "claimed")));
  }

  /**
   * Takes or renews the lease. Null if another request holds it. The lease only avoids duplicate work: what keeps the
   * outcome single is that every step below applies only from the state it expects.
   */
  async lease(id: string, lease: string): Promise<PaymentRow | null> {
    const { payments } = this.t;
    const now = Date.now();
    const [row] = await this.db
      .update(payments)
      .set({ lease, leaseUntil: now + LEASE_MS })
      .where(and(eq(payments.id, id), or(lt(payments.leaseUntil, now), eq(payments.lease, lease))))
      .returning();
    return row ?? null;
  }

  async unlease(id: string, lease: string): Promise<void> {
    await this.db.update(this.t.payments).set({ lease: null, leaseUntil: 0 }).where(and(eq(this.t.payments.id, id), eq(this.t.payments.lease, lease)));
  }

  /** Ends a look at an open payment. It goes to the back of the queue, so one that stays open does not hold up others. */
  async checked(id: string, lease: string): Promise<void> {
    const { payments } = this.t;
    await this.db.update(payments).set({ lease: null, leaseUntil: 0, updatedAt: Date.now() }).where(and(eq(payments.id, id), eq(payments.lease, lease)));
  }

  async #move(db: Pick<Tx, "update">, id: string, from: PaymentRow["status"][], change: Partial<PaymentRow>): Promise<PaymentRow | null> {
    const { payments } = this.t;
    const [row] = await db.update(payments).set({ ...change, updatedAt: Date.now() }).where(and(eq(payments.id, id), inArray(payments.status, from))).returning();
    return row ?? null;
  }

  /** The row after a step, whether this caller or another one took it. */
  async #current(id: string, moved: PaymentRow | null): Promise<PaymentRow> {
    const row = moved ?? (await this.findPayment({ id }));
    if (!row) throw new Error("payment row disappeared");
    return row;
  }

  /**
   * Saves what is going to be signed. Before settlement the first one saved stays. After it, a newer reading may take the
   * place of one that has grown too old. False if the client's nonce was used before.
   */
  async preparePayment(id: string, content: { payload: string; payloadHash: string; responseNonce: string; readAt: number; clientNonce: boolean }): Promise<PaymentRow | false> {
    const { clientNonce, ...change } = content;
    const { payments, nonces } = this.t;
    const outcome = await this.db.transaction(async (tx) => {
      const [before] = await tx.select({ responseNonce: payments.responseNonce }).from(payments).where(eq(payments.id, id));
      const row = (await this.#move(tx, id, ["claimed"], { ...change, status: "prepared" })) ?? (await this.#move(tx, id, ["settled"], change));
      if (!row || !clientNonce || before?.responseNonce === change.responseNonce) return row;
      const claimed = await tx.insert(nonces).values({ nonce: change.responseNonce, createdAt: Date.now() }).onConflictDoNothing().returning();
      if (claimed.length) return row;
      // Undo by hand: rolling back would mean throwing.
      await tx.update(payments).set({ status: row.status === "prepared" ? "claimed" : "settled", payload: null, payloadHash: null, responseNonce: null, readAt: null }).where(eq(payments.id, id));
      return false;
    });
    return outcome === false ? false : this.#current(id, outcome);
  }

  /** Saved before the facilitator is contacted, so a crash can never hide that money may have moved. */
  async markSettling(id: string): Promise<PaymentRow> {
    return this.#current(id, await this.#move(this.db, id, ["prepared"], { status: "settling" }));
  }

  /** Records a confirmed transfer. The unique index refuses a transfer that another payment already claimed. */
  async markSettled(id: string, transfer: Transfer): Promise<PaymentRow> {
    const settled = { ...transfer, status: "settled" as const, failureReason: null, retainUntil: Date.now() + UNSIGNED_RETENTION_MS };
    return this.#current(id, await this.#move(this.db, id, ["claimed", "prepared", "settling"], settled));
  }

  /**
   * Ends a payment, last seen as `was`, that a finalized block shows can no longer happen. Null if nothing was ever
   * prepared, because then there is nothing to remember.
   */
  async voidPayment(id: string, failureReason: string, was: PaymentRow["status"]): Promise<PaymentRow | null> {
    const { payments, nonces } = this.t;
    const finalizedAt = Date.now();
    if (was === "claimed") await this.db.delete(payments).where(and(eq(payments.id, id), eq(payments.status, was)));
    else if (was === "signed") await this.#move(this.db, id, [was], { status: "reversed", failureReason, envelope: null, finalizedAt });
    else
      await this.db.transaction(async (tx) => {
        const row = await this.#move(tx, id, was === "settled" ? [was] : ["prepared", "settling"], {
          status: "void", failureReason, payload: null, finalizedAt, transactionHash: null, transferLogIndex: null, blockNumber: null,
        });
        // The client's nonce was never delivered, so it is free again.
        if (row?.responseNonce) await tx.delete(nonces).where(eq(nonces.nonce, row.responseNonce));
      });
    return this.findPayment({ id });
  }

  /** The authorization sent CANON something else than was agreed. Whatever the row said before, money came in. */
  async markPaidOtherwise(id: string, transfer: Transfer & { paidUnits: string }, failureReason: string): Promise<PaymentRow> {
    const change = { ...transfer, failureReason, payload: null, envelope: null, retainUntil: null, heldSince: null, finalizedAt: Date.now() };
    // One that was answered has a receipt, so it stays recognizable as such.
    return this.#current(id, (await this.#move(this.db, id, OPEN, { ...change, status: "paid_otherwise" })) ?? (await this.#move(this.db, id, ["signed"], { ...change, status: "reversed" })));
  }

  /** The decision was for a response, and a finalized block shows that the payment was undone. */
  async reversePayment(id: string, failureReason: string): Promise<PaymentRow | null> {
    await this.#move(this.db, id, OPEN, { status: "reversed", failureReason, payload: null, envelope: null, finalizedAt: Date.now() });
    return this.findPayment({ id });
  }

  /** The decision was for a response whose text is gone. Nothing can be delivered, and nothing else may be. */
  async recordLost(id: string): Promise<PaymentRow> {
    return this.#current(id, await this.#move(this.db, id, OPEN, { status: "signed", failureReason: "the signed response was lost", payload: null, retainUntil: 0, finalizedAt: Date.now() }));
  }

  async saveCandidate(candidate: Omit<CandidateRow, "createdAt">): Promise<void> {
    await this.db.insert(this.t.candidates).values({ ...candidate, createdAt: Date.now() }).onConflictDoNothing();
  }

  async findCandidate(hash: string): Promise<CandidateRow | null> {
    const { candidates } = this.t;
    return (await this.db.select().from(candidates).where(eq(candidates.hash, hash)))[0] ?? null;
  }

  /** A reorganization undid a payment that was not signed yet, so it has to settle again. */
  async unsettle(id: string): Promise<PaymentRow> {
    return this.#current(id, await this.#move(this.db, id, ["settled"], { status: "settling", transactionHash: null, transferLogIndex: null, blockNumber: null, retainUntil: null }));
  }

  /**
   * Records where a settled payment ended up. A reorganization can move it to another block or transaction. A response
   * that is already signed keeps naming the old transaction, so that one is kept as well.
   */
  async finalizePayment(id: string, transfer: Transfer): Promise<void> {
    const { payments } = this.t;
    const named = sql`coalesce(${payments.signedTransactionHash}, ${payments.transactionHash})`;
    await this.db.update(payments)
      .set({ ...transfer, signedTransactionHash: sql`case when ${payments.status} = 'signed' and ${named} <> ${transfer.transactionHash} then ${named} else null end`, finalizedAt: Date.now(), updatedAt: Date.now() })
      .where(and(eq(payments.id, id), inArray(payments.status, ["settled", "signed"])));
  }

  /** Delivered responses whose payment ended up in another transaction than they name. */
  async misnamedReceipts(limit: number): Promise<{ call: CallRow; payment: PaymentRow }[]> {
    const { payments, calls } = this.t;
    return this.db.select({ call: calls, payment: payments }).from(payments).innerJoin(calls, eq(calls.paymentId, payments.id))
      .where(and(eq(payments.status, "signed"), isNotNull(payments.finalizedAt), isNotNull(payments.signedTransactionHash), isNull(payments.correction)))
      .orderBy(asc(payments.updatedAt)).limit(limit);
  }

  async recordCorrection(id: string, correction: string): Promise<void> {
    const { payments } = this.t;
    await this.db.update(payments).set({ correction }).where(and(eq(payments.id, id), eq(payments.status, "signed"), isNotNull(payments.finalizedAt), isNull(payments.correction)));
  }

  async touchPayment(id: string): Promise<void> {
    await this.db.update(this.t.payments).set({ updatedAt: Date.now() }).where(eq(this.t.payments.id, id));
  }

  /**
   * Saves the signed response that was decided on, and its receipt, together. If the payment was moved to another
   * transaction since it was signed, or is being looked for again, the response stands and the next check corrects the rest.
   */
  async recordSigned(id: string, envelope: string, call: NewCall, transactionHash: string): Promise<PaymentRow> {
    const { payments } = this.t;
    const moved = await this.db.transaction(async (tx) => {
      const row = await this.#move(tx, id, OPEN, {
        status: "signed", envelope, payload: null, retainUntil: Date.now() + RESPONSE_RETENTION_MS, failureReason: null,
        transactionHash: sql`coalesce(${payments.transactionHash}, ${transactionHash})` as never,
        signedTransactionHash: sql`case when ${payments.transactionHash} <> ${transactionHash} then ${transactionHash} else null end` as never,
        blockNumber: sql`coalesce(${payments.blockNumber}, ${payments.claimedAtBlock})` as never,
      });
      if (row) await tx.insert(this.t.calls).values({ ...call, id: randomUUID(), createdAt: Date.now(), paymentId: id });
      return row;
    });
    return this.#current(id, moved);
  }

  /** What the keepers signed about a response is the same for ever, so the first copy stays, unless its place in the register is `gone`. */
  async recordRelease(id: string, release: string, gone: string | null = null): Promise<PaymentRow> {
    const { payments } = this.t;
    await this.db.update(payments).set({ release }).where(and(eq(payments.id, id), eq(payments.status, "signed"), gone === null ? isNull(payments.release) : eq(payments.release, gone)));
    return this.#current(id, null);
  }

  /** Whether any paid response is from before there were keepers. */
  async hasLegacy(): Promise<boolean> {
    const { calls } = this.t;
    return (await this.db.select({ id: calls.id }).from(calls).where(and(isNotNull(calls.paymentId), eq(calls.format, "canon/2"))).limit(1)).length > 0;
  }
  /** Every response ever signed in the first format, for the archive. */
  async legacyCalls(): Promise<{ signature: string; signer: string; key: string | null }[]> {
    const { calls, payments } = this.t;
    return this.db.select({ signature: calls.signature, signer: calls.signer, key: payments.authorizationKey }).from(calls).leftJoin(payments, eq(calls.paymentId, payments.id)).where(eq(calls.format, "canon/2"));
  }

  async recordCall(call: NewCall): Promise<string> {
    const id = randomUUID();
    await this.db.insert(this.t.calls).values({ ...call, id, createdAt: Date.now() });
    return id;
  }

  /**
   * Open payments that no request is working on, longest unchecked first. A claimed one is left to its payer until it
   * has expired at `finalizedTime`, the time of the latest finalized block. One look then decides it for good.
   */
  async unresolvedPayments(limit: number, finalizedTime: bigint, now = Date.now()): Promise<PaymentRow[]> {
    const { payments } = this.t;
    const { witnessLog: w } = this.t;
    const expired = and(eq(payments.status, "claimed"), lte(payments.validBefore, Number(finalizedTime)));
    // There is evidence that it was made, and CANON stopped before it wrote that down here.
    const late = and(eq(payments.status, "claimed"), inArray(payments.authorizationKey, this.db.select({ key: w.key }).from(w).where(eq(w.kind, "late"))));
    return this.db.select().from(payments)
      .where(and(or(inArray(payments.status, ["prepared", "settling"]), expired, late), lt(payments.leaseUntil, now)))
      .orderBy(asc(payments.updatedAt)).limit(limit);
  }

  /** Whether any payment still has to be followed on the chain. */
  async hasOpenPayments(): Promise<boolean> {
    const { payments } = this.t;
    const open = or(inArray(payments.status, OPEN), and(eq(payments.status, "signed"), isNull(payments.finalizedAt)));
    return (await this.db.select({ id: payments.id }).from(payments).where(open).limit(1)).length > 0;
  }

  /** Paid for, and neither answered nor written off. */
  async settledPayments(after: string, limit: number, now = Date.now()): Promise<PaymentRow[]> {
    const { payments } = this.t;
    return this.db.select().from(payments).where(and(eq(payments.status, "settled"), gt(payments.id, after), lt(payments.leaseUntil, now))).orderBy(asc(payments.id)).limit(limit);
  }

  /** While operators have to look at a payment, nobody can collect it. So its time stands still, or begins again with `fresh`. */
  async pauseCollection(id: string, fresh: boolean): Promise<void> {
    const { payments } = this.t;
    const now = Date.now();
    await this.db.update(payments).set({ heldSince: now, ...(fresh && { retainUntil: now + UNSIGNED_RETENTION_MS }) })
      // Not one that an operator gave up: nobody waits for that.
      .where(and(eq(payments.id, id), eq(payments.status, "settled"), isNull(payments.heldSince), gt(payments.retainUntil, 0)));
  }

  async resumeCollection(id: string): Promise<void> {
    const { payments } = this.t;
    await this.db.update(payments).set({ retainUntil: sql`${payments.retainUntil} + ${Date.now()} - ${payments.heldSince}` as never, heldSince: null })
      .where(and(eq(payments.id, id), isNotNull(payments.heldSince)));
  }

  /** Taken payments, last checked before `now`, whose block is finalized but which have not been checked since. */
  async unfinalPayments(finalized: bigint, now: number, limit: number): Promise<PaymentRow[]> {
    const { payments } = this.t;
    return this.db.select().from(payments)
      .where(and(inArray(payments.status, ["settled", "signed"]), isNull(payments.finalizedAt), lte(payments.updatedAt, now), sql`cast(${payments.blockNumber} as bigint) <= ${Number(finalized)}`))
      .orderBy(asc(payments.updatedAt)).limit(limit);
  }

  /** Applies the retention policy. What was signed for a payment stays while it is open, because it may have been decided on. */
  async purge(now = Date.now()): Promise<void> {
    const { payments, candidates } = this.t;
    await this.db.update(payments).set({ envelope: null, release: null }).where(and(eq(payments.status, "signed"), sql`${payments.envelope} is not null`, lt(payments.retainUntil, now)));
    const open = this.db.select({ id: payments.id }).from(payments).where(inArray(payments.status, OPEN));
    await this.db.delete(candidates).where(and(lt(candidates.createdAt, now - RESPONSE_RETENTION_MS), notInArray(candidates.paymentId, open)));
  }

  /** Payments that nobody collected in time, or that the operator gave up. Once decided, each is refunded. */
  async overduePayments(limit: number, now = Date.now()): Promise<PaymentRow[]> {
    const { payments } = this.t;
    return this.db.select().from(payments)
      .where(and(eq(payments.status, "settled"), isNotNull(payments.finalizedAt), isNull(payments.heldSince), lt(payments.leaseUntil, now), lt(payments.retainUntil, now)))
      .orderBy(asc(payments.updatedAt)).limit(limit);
  }

  /** Paid but unsigned payments, for the operator. */
  async unsignedPayments(): Promise<PaymentRow[]> {
    const { payments } = this.t;
    return this.db.select().from(payments).where(inArray(payments.status, ["settled", "refund_due", "refunded", "paid_otherwise"])).orderBy(asc(payments.createdAt));
  }

  /** Operators gave up the response, as the witness says. The API then decides for a refund. */
  async giveUp(id: string, failureReason: string): Promise<PaymentRow | null> {
    const { payments } = this.t;
    const [row] = await this.db.update(payments).set({ retainUntil: 0, heldSince: null, failureReason, updatedAt: Date.now() })
      .where(and(eq(payments.id, id), eq(payments.status, "settled"), isNotNull(payments.finalizedAt))).returning();
    return row ?? null;
  }

  /** Follows the decision for a refund. */
  async markRefundDue(id: string): Promise<PaymentRow> {
    const reason = sql`coalesce(${this.t.payments.failureReason}, 'not collected within the retention period')`;
    return this.#current(id, await this.#move(this.db, id, OPEN, { status: "refund_due", payload: null, failureReason: reason as never }));
  }

  /** Two operators stated that these were made, although they were called void. The witness's word for that is in our copy. */
  async followDisproved(): Promise<PaymentRow[]> {
    const { payments, witnessLog: w } = this.t;
    return this.db.update(payments).set({ status: "refund_due", failureReason: "it was called void, and the chain shows that it was made", updatedAt: Date.now() })
      .where(and(eq(payments.status, "void"), inArray(payments.authorizationKey, this.db.select({ key: w.key }).from(w).where(eq(w.kind, "disprove"))))).returning();
  }

  async findRefund(paymentId: string): Promise<RefundRow | null> {
    const { refunds } = this.t;
    return (await this.db.select().from(refunds).where(eq(refunds.paymentId, paymentId)))[0] ?? null;
  }

  /** Every refund that can be on the chain, those included that are marked as paid: a mark proves nothing. */
  async submittedRefunds(): Promise<RefundRow[]> {
    const { refunds } = this.t;
    return this.db.select().from(refunds).where(inArray(refunds.status, ["signed", "sent", "refunded"])).orderBy(asc(refunds.createdAt));
  }

  /** Null if the payment has a refund already. */
  async startRefund(row: Pick<RefundRow, "paymentId" | "wallet" | "nonce" | "requestedBy" | "approvedBy" | "validBefore">): Promise<RefundRow | null> {
    const now = Date.now();
    return (await this.db.insert(this.t.refunds).values({ ...row, status: "approved", createdAt: now, updatedAt: now }).onConflictDoNothing().returning())[0] ?? null;
  }

  /** Null if the refund is no longer in the state that the caller looked at. */
  async moveRefund(seen: RefundRow, change: Partial<Omit<RefundRow, "paymentId" | "nonce">>): Promise<RefundRow | null> {
    const { refunds } = this.t;
    const [row] = await this.db.update(refunds).set({ ...change, updatedAt: Math.max(Date.now(), seen.updatedAt + 1) })
      .where(and(eq(refunds.paymentId, seen.paymentId), eq(refunds.status, seen.status), eq(refunds.updatedAt, seen.updatedAt))).returning();
    return row ?? null;
  }

  /** Refunds of which the operators' record and the payment's disagree. The chain decides which is right. */
  async unsettledRefunds(limit: number): Promise<{ payment: PaymentRow; refund: RefundRow | null }[]> {
    const { payments, refunds } = this.t;
    return this.db.select({ payment: payments, refund: refunds }).from(payments).leftJoin(refunds, eq(refunds.paymentId, payments.id))
      .where(or(and(eq(refunds.status, "refunded"), eq(payments.status, "refund_due")), and(or(isNull(refunds.status), ne(refunds.status, "refunded")), eq(payments.status, "refunded"))))
      .orderBy(asc(payments.updatedAt)).limit(limit);
  }

  /** A finalized block shows the refund. */
  async recordRefunded(id: string, at: { refundTransactionHash: string; refundLogIndex: number }): Promise<void> {
    await this.#move(this.db, id, ["refund_due"], { ...at, status: "refunded" });
  }

  /** The chain does not show the refund that this payment's record claims. */
  async recordNotRefunded(id: string): Promise<void> {
    await this.#move(this.db, id, ["refunded"], { status: "refund_due", refundTransactionHash: null, refundLogIndex: null });
  }

  /** Which of these transfers to CANON belong to a payment on record. */
  async knownTransfers(transactionHashes: string[]): Promise<Set<string>> {
    const { payments } = this.t;
    const rows = transactionHashes.length ? await this.db.select({ hash: payments.transactionHash, index: payments.transferLogIndex }).from(payments).where(inArray(payments.transactionHash, transactionHashes)) : [];
    return new Set(rows.map(({ hash, index }) => `${hash}:${index}`));
  }

  async stats() {
    const { calls, payments } = this.t;
    const [[all], [paid], endpoints] = await Promise.all([
      this.db.select({ n: count() }).from(calls),
      this.db
        .select({ n: count(), units: sql<string | null>`cast(sum(cast(${payments.amountUnits} as numeric)) as text)` })
        .from(payments)
        .innerJoin(calls, eq(calls.paymentId, payments.id))
        .where(eq(payments.status, "signed")),
      this.db.select({ endpoint: calls.endpoint, n: count() }).from(calls).groupBy(calls.endpoint),
    ]);
    return {
      verifiedCalls: all?.n ?? 0,
      paidCalls: paid?.n ?? 0,
      feeUnits: BigInt(paid?.units ?? 0),
      byEndpoint: Object.fromEntries(endpoints.map((e) => [e.endpoint, e.n])),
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
      .orderBy(desc(calls.createdAt), desc(calls.id))
      .limit(limit);
  }

  async listReceipts(options: { limit: number; cursor?: string; endpoint?: string; paid?: boolean }): Promise<{ receipts: Receipt[]; nextCursor: string | null }> {
    const { calls } = this.t;
    const filters: (SQL | undefined)[] = [];
    if (options.cursor) {
      const [last] = await this.db.select({ createdAt: calls.createdAt, id: calls.id }).from(calls).where(eq(calls.id, options.cursor));
      if (!last) return { receipts: [], nextCursor: null };
      filters.push(or(lt(calls.createdAt, last.createdAt), and(eq(calls.createdAt, last.createdAt), lt(calls.id, last.id))));
    }
    if (options.endpoint) filters.push(eq(calls.endpoint, options.endpoint));
    if (options.paid !== undefined) filters.push(options.paid ? sql`${calls.paymentId} is not null` : isNull(calls.paymentId));
    const rows = await this.#receipts(and(...filters), options.limit + 1);
    const receipts = rows.slice(0, options.limit);
    return { receipts, nextCursor: rows.length > options.limit ? (receipts.at(-1)?.call.id ?? null) : null };
  }

  async findReceipt(key: { id: string } | { signature: string } | { paymentId: string }): Promise<Receipt | null> {
    const { calls } = this.t;
    const [row] = await this.#receipts("id" in key ? eq(calls.id, key.id) : "signature" in key ? eq(calls.signature, key.signature) : eq(calls.paymentId, key.paymentId), 1);
    return row ?? null;
  }

  async pendingCheckpoint(): Promise<CheckpointRow | null> {
    const [row] = await this.db.select().from(this.t.checkpoints).where(ne(this.t.checkpoints.status, "committed")).limit(1);
    return row ?? null;
  }

  #leaves(db: Pick<Tx, "select">) {
    const { calls, payments } = this.t;
    return db
      .select({
        call: { id: calls.id, payloadHash: calls.payloadHash, nonce: calls.nonce, signer: calls.signer, issuedAt: calls.issuedAt, leafIndex: calls.leafIndex },
        payment: { id: payments.id, status: payments.status, transactionHash: payments.transactionHash, signedTransactionHash: payments.signedTransactionHash, correction: payments.correction },
      })
      .from(calls)
      .leftJoin(payments, eq(calls.paymentId, payments.id));
  }

  /** The calls of a checkpoint, in the order of its leaves. */
  async checkpointCalls(id: string): Promise<LeafRow[]> {
    const { calls } = this.t;
    const rows: LeafRow[] = [];
    for (;;) {
      const page = await this.#leaves(this.db).where(and(eq(calls.checkpointId, id), gte(calls.leafIndex, rows.length))).orderBy(asc(calls.leafIndex)).limit(PAGE);
      rows.push(...page);
      if (page.length < PAGE) return rows;
      await pause();
    }
  }

  /** Assigns uncommitted calls to a new checkpoint. `build` computes the root from the chosen calls. */
  async createCheckpoint(before: number, limit: number, build: (rows: LeafRow[]) => string | Promise<string>): Promise<CheckpointRow | null> {
    const { calls, payments, checkpoints } = this.t;
    return this.db.transaction(async (tx: Tx) => {
      // A leaf says what the signed response says, payment included. So a paid call waits until that is final, and is
      // left out for good if it turned out not to be true and was not corrected.
      const due = and(isNull(calls.checkpointId), lte(calls.issuedAt, before), or(isNull(calls.paymentId), and(eq(payments.status, "signed"), isNotNull(payments.finalizedAt), or(isNull(payments.signedTransactionHash), isNotNull(payments.correction)))));
      const chosen: LeafRow[] = [];
      while (chosen.length < limit) {
        const last = chosen.at(-1)?.call;
        const after = last && or(gt(calls.issuedAt, last.issuedAt), and(eq(calls.issuedAt, last.issuedAt), gt(calls.id, last.id)));
        const size = Math.min(PAGE, limit - chosen.length);
        const page = await this.#leaves(tx).where(and(due, after)).orderBy(asc(calls.issuedAt), asc(calls.id)).limit(size);
        chosen.push(...page);
        if (page.length < size) break;
        await pause();
      }
      const [first, last] = [chosen[0], chosen.at(-1)];
      if (!first || !last) return null;
      const [row] = await tx
        .insert(checkpoints)
        .values({
          id: randomUUID(), root: await build(chosen), leafCount: chosen.length, status: "pending", createdAt: Date.now(),
          periodStart: Math.floor(first.call.issuedAt / 1000), periodEnd: Math.floor(last.call.issuedAt / 1000),
        })
        .returning();
      if (!row) throw new Error("checkpoint insert returned no row");
      for (let from = 0; from < chosen.length; from += PAGE) {
        const page = chosen.slice(from, from + PAGE);
        const position = sql.join(page.map(({ call }, i) => sql`when ${call.id} then cast(${from + i} as bigint)`), sql` `);
        await tx.update(calls).set({ checkpointId: row.id, leafIndex: sql`case ${calls.id} ${position} end` }).where(inArray(calls.id, page.map(({ call }) => call.id)));
        await pause();
      }
      return row;
    });
  }

  async #generation(db: Pick<Tx, "select"> = this.db): Promise<number> {
    const { witnessLog: w } = this.t;
    return (await db.select({ g: w.generation }).from(w).orderBy(desc(w.generation)).limit(1))[0]?.g ?? 0;
  }

  async #saveWitness(db: Pick<Tx, "insert">, generation: number, entries: WitnessEntry[]): Promise<void> {
    for (let i = 0; i < entries.length; i += PAGE)
      await db.insert(this.t.witnessLog).values(entries.slice(i, i + PAGE).map((e) => ({ seq: e.seq, head: e.head, kind: e.kind, key: e.key, data: e.data, actor: e.actor, id: `${generation}:${e.seq}`, generation }))).onConflictDoNothing();
  }

  /** Copies what the witness acknowledged. Copying it again changes nothing. */
  async copyWitness(entries: WitnessEntry[]): Promise<void> {
    if (entries.length) await this.db.transaction(async (tx) => this.#saveWitness(tx, await this.#generation(tx), entries));
  }

  /** After a loss that operators dealt with: starts a new copy, all of it or nothing, and keeps the old one. */
  async startWitnessCopy(fill: (save: (entries: WitnessEntry[]) => Promise<void>) => Promise<void>): Promise<void> {
    await this.db.transaction(async (tx) => {
      const generation = (await this.#generation(tx)) + 1;
      await fill((entries) => this.#saveWitness(tx, generation, entries));
    });
  }

  /** The newest generation of the copy, in order. */
  async witnessEntries(after: number, limit: number): Promise<WitnessEntry[]> {
    const { witnessLog: w } = this.t;
    return this.db.select({ seq: w.seq, head: w.head, kind: w.kind, key: w.key, data: w.data, actor: w.actor }).from(w)
      .where(and(eq(w.generation, await this.#generation()), gt(w.seq, after))).orderBy(asc(w.seq)).limit(limit);
  }

  /** Every payment, decision and correction that was ever copied, whatever happened to the witness since. In no order. */
  async witnessedPayments(): Promise<Pick<WitnessEntry, "kind" | "key" | "data">[]> {
    const { witnessLog: w } = this.t;
    return this.db.selectDistinct({ kind: w.kind, key: w.key, data: w.data }).from(w).where(inArray(w.kind, ["register", "late", "decide", "correct"]));
  }

  /** What was ever copied about one payment. */
  async witnessedAbout(key: string): Promise<Pick<WitnessEntry, "kind" | "data">[]> {
    const { witnessLog: w } = this.t;
    return this.db.select({ kind: w.kind, data: w.data }).from(w).where(eq(w.key, key));
  }

  async usedWitness(): Promise<boolean> {
    const { witnessLog: w } = this.t;
    return (await this.db.select({ id: w.id }).from(w).limit(1)).length > 0;
  }

  /** Saves a signed gas transaction before it is sent. False if its nonce, or this attempt with it, is taken. */
  async saveGas(row: Omit<GasRow, "status" | "minedHash" | "createdAt" | "updatedAt">): Promise<boolean> {
    const now = Date.now();
    return (await this.db.insert(this.t.gasTransactions).values({ ...row, status: "pending", createdAt: now, updatedAt: now }).onConflictDoNothing().returning()).length === 1;
  }

  /** The gas wallet's transactions that are not final, by nonce and then attempt. */
  async openGas(wallet: string): Promise<GasRow[]> {
    const { gasTransactions: g } = this.t;
    return this.db.select().from(g).where(and(eq(g.wallet, wallet), inArray(g.status, ["pending", "mined"]))).orderBy(asc(g.nonce), asc(g.attempt));
  }

  async gasByHash(hash: string): Promise<GasRow | null> {
    const { gasTransactions: g } = this.t;
    return (await this.db.select().from(g).where(eq(g.hash, hash)))[0] ?? null;
  }

  /** The highest nonce ever given to a transaction. Null if there is none. */
  async lastGasNonce(wallet: string): Promise<number | null> {
    const { gasTransactions: g } = this.t;
    const [row] = await this.db.select({ nonce: g.nonce }).from(g).where(eq(g.wallet, wallet)).orderBy(desc(g.nonce)).limit(1);
    return row?.nonce ?? null;
  }

  async markGas(wallet: string, nonce: number, status: GasRow["status"], minedHash: string | null): Promise<void> {
    const { gasTransactions: g } = this.t;
    await this.db.update(g).set({ status, minedHash, updatedAt: Date.now() }).where(and(eq(g.wallet, wallet), eq(g.nonce, nonce)));
  }

  async markCheckpoint(id: string, change: Partial<Pick<CheckpointRow, "onchainId" | "transactionHash" | "status">>): Promise<void> {
    await this.db.update(this.t.checkpoints).set(change).where(eq(this.t.checkpoints.id, id));
  }
}
