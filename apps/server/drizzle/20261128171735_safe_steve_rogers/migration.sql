CREATE TABLE `extraction_reviews` (
	`id` text PRIMARY KEY,
	`review_json` text NOT NULL,
	`state` text NOT NULL,
	`outcome_json` text
);
