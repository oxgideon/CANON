CREATE TABLE `calls` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`transport` text NOT NULL,
	`payload_hash` text NOT NULL,
	`nonce` text NOT NULL,
	`signer` text NOT NULL,
	`signature` text NOT NULL,
	`issued_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`freshness` text NOT NULL,
	`latency_ms` integer NOT NULL,
	`payment_id` text,
	`checkpoint_id` text,
	`leaf_index` integer,
	FOREIGN KEY (`payment_id`) REFERENCES `payments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`checkpoint_id`) REFERENCES `checkpoints`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calls_payload_hash_unique` ON `calls` (`payload_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `calls_payment_id_unique` ON `calls` (`payment_id`);--> statement-breakpoint
CREATE INDEX `calls_issued_idx` ON `calls` (`issued_at`);--> statement-breakpoint
CREATE INDEX `calls_checkpoint_idx` ON `calls` (`checkpoint_id`,`leaf_index`);--> statement-breakpoint
CREATE TABLE `checkpoints` (
	`id` text PRIMARY KEY NOT NULL,
	`onchain_id` text,
	`root` text NOT NULL,
	`leaf_count` integer NOT NULL,
	`period_start` integer NOT NULL,
	`period_end` integer NOT NULL,
	`transaction_hash` text,
	`status` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `checkpoints_root_unique` ON `checkpoints` (`root`);--> statement-breakpoint
CREATE TABLE `nonces` (
	`nonce` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `payments` (
	`id` text PRIMARY KEY NOT NULL,
	`payer` text NOT NULL,
	`authorization_nonce` text NOT NULL,
	`authorization_key` text NOT NULL,
	`signature_hash` text NOT NULL,
	`kind` text NOT NULL,
	`network` text NOT NULL,
	`asset` text NOT NULL,
	`pay_to` text NOT NULL,
	`amount_units` text NOT NULL,
	`status` text NOT NULL,
	`transaction_hash` text,
	`block_number` text,
	`claimed_at_block` text NOT NULL,
	`failure_reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `payments_authorization_key_unique` ON `payments` (`authorization_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `payments_transaction_hash_unique` ON `payments` (`transaction_hash`);--> statement-breakpoint
CREATE INDEX `payments_status_idx` ON `payments` (`status`);