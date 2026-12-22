CREATE TABLE `calendar_event_people` (
	`event_id` text NOT NULL,
	`person_id` text NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `calendar_event_people_pk` PRIMARY KEY(`event_id`, `person_id`),
	CONSTRAINT `fk_calendar_event_people_event_id_calendar_events_id_fk` FOREIGN KEY (`event_id`) REFERENCES `calendar_events`(`id`) ON DELETE CASCADE, -- guard-private: allow generated foreign key name
	CONSTRAINT `fk_calendar_event_people_person_id_calendar_people_id_fk` FOREIGN KEY (`person_id`) REFERENCES `calendar_people`(`id`) -- guard-private: allow generated foreign key name
);
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `place` text;