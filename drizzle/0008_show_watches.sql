CREATE TABLE `show_watches` (
	`showtime_id` integer PRIMARY KEY NOT NULL,
	`movie_id` integer NOT NULL,
	`theatre_id` integer NOT NULL,
	`starts_at` text NOT NULL,
	`format` text,
	`purchase_url` text,
	`is_sold_out` integer,
	`is_almost_sold_out` integer,
	`sold_out_since` text,
	`checked_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL
);
