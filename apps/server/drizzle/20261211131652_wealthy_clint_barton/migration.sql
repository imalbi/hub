CREATE TABLE `agent_results` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`writer` text NOT NULL,
	`created_at` integer NOT NULL,
	`read_at` integer,
	`title` text NOT NULL,
	`summary` text NOT NULL,
	`link` text,
	`dedupe_key` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_results_writer_dedupe_idx` ON `agent_results` (`writer`,`dedupe_key`);--> statement-breakpoint
CREATE INDEX `agent_results_created_at_idx` ON `agent_results` (`created_at`);