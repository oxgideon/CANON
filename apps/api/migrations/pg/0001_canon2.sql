-- canon/1 rows are kept. A payment that was taken but not delivered has no saved response, so it is checked against the
-- chain again and becomes a refund that is due if it was paid. Old rows have no retrieval nonce, so none can be fetched.
ALTER TABLE "calls" DROP CONSTRAINT "calls_payload_hash_unique";--> statement-breakpoint
ALTER TABLE "payments" DROP CONSTRAINT "payments_transaction_hash_unique";--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "endpoint" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "is_stale" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "request_hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "retrieval_hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "endpoint" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "valid_before" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "payload" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "payload_hash" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "response_nonce" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "envelope" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "retain_until" bigint;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "transfer_log_index" bigint;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "refund_transaction_hash" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "refund_log_index" bigint;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "lease" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "lease_until" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "payments_transfer_unique" ON "payments" USING btree ("transaction_hash","transfer_log_index");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_refund_unique" ON "payments" USING btree ("refund_transaction_hash","refund_log_index");--> statement-breakpoint
UPDATE "calls" SET "endpoint" = CASE "kind" WHEN 'normalize' THEN '/v1/normalize' WHEN 'stock.quote' THEN '/v1/quote' WHEN 'dex.liquidity' THEN '/v1/dex/liquidity' WHEN 'wallet.state' THEN '/v1/wallet/state' ELSE '/v1/tx/decode' END, "is_stale" = "freshness" <> 'fresh';--> statement-breakpoint
ALTER TABLE "calls" DROP COLUMN "kind";--> statement-breakpoint
ALTER TABLE "calls" DROP COLUMN "freshness";--> statement-breakpoint
UPDATE "payments" SET "endpoint" = CASE "kind" WHEN 'normalize' THEN '/v1/normalize' WHEN 'stock.quote' THEN '/v1/quote' WHEN 'dex.liquidity' THEN '/v1/dex/liquidity' WHEN 'wallet.state' THEN '/v1/wallet/state' ELSE '/v1/tx/decode' END, "valid_before" = "created_at" / 1000 + 3600, "status" = CASE "status" WHEN 'paid' THEN 'signed' ELSE 'settling' END;--> statement-breakpoint
ALTER TABLE "payments" DROP COLUMN "kind";--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_signature_unique" UNIQUE("signature");--> statement-breakpoint
ALTER TABLE "calls" ALTER COLUMN "endpoint" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "calls" ALTER COLUMN "is_stale" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "payments" ALTER COLUMN "request_hash" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "payments" ALTER COLUMN "retrieval_hash" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "payments" ALTER COLUMN "endpoint" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "payments" ALTER COLUMN "valid_before" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "payments" ALTER COLUMN "lease_until" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "created_at" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "calls" SET "created_at" = "issued_at";--> statement-breakpoint
ALTER TABLE "calls" ALTER COLUMN "created_at" DROP DEFAULT;--> statement-breakpoint
CREATE INDEX "calls_created_idx" ON "calls" USING btree ("created_at");