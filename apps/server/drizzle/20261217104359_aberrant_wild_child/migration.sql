ALTER TABLE `cloud_limiter` ADD `profile` text DEFAULT 'default' NOT NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_cloud_limiter` (
	`id` integer PRIMARY KEY,
	`profile` text DEFAULT 'default' NOT NULL UNIQUE,
	`calls_json` text NOT NULL,
	`paused_until` integer NOT NULL,
	`next_pause_ms` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_cloud_limiter`(`id`, `calls_json`, `paused_until`, `next_pause_ms`, `updated_at`) SELECT `id`, `calls_json`, `paused_until`, `next_pause_ms`, `updated_at` FROM `cloud_limiter`;--> statement-breakpoint
DROP TABLE `cloud_limiter`;--> statement-breakpoint
ALTER TABLE `__new_cloud_limiter` RENAME TO `cloud_limiter`;--> statement-breakpoint
PRAGMA foreign_keys=ON;