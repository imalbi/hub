CREATE TABLE `cloud_limiter` (
	`id` integer PRIMARY KEY,
	`calls_json` text NOT NULL,
	`paused_until` integer NOT NULL,
	`next_pause_ms` integer NOT NULL,
	`updated_at` integer NOT NULL
);
