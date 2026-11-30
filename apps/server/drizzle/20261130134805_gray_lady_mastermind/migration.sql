CREATE TABLE `assistant_turns` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`source` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`request` text,
	`question` text,
	`reply` text,
	`status` text NOT NULL,
	`outcome` text,
	`actions` text DEFAULT '[]' NOT NULL,
	`unknown_tools` text DEFAULT '[]' NOT NULL,
	`capture_ms` integer,
	`transcription_ms` integer,
	`planning_ms` integer,
	`execution_ms` integer
);
