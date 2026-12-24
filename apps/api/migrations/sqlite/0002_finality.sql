DROP INDEX `payments_status_idx`;--> statement-breakpoint
ALTER TABLE `payments` ADD `finalized_at` integer;--> statement-breakpoint
CREATE INDEX `payments_status_idx` ON `payments` (`status`,`finalized_at`);