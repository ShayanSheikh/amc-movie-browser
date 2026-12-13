CREATE TABLE `showtime_status_changes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`showtime_id` integer NOT NULL,
	`movie_id` integer NOT NULL,
	`theatre_id` integer NOT NULL,
	`starts_at` text NOT NULL,
	`field` text NOT NULL,
	`old_value` integer NOT NULL,
	`new_value` integer NOT NULL,
	`seen_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `status_changes_movie_idx` ON `showtime_status_changes` (`movie_id`,`seen_at`);--> statement-breakpoint
ALTER TABLE `showtimes_seen` ADD `is_almost_sold_out` integer;