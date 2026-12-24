import { bigint, index, pgTable, text } from "drizzle-orm/pg-core";

/** Millisecond timestamps overflow a Postgres integer. */
const integer = (name: string) => bigint(name, { mode: "number" });

// Mirrors schema.sqlite.ts, which documents the columns.

export const payments = pgTable("payments", {
  id: text("id").primaryKey(),
  payer: text("payer").notNull(),
  authorizationNonce: text("authorization_nonce").notNull(),
  authorizationKey: text("authorization_key").notNull().unique(),
  signatureHash: text("signature_hash").notNull(),
  kind: text("kind").notNull(),
  network: text("network").notNull(),
  asset: text("asset").notNull(),
  payTo: text("pay_to").notNull(),
  amountUnits: text("amount_units").notNull(),
  status: text("status", { enum: ["pending", "settled", "paid", "failed"] }).notNull(),
  transactionHash: text("transaction_hash").unique(),
  blockNumber: text("block_number"),
  claimedAtBlock: text("claimed_at_block").notNull(),
  failureReason: text("failure_reason"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [index("payments_status_idx").on(t.status)]);

export const checkpoints = pgTable("checkpoints", {
  id: text("id").primaryKey(),
  onchainId: text("onchain_id"),
  root: text("root").notNull().unique(),
  leafCount: integer("leaf_count").notNull(),
  periodStart: integer("period_start").notNull(),
  periodEnd: integer("period_end").notNull(),
  transactionHash: text("transaction_hash"),
  status: text("status", { enum: ["pending", "committed"] }).notNull(),
  createdAt: integer("created_at").notNull(),
});

export const calls = pgTable("calls", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  transport: text("transport", { enum: ["rest", "mcp"] }).notNull(),
  payloadHash: text("payload_hash").notNull().unique(),
  nonce: text("nonce").notNull(),
  signer: text("signer").notNull(),
  signature: text("signature").notNull(),
  issuedAt: integer("issued_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  freshness: text("freshness").notNull(),
  latencyMs: integer("latency_ms").notNull(),
  paymentId: text("payment_id").unique().references(() => payments.id),
  checkpointId: text("checkpoint_id").references(() => checkpoints.id),
  leafIndex: integer("leaf_index"),
}, (t) => [index("calls_issued_idx").on(t.issuedAt), index("calls_checkpoint_idx").on(t.checkpointId, t.leafIndex)]);

export const nonces = pgTable("nonces", { nonce: text("nonce").primaryKey(), createdAt: integer("created_at").notNull() });
