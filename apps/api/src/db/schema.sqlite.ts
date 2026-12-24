import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Mirrored in schema.pg.ts. Change both, then run `pnpm --filter @canon/api db:generate`.

/** One row per x402 authorization. `paid` is set only after the settlement was confirmed onchain. */
export const payments = sqliteTable("payments", {
  id: text("id").primaryKey(),
  payer: text("payer").notNull(),
  authorizationNonce: text("authorization_nonce").notNull(),
  /** Payer and nonce together, so one authorization can buy only one response. */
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

export const checkpoints = sqliteTable("checkpoints", {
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

/** One row per signed response that was delivered. Response contents are not stored. */
export const calls = sqliteTable("calls", {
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

export const nonces = sqliteTable("nonces", { nonce: text("nonce").primaryKey(), createdAt: integer("created_at").notNull() });
