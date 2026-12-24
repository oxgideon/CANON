CREATE TABLE "calls" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"transport" text NOT NULL,
	"payload_hash" text NOT NULL,
	"nonce" text NOT NULL,
	"signer" text NOT NULL,
	"signature" text NOT NULL,
	"issued_at" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"freshness" text NOT NULL,
	"latency_ms" bigint NOT NULL,
	"payment_id" text,
	"checkpoint_id" text,
	"leaf_index" bigint,
	CONSTRAINT "calls_payload_hash_unique" UNIQUE("payload_hash"),
	CONSTRAINT "calls_payment_id_unique" UNIQUE("payment_id")
);
--> statement-breakpoint
CREATE TABLE "checkpoints" (
	"id" text PRIMARY KEY NOT NULL,
	"onchain_id" text,
	"root" text NOT NULL,
	"leaf_count" bigint NOT NULL,
	"period_start" bigint NOT NULL,
	"period_end" bigint NOT NULL,
	"transaction_hash" text,
	"status" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "checkpoints_root_unique" UNIQUE("root")
);
--> statement-breakpoint
CREATE TABLE "nonces" (
	"nonce" text PRIMARY KEY NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" text PRIMARY KEY NOT NULL,
	"payer" text NOT NULL,
	"authorization_nonce" text NOT NULL,
	"authorization_key" text NOT NULL,
	"signature_hash" text NOT NULL,
	"kind" text NOT NULL,
	"network" text NOT NULL,
	"asset" text NOT NULL,
	"pay_to" text NOT NULL,
	"amount_units" text NOT NULL,
	"status" text NOT NULL,
	"transaction_hash" text,
	"block_number" text,
	"claimed_at_block" text NOT NULL,
	"failure_reason" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "payments_authorization_key_unique" UNIQUE("authorization_key"),
	CONSTRAINT "payments_transaction_hash_unique" UNIQUE("transaction_hash")
);
--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_checkpoint_id_checkpoints_id_fk" FOREIGN KEY ("checkpoint_id") REFERENCES "public"."checkpoints"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calls_issued_idx" ON "calls" USING btree ("issued_at");--> statement-breakpoint
CREATE INDEX "calls_checkpoint_idx" ON "calls" USING btree ("checkpoint_id","leaf_index");--> statement-breakpoint
CREATE INDEX "payments_status_idx" ON "payments" USING btree ("status");