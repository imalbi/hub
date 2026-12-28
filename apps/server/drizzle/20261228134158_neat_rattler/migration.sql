CREATE TABLE `pending_proposals` (
	`id` text PRIMARY KEY,
	`agent_id` integer NOT NULL,
	`name` text NOT NULL,
	`action` text NOT NULL,
	`label` text NOT NULL,
	`input_json` text NOT NULL,
	`device_forbidden` integer NOT NULL,
	`turn_id` integer,
	`writer` text,
	`expires_at` integer NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `pending_proposals_expires_idx` ON `pending_proposals` (`expires_at`);