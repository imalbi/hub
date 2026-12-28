CREATE TABLE `assistant_checkpoint_writes` (
	`thread_id` text NOT NULL,
	`checkpoint_ns` text NOT NULL,
	`checkpoint_id` text NOT NULL,
	`task_id` text NOT NULL,
	`idx` integer NOT NULL,
	`channel` text NOT NULL,
	`task_path` text NOT NULL,
	`type` text NOT NULL,
	`value` text NOT NULL,
	CONSTRAINT `assistant_checkpoint_writes_pk` PRIMARY KEY(`thread_id`, `checkpoint_ns`, `checkpoint_id`, `task_id`, `idx`)
);
--> statement-breakpoint
CREATE TABLE `assistant_checkpoints` (
	`thread_id` text NOT NULL,
	`checkpoint_ns` text NOT NULL,
	`checkpoint_id` text NOT NULL,
	`parent_checkpoint_id` text,
	`type` text NOT NULL,
	`checkpoint` text NOT NULL,
	`metadata_type` text NOT NULL,
	`metadata` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `assistant_checkpoints_pk` PRIMARY KEY(`thread_id`, `checkpoint_ns`, `checkpoint_id`)
);
--> statement-breakpoint
CREATE TABLE `pending_proposals` (
	`id` text PRIMARY KEY,
	`thread_id` text,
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
CREATE INDEX `assistant_checkpoint_writes_thread_idx` ON `assistant_checkpoint_writes` (`thread_id`);--> statement-breakpoint
CREATE INDEX `assistant_checkpoints_thread_idx` ON `assistant_checkpoints` (`thread_id`);--> statement-breakpoint
CREATE INDEX `pending_proposals_thread_idx` ON `pending_proposals` (`thread_id`);--> statement-breakpoint
CREATE INDEX `pending_proposals_expires_idx` ON `pending_proposals` (`expires_at`);