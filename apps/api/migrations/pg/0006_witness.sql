CREATE TABLE "candidates" (
	"hash" text PRIMARY KEY NOT NULL,
	"payment_id" text NOT NULL,
	"envelope" text NOT NULL,
	"transaction_hash" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "witness_log" (
	"id" text PRIMARY KEY NOT NULL,
	"generation" bigint NOT NULL,
	"seq" bigint NOT NULL,
	"head" text NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"data" text NOT NULL,
	"actor" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "read_at" bigint;--> statement-breakpoint
CREATE INDEX "candidates_payment_idx" ON "candidates" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX "witness_log_seq_idx" ON "witness_log" USING btree ("generation","seq");--> statement-breakpoint
CREATE INDEX "witness_log_key_idx" ON "witness_log" USING btree ("key");