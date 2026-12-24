CREATE TABLE `deployment` (
	`id` text PRIMARY KEY NOT NULL,
	`epoch` text NOT NULL,
	`only` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `deployment_only_unique` ON `deployment` (`only`);