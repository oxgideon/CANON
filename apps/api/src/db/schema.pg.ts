import { bigint, boolean, index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { PAYMENT_STATUSES } from "./schema.sqlite.js";

/** Millisecond timestamps overflow a Postgres integer. */
const integer = (name: string) => bigint(name, { mode: "number" });

// Mirrors schema.sqlite.ts, which documents the columns.

export const payments = pgTable("payments", {
  id: text("id").primaryKey(),
  payer: text("payer").notNull(),
  authorizationNonce: text("authorization_nonce").notNull(),
  authorizationKey: text("authorization_key").notNull().unique(),
  signatureHash: text("signature_hash").notNull(),
  requestHash: text("request_hash").notNull(),
  retrievalHash: text("retrieval_hash").notNull(),
  endpoint: text("endpoint").notNull(),
  network: text("network").notNull(),
  asset: text("asset").notNull(),
  payTo: text("pay_to").notNull(),
  amountUnits: text("amount_units").notNull(),
  validBefore: integer("valid_before").notNull(),
  status: text("status", { enum: PAYMENT_STATUSES }).notNull(),
  payload: text("payload"),
  payloadHash: text("payload_hash"),
  responseNonce: text("response_nonce"),
  envelope: text("envelope"),
  retainUntil: integer("retain_until"),
  transactionHash: text("transaction_hash"),
  transferLogIndex: integer("transfer_log_index"),
  blockNumber: text("block_number"),
  signedTransactionHash: text("signed_transaction_hash"),
  finalizedAt: integer("finalized_at"),
  claimedAtBlock: text("claimed_at_block").notNull(),
  failureReason: text("failure_reason"),
  refundTransactionHash: text("refund_transaction_hash"),
  refundLogIndex: integer("refund_log_index"),
  lease: text("lease"),
  leaseUntil: integer("lease_until").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [
  index("payments_status_idx").on(t.status, t.finalizedAt),
  uniqueIndex("payments_transfer_unique").on(t.transactionHash, t.transferLogIndex),
  uniqueIndex("payments_refund_unique").on(t.refundTransactionHash, t.refundLogIndex),
]);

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
  endpoint: text("endpoint").notNull(),
  transport: text("transport", { enum: ["rest", "mcp"] }).notNull(),
  payloadHash: text("payload_hash").notNull(),
  nonce: text("nonce").notNull(),
  signer: text("signer").notNull(),
  signature: text("signature").notNull().unique(),
  issuedAt: integer("issued_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
  isStale: boolean("is_stale").notNull(),
  latencyMs: integer("latency_ms").notNull(),
  paymentId: text("payment_id").unique().references(() => payments.id),
  checkpointId: text("checkpoint_id").references(() => checkpoints.id),
  leafIndex: integer("leaf_index"),
}, (t) => [index("calls_issued_idx").on(t.issuedAt), index("calls_created_idx").on(t.createdAt), index("calls_checkpoint_idx").on(t.checkpointId, t.leafIndex)]);

export const nonces = pgTable("nonces", { nonce: text("nonce").primaryKey(), createdAt: integer("created_at").notNull() });

export const gasTransactions = pgTable("gas_transactions", {
  hash: text("hash").primaryKey(),
  wallet: text("wallet").notNull(),
  nonce: integer("nonce").notNull(),
  attempt: integer("attempt").notNull(),
  authorization: text("authorization").notNull(),
  payer: text("payer").notNull(),
  raw: text("raw").notNull(),
  status: text("status", { enum: ["pending", "mined", "final", "lost"] }).notNull(),
  minedHash: text("mined_hash"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [uniqueIndex("gas_transactions_nonce_unique").on(t.wallet, t.nonce, t.attempt), index("gas_transactions_status_idx").on(t.wallet, t.status)]);

export const deployment = pgTable("deployment", {
  id: text("id").primaryKey(),
  epoch: text("epoch").notNull(),
  only: integer("only").notNull().unique(),
  createdAt: integer("created_at").notNull(),
});
