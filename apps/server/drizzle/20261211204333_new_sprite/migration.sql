CREATE TABLE `calendar_people` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`tint` text DEFAULT 'accent' NOT NULL,
	`show_calendar` integer DEFAULT true NOT NULL,
	`show_today` integer DEFAULT true NOT NULL,
	`show_deck` integer DEFAULT true NOT NULL,
	`show_overview` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `calendar_events` ADD `person_id` text;--> statement-breakpoint
ALTER TABLE `calendar_series` ADD `person_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_people_name_idx` ON `calendar_people` (lower("name"));
--> statement-breakpoint
INSERT INTO `calendar_people` (`id`, `name`, `created_at`)
SELECT lower(hex(randomblob(16))), min(trim(`person`)), CAST(unixepoch('subsec') * 1000 AS integer)
FROM (
	SELECT `person` FROM `calendar_events` WHERE `kind` = 'shift'
	UNION ALL
	SELECT `person` FROM `calendar_series` WHERE `kind` = 'shift'
)
WHERE trim(coalesce(`person`, '')) <> ''
GROUP BY lower(trim(`person`))
HAVING NOT EXISTS (SELECT 1 FROM `calendar_people` WHERE lower(`name`) = lower(trim(`person`)));
--> statement-breakpoint
UPDATE `calendar_events` SET `person_id` = (SELECT `id` FROM `calendar_people` WHERE lower(`name`) = lower(trim(`calendar_events`.`person`)))
WHERE `person_id` IS NULL AND `kind` = 'shift' AND trim(coalesce(`person`, '')) <> '';
--> statement-breakpoint
UPDATE `calendar_series` SET `person_id` = (SELECT `id` FROM `calendar_people` WHERE lower(`name`) = lower(trim(`calendar_series`.`person`)))
WHERE `person_id` IS NULL AND `kind` = 'shift' AND trim(coalesce(`person`, '')) <> '';
