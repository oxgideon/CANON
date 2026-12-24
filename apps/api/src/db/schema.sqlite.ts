import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// Mirrored in schema.pg.ts. Change both, then run `pnpm --filter @canon/api db:generate`.

/**
 * One row per x402 authorization. Every step is saved before the next one starts, so an interrupted payment can be
 * finished without reading any source again or charging again:
 *
 *   claimed -> prepared -> settling -> settled -> signed
 *
 * The other endings are decided only by finalized blocks, because what they say cannot be taken back:
 *
 *   prepared, settling or settled -> void      the authorization can no longer be spent on this call
 *   claimed -> removed                         the same, and nothing was ever prepared
 *   claimed or settled -> refund_due -> refunded     paid, but never signed
 *   signed -> reversed                         delivered, but a reorganization undid the payment for good
 */
export const PAYMENT_STATUSES = ["claimed", "prepared", "settling", "settled", "signed", "void", "refund_due", "refunded", "reversed"] as const;

export const payments = sqliteTable("payments", {
  id: text("id").primaryKey(),
  payer: text("payer").notNull(),
  authorizationNonce: text("authorization_nonce").notNull(),
  /** Network, token, payer and nonce together, so one authorization can buy only one response. */
  authorizationKey: text("authorization_key").notNull().unique(),
  signatureHash: text("signature_hash").notNull(),
  /** Binds the authorization to one endpoint and input. */
  requestHash: text("request_hash").notNull(),
  /** Hash of the client's secret retrieval nonce with the two values above. The nonce itself is never stored. */
  retrievalHash: text("retrieval_hash").notNull(),
  endpoint: text("endpoint").notNull(),
  network: text("network").notNull(),
  asset: text("asset").notNull(),
  payTo: text("pay_to").notNull(),
  amountUnits: text("amount_units").notNull(),
  /** Unix seconds after which the authorization cannot be used. */
  validBefore: integer("valid_before").notNull(),
  status: text("status", { enum: PAYMENT_STATUSES }).notNull(),
  /** The exact RFC 8785 text to be signed, saved before settlement and removed once signed or void. */
  payload: text("payload"),
  payloadHash: text("payload_hash"),
  responseNonce: text("response_nonce"),
  /** The complete response, kept until it expires. */
  envelope: text("envelope"),
  /** When the stored contents are removed, in milliseconds. */
  retainUntil: integer("retain_until"),
  transactionHash: text("transaction_hash"),
  /** Several payments can share a transaction, so a payment is identified by its transfer. */
  transferLogIndex: integer("transfer_log_index"),
  blockNumber: text("block_number"),
  /** The transaction that the signed response names, if a reorganization has since moved the payment to another one. */
  signedTransactionHash: text("signed_transaction_hash"),
  /** When the transfer was seen in a finalized block. Until then a reorganization could still undo it. */
  finalizedAt: integer("finalized_at"),
  claimedAtBlock: text("claimed_at_block").notNull(),
  failureReason: text("failure_reason"),
  refundTransactionHash: text("refund_transaction_hash"),
  refundLogIndex: integer("refund_log_index"),
  /** The request working on this payment, and when it is presumed dead. */
  lease: text("lease"),
  leaseUntil: integer("lease_until").notNull(),
  createdAt: integer("created_at").notNull(),
  /** The last change, or the last look at the chain while the outcome is open. */
  updatedAt: integer("updated_at").notNull(),
}, (t) => [
  index("payments_status_idx").on(t.status, t.finalizedAt),
  uniqueIndex("payments_transfer_unique").on(t.transactionHash, t.transferLogIndex),
  uniqueIndex("payments_refund_unique").on(t.refundTransactionHash, t.refundLogIndex),
]);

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

/** One row per signed response. It holds hashes and the signature, never the contents. */
export const calls = sqliteTable("calls", {
  id: text("id").primaryKey(),
  endpoint: text("endpoint").notNull(),
  transport: text("transport", { enum: ["rest", "mcp"] }).notNull(),
  payloadHash: text("payload_hash").notNull(),
  nonce: text("nonce").notNull(),
  signer: text("signer").notNull(),
  signature: text("signature").notNull().unique(),
  issuedAt: integer("issued_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  /** For ordering: `issuedAt` has whole seconds only. */
  createdAt: integer("created_at").notNull(),
  isStale: integer("is_stale", { mode: "boolean" }).notNull(),
  latencyMs: integer("latency_ms").notNull(),
  paymentId: text("payment_id").unique().references(() => payments.id),
  checkpointId: text("checkpoint_id").references(() => checkpoints.id),
  leafIndex: integer("leaf_index"),
}, (t) => [index("calls_issued_idx").on(t.issuedAt), index("calls_created_idx").on(t.createdAt), index("calls_checkpoint_idx").on(t.checkpointId, t.leafIndex)]);

export const nonces = sqliteTable("nonces", { nonce: text("nonce").primaryKey(), createdAt: integer("created_at").notNull() });
