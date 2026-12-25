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
  readAt: integer("read_at"),
  envelope: text("envelope"),
  release: text("release"),
  retainUntil: integer("retain_until"),
  heldSince: integer("held_since"),
  transactionHash: text("transaction_hash"),
  transferLogIndex: integer("transfer_log_index"),
  blockNumber: text("block_number"),
  signedTransactionHash: text("signed_transaction_hash"),
  correction: text("correction"),
  finalizedAt: integer("finalized_at"),
  claimedAtBlock: text("claimed_at_block").notNull(),
  paidUnits: text("paid_units"),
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
  format: text("format").notNull().default("canon/2"),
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
  witness: text("witness"),
});

export const witnessLog = pgTable("witness_log", {
  id: text("id").primaryKey(),
  generation: integer("generation").notNull(),
  seq: integer("seq").notNull(),
  head: text("head").notNull(),
  kind: text("kind").notNull(),
  key: text("key").notNull(),
  data: text("data").notNull(),
  actor: text("actor").notNull(),
}, (t) => [index("witness_log_seq_idx").on(t.generation, t.seq), index("witness_log_key_idx").on(t.key)]);

export const candidates = pgTable("candidates", {
  hash: text("hash").primaryKey(),
  paymentId: text("payment_id").notNull(),
  envelope: text("envelope").notNull(),
  transactionHash: text("transaction_hash").notNull(),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
}, (t) => [index("candidates_payment_idx").on(t.paymentId)]);

export const refunds = pgTable("refunds", {
  paymentId: text("payment_id").primaryKey().references(() => payments.id),
  status: text("status", { enum: ["approved", "signed", "sent", "refunded", "investigate"] }).notNull(),
  wallet: text("wallet").notNull(),
  nonce: text("nonce").notNull().unique(),
  requestedBy: text("requested_by").notNull(),
  approvedBy: text("approved_by").notNull(),
  validBefore: integer("valid_before").notNull(),
  signature: text("signature"),
  reportedHash: text("reported_hash"),
  note: text("note"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
