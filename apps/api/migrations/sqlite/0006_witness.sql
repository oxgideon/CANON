CREATE TABLE `candidates` (
	`hash` text PRIMARY KEY NOT NULL,
	`payment_id` text NOT NULL,
	`envelope` text NOT NULL,
	`transaction_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `candidates_payment_idx` ON `candidates` (`payment_id`);--> statement-breakpoint
CREATE TABLE `witness_log` (
	`id` text PRIMARY KEY NOT NULL,
	`generation` integer NOT NULL,
	`seq` integer NOT NULL,
	`head` text NOT NULL,
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`data` text NOT NULL,
	`actor` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `witness_log_seq_idx` ON `witness_log` (`generation`,`seq`);--> statement-breakpoint
CREATE INDEX `witness_log_key_idx` ON `witness_log` (`key`);--> statement-breakpoint
ALTER TABLE `payments` ADD `read_at` integer;