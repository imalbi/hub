CREATE TABLE `peers` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`node_id` text NOT NULL UNIQUE,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`token_hash` text NOT NULL UNIQUE,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`last_seen_ip` text,
	`last_manifest_json` text
);
