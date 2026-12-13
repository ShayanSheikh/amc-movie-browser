CREATE TABLE `seventy_mm_coverage` (
	`movie_id` integer NOT NULL,
	`theatre_id` integer NOT NULL,
	`seeded_at` text NOT NULL,
	PRIMARY KEY(`movie_id`, `theatre_id`)
);
--> statement-breakpoint
CREATE TABLE `seventy_mm_dates` (
	`movie_id` integer NOT NULL,
	`theatre_id` integer NOT NULL,
	`date` text NOT NULL,
	`first_seen_at` text NOT NULL,
	PRIMARY KEY(`movie_id`, `theatre_id`, `date`)
);
--> statement-breakpoint
CREATE TABLE `seventy_mm_theatres` (
	`theatre_id` integer PRIMARY KEY NOT NULL,
	`last_posted_date` text,
	`last_sweep_at` text
);
--> statement-breakpoint
ALTER TABLE `settings` ADD `last_70mm_check_at` text;--> statement-breakpoint
ALTER TABLE `settings` ADD `last_70mm_error` text;--> statement-breakpoint
ALTER TABLE `watchlist` ADD `alert_70mm` integer DEFAULT false NOT NULL;