CREATE TABLE `refunds` (
	`payment_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`wallet` text NOT NULL,
	`nonce` text NOT NULL,
	`requested_by` text NOT NULL,
	`approved_by` text NOT NULL,
	`valid_before` integer NOT NULL,
	`signature` text,
	`reported_hash` text,
	`note` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`payment_id`) REFERENCES `payments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `refunds_nonce_unique` ON `refunds` (`nonce`);