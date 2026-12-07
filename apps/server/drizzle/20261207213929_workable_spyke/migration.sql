CREATE TABLE `job_schedules` (
	`id` text PRIMARY KEY,
	`action` text NOT NULL,
	`kind` text NOT NULL,
	`time` text,
	`weekdays` integer,
	`every_minutes` integer,
	`enabled` integer DEFAULT true NOT NULL,
	`last_run_at` integer,
	`last_outcome` text,
	`last_message` text
);
