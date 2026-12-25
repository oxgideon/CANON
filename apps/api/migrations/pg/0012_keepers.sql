ALTER TABLE "calls" ADD COLUMN "format" text DEFAULT 'canon/2' NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "release" text;