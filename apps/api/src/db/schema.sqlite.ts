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
 *   any open one -> paid_otherwise             the authorization sent CANON another amount than was agreed. Money came in,
 *                                              so this is not void, and people have to look at it
 */
export const PAYMENT_STATUSES = ["claimed", "prepared", "settling", "settled", "signed", "void", "refund_due", "refunded", "reversed", "paid_otherwise"] as const;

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
  /** When the saved payload was read, in milliseconds. A response expires a fixed time after this. */
  readAt: integer("read_at"),
  /** The complete response, kept for 30 days so that a payer who lost the answer can fetch the same bytes again. */
  envelope: text("envelope"),
  /** What both keepers signed about that response, and where it became public, as JSON. Without it no paid response is sent. */
  release: text("release"),
  /** When the stored contents are removed, in milliseconds. */
  retainUntil: integer("retain_until"),
  /** Since when operators have to look at it first. `retainUntil` moves by as long as that takes. */
  heldSince: integer("held_since"),
  transactionHash: text("transaction_hash"),
  /** Several payments can share a transaction, so a payment is identified by its transfer. */
  transferLogIndex: integer("transfer_log_index"),
  blockNumber: text("block_number"),
  /** The transaction that the signed response names, if a reorganization has since moved the payment to another one. */
  signedTransactionHash: text("signed_transaction_hash"),
  /** The attestation signed again for the final transaction, as JSON, if that is not the one the response names. */
  correction: text("correction"),
  /** When the transfer was seen in a finalized block. Until then a reorganization could still undo it. */
  finalizedAt: integer("finalized_at"),
  claimedAtBlock: text("claimed_at_block").notNull(),
  /** What arrived, if the authorization sent CANON another amount than was agreed. */
  paidUnits: text("paid_units"),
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
  /** The format of the response, which says what its signature covers. */
  format: text("format").notNull().default("canon/2"),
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

/**
 * Settlements signed by CANON's own gas wallet, each saved before it is sent. After a crash the same bytes are sent
 * again, so a nonce is never given to two payments and never left unused with others waiting behind it.
 */
export const gasTransactions = sqliteTable("gas_transactions", {
  hash: text("hash").primaryKey(),
  wallet: text("wallet").notNull(),
  nonce: integer("nonce").notNull(),
  /** 0 for the first transaction with this nonce. Later ones are the same call at a higher fee. */
  attempt: integer("attempt").notNull(),
  /** Which payment authorization it submits. */
  authorization: text("authorization").notNull(),
  payer: text("payer").notNull(),
  raw: text("raw").notNull(),
  /**
   * The same for every attempt with one nonce. `mined`: in a block that a reorganization could still undo. `lost`: the
   * nonce was used by a transaction that CANON does not know.
   */
  status: text("status", { enum: ["pending", "mined", "final", "lost"] }).notNull(),
  /** Which of the attempts was mined. */
  minedHash: text("mined_hash"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [uniqueIndex("gas_transactions_nonce_unique").on(t.wallet, t.nonce, t.attempt), index("gas_transactions_status_idx").on(t.wallet, t.status)]);

/** One row, which names this database of payments. Every payment names it too. `only` is always 1. */
export const deployment = sqliteTable("deployment", {
  id: text("id").primaryKey(),
  epoch: text("epoch").notNull(),
  only: integer("only").notNull().unique(),
  createdAt: integer("created_at").notNull(),
  /** The deployment id of the witness it was first used with. Another one could pay a refund twice. */
  witness: text("witness"),
});

/**
 * A copy of everything the witness acknowledged, so that each of the two databases can show that the other lost
 * something. `generation` goes up when operators deal with a loss: only the newest one has to match the witness.
 */
export const witnessLog = sqliteTable("witness_log", {
  /** Generation and sequence number. */
  id: text("id").primaryKey(),
  generation: integer("generation").notNull(),
  seq: integer("seq").notNull(),
  head: text("head").notNull(),
  kind: text("kind").notNull(),
  key: text("key").notNull(),
  data: text("data").notNull(),
  actor: text("actor").notNull(),
}, (t) => [index("witness_log_seq_idx").on(t.generation, t.seq), index("witness_log_key_idx").on(t.key)]);

/**
 * Signed responses that a payment could be decided for. Saved before the witness is asked, so that a crash after the
 * decision loses nothing. At most one of them is ever delivered.
 */
export const candidates = sqliteTable("candidates", {
  /** Hash of `envelope`, which is what the witness decides on. */
  hash: text("hash").primaryKey(),
  paymentId: text("payment_id").notNull(),
  envelope: text("envelope").notNull(),
  transactionHash: text("transaction_hash").notNull(),
  expiresAt: integer("expires_at").notNull(),
  createdAt: integer("created_at").notNull(),
}, (t) => [index("candidates_payment_idx").on(t.paymentId)]);

/**
 * The refund of a payment, once two people have agreed to it. One row for each payment, and one authorization nonce for
 * ever, so that USDG itself refuses a second one. Only finalized events of USDG end it.
 */
export const refunds = sqliteTable("refunds", {
  paymentId: text("payment_id").primaryKey().references(() => payments.id),
  status: text("status", { enum: ["approved", "signed", "sent", "refunded", "investigate"] }).notNull(),
  /** The multisig that pays. */
  wallet: text("wallet").notNull(),
  nonce: text("nonce").notNull().unique(),
  requestedBy: text("requested_by").notNull(),
  approvedBy: text("approved_by").notNull(),
  validBefore: integer("valid_before").notNull(),
  signature: text("signature"),
  /** What an operator says it was sent in. A hint, and never proof. */
  reportedHash: text("reported_hash"),
  note: text("note"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
