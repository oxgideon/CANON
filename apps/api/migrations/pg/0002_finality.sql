DROP INDEX "payments_status_idx";--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "finalized_at" bigint;--> statement-breakpoint
CREATE INDEX "payments_status_idx" ON "payments" USING btree ("status","finalized_at");