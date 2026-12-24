CREATE TABLE "refunds" (
	"payment_id" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"wallet" text NOT NULL,
	"nonce" text NOT NULL,
	"requested_by" text NOT NULL,
	"approved_by" text NOT NULL,
	"valid_before" bigint NOT NULL,
	"signature" text,
	"reported_hash" text,
	"note" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "refunds_nonce_unique" UNIQUE("nonce")
);
--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;