CREATE TABLE "gas_transactions" (
	"hash" text PRIMARY KEY NOT NULL,
	"wallet" text NOT NULL,
	"nonce" bigint NOT NULL,
	"attempt" bigint NOT NULL,
	"authorization" text NOT NULL,
	"payer" text NOT NULL,
	"raw" text NOT NULL,
	"status" text NOT NULL,
	"mined_hash" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "gas_transactions_nonce_unique" ON "gas_transactions" USING btree ("wallet","nonce","attempt");--> statement-breakpoint
CREATE INDEX "gas_transactions_status_idx" ON "gas_transactions" USING btree ("wallet","status");