-- canon/1 rows are kept. A payment that was taken but not delivered has no saved response, so it is checked against the
-- chain again and becomes a refund that is due if it was paid. Old rows have no retrieval nonce, so none can be fetched.
DROP INDEX `calls_payload_hash_unique`;--> statement-breakpoint
ALTER TABLE `calls` ADD `endpoint` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `calls` ADD `is_stale` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `calls_signature_unique` ON `calls` (`signature`);--> statement-breakpoint
UPDATE `calls` SET `endpoint` = CASE `kind` WHEN 'normalize' THEN '/v1/normalize' WHEN 'stock.quote' THEN '/v1/quote' WHEN 'dex.liquidity' THEN '/v1/dex/liquidity' WHEN 'wallet.state' THEN '/v1/wallet/state' ELSE '/v1/tx/decode' END, `is_stale` = `freshness` <> 'fresh';--> statement-breakpoint
ALTER TABLE `calls` DROP COLUMN `kind`;--> statement-breakpoint
ALTER TABLE `calls` DROP COLUMN `freshness`;--> statement-breakpoint
DROP INDEX `payments_transaction_hash_unique`;--> statement-breakpoint
ALTER TABLE `payments` ADD `request_hash` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `payments` ADD `retrieval_hash` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `payments` ADD `endpoint` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `payments` ADD `valid_before` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `payments` ADD `payload` text;--> statement-breakpoint
ALTER TABLE `payments` ADD `payload_hash` text;--> statement-breakpoint
ALTER TABLE `payments` ADD `response_nonce` text;--> statement-breakpoint
ALTER TABLE `payments` ADD `envelope` text;--> statement-breakpoint
ALTER TABLE `payments` ADD `retain_until` integer;--> statement-breakpoint
ALTER TABLE `payments` ADD `transfer_log_index` integer;--> statement-breakpoint
ALTER TABLE `payments` ADD `refund_transaction_hash` text;--> statement-breakpoint
ALTER TABLE `payments` ADD `refund_log_index` integer;--> statement-breakpoint
ALTER TABLE `payments` ADD `lease` text;--> statement-breakpoint
ALTER TABLE `payments` ADD `lease_until` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `payments_transfer_unique` ON `payments` (`transaction_hash`,`transfer_log_index`);--> statement-breakpoint
CREATE UNIQUE INDEX `payments_refund_unique` ON `payments` (`refund_transaction_hash`,`refund_log_index`);--> statement-breakpoint
UPDATE `payments` SET `endpoint` = CASE `kind` WHEN 'normalize' THEN '/v1/normalize' WHEN 'stock.quote' THEN '/v1/quote' WHEN 'dex.liquidity' THEN '/v1/dex/liquidity' WHEN 'wallet.state' THEN '/v1/wallet/state' ELSE '/v1/tx/decode' END, `valid_before` = `created_at` / 1000 + 3600, `status` = CASE `status` WHEN 'paid' THEN 'signed' ELSE 'settling' END;--> statement-breakpoint
ALTER TABLE `payments` DROP COLUMN `kind`;--> statement-breakpoint
ALTER TABLE `calls` ADD `created_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `calls` SET `created_at` = `issued_at`;--> statement-breakpoint
CREATE INDEX `calls_created_idx` ON `calls` (`created_at`);