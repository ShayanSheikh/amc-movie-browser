import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

const createdAt = () =>
  text("created_at")
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);

export const theatres = sqliteTable("theatres", {
  id: integer("id").primaryKey(), // AMC theatre id
  name: text("name").notNull(),
  slug: text("slug"),
  address: text("address"),
  city: text("city"),
  state: text("state"),
  postalCode: text("postal_code"),
  isFavorite: integer("is_favorite", { mode: "boolean" }).notNull().default(false),
});

export const movies = sqliteTable("movies", {
  id: integer("id").primaryKey(), // AMC movie id
  name: text("name").notNull(),
  slug: text("slug"),
  releaseDate: text("release_date"),
  posterUrl: text("poster_url"),
  runTime: integer("run_time"),
  rating: text("rating"),
  aListEligible: integer("a_list_eligible", { mode: "boolean" }),
  ticketsOnSaleAt: text("tickets_on_sale_at"), // UTC ISO
});

export const watchlist = sqliteTable("watchlist", {
  movieId: integer("movie_id")
    .primaryKey()
    .references(() => movies.id, { onDelete: "cascade" }),
  notes: text("notes"),
  addedAt: createdAt(),
  /**
   * Set once the movie's ticket on-sale time has been dealt with: alerted, or skipped because
   * tickets were already on sale when it was added (or the time passed long ago).
   */
  onSaleSeenAt: text("on_sale_seen_at"),
  /** Watch for new dates of 70mm shows (see src/lib/poll/run70mm.ts). */
  alert70mm: integer("alert_70mm", { mode: "boolean" }).notNull().default(false),
  /** Only showtimes in this format count (dashboard, alerts, deadlines), e.g. "IMAX 70MM". Null: all. */
  formatFilter: text("format_filter"),
});

/**
 * Records which (movie, theatre) pairs have been polled at least once. The first poll of
 * a pair seeds showtimes_seen without alerting, so newly added items don't spam alerts.
 */
export const pollCoverage = sqliteTable(
  "poll_coverage",
  {
    movieId: integer("movie_id").notNull(),
    theatreId: integer("theatre_id").notNull(),
    firstPolledAt: createdAt(),
    /**
     * Last date (YYYY-MM-DD) fetched for this pair. Shows on later dates aren't new when the window
     * slides onto them (or daysAhead grows): they were only out of view, so they're recorded silently.
     */
    coveredThrough: text("covered_through"),
  },
  (t) => [primaryKey({ columns: [t.movieId, t.theatreId] })],
);

export const showtimesSeen = sqliteTable(
  "showtimes_seen",
  {
    id: integer("id").primaryKey(), // AMC showtime id
    movieId: integer("movie_id").notNull(),
    theatreId: integer("theatre_id").notNull(),
    startsAt: text("starts_at").notNull(), // local wall-clock ISO
    format: text("format"),
    isSoldOut: integer("is_sold_out", { mode: "boolean" }).notNull().default(false),
    /** Null for rows from before this was recorded (so the first value seen isn't logged as a change). */
    isAlmostSoldOut: integer("is_almost_sold_out", { mode: "boolean" }),
    purchaseUrl: text("purchase_url"),
    firstSeenAt: createdAt(),
    /** Last poll that returned this showtime. Rows that stop appearing are treated as removed. */
    lastSeenAt: text("last_seen_at").notNull(),
  },
  (t) => [index("showtimes_movie_theatre_idx").on(t.movieId, t.theatreId, t.startsAt)],
);

/**
 * Every change of a 70mm show's sold-out / almost-sold-out flag, as seen by the regular poll, for
 * the 70mm availability board. Movie, theatre and start time are copied in so the log outlives
 * the showtimes_seen row (which is dropped a day after the show).
 */
export const showtimeStatusChanges = sqliteTable(
  "showtime_status_changes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    showtimeId: integer("showtime_id").notNull(),
    movieId: integer("movie_id").notNull(),
    theatreId: integer("theatre_id").notNull(),
    startsAt: text("starts_at").notNull(), // local wall-clock ISO
    field: text("field").$type<"sold_out" | "almost_sold_out">().notNull(),
    oldValue: integer("old_value", { mode: "boolean" }).notNull(),
    newValue: integer("new_value", { mode: "boolean" }).notNull(),
    seenAt: text("seen_at").notNull(),
    /** Set on an almost_sold_out true -> false change that raised a "seats opened" alert. */
    alertId: integer("alert_id"),
    /** What the seat map showed for that alert: real seats (true) or e.g. one wheelchair seat (false). */
    realSeats: integer("real_seats", { mode: "boolean" }),
  },
  (t) => [index("status_changes_movie_idx").on(t.movieId, t.seenAt)],
);

/**
 * 70mm date watching. Per favorite theatre: the furthest date AMC has posted any showtimes for
 * (new dates are added past it) and when every posted date was last swept.
 */
export const seventyMmTheatres = sqliteTable("seventy_mm_theatres", {
  theatreId: integer("theatre_id").primaryKey(),
  lastPostedDate: text("last_posted_date"), // YYYY-MM-DD
  lastSweepAt: text("last_sweep_at"),
});

/** (movie, theatre) pairs whose posted 70mm dates have been recorded once, silently. */
export const seventyMmCoverage = sqliteTable(
  "seventy_mm_coverage",
  {
    movieId: integer("movie_id").notNull(),
    theatreId: integer("theatre_id").notNull(),
    seededAt: text("seeded_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.movieId, t.theatreId] })],
);

/** Dates on which a movie has had 70mm shows at a theatre. A new row after seeding means an alert. */
export const seventyMmDates = sqliteTable(
  "seventy_mm_dates",
  {
    movieId: integer("movie_id").notNull(),
    theatreId: integer("theatre_id").notNull(),
    date: text("date").notNull(), // YYYY-MM-DD
    firstSeenAt: text("first_seen_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.movieId, t.theatreId, t.date] })],
);

/**
 * Single shows watched closely (from the 70mm board): checked every couple of minutes, with an
 * alert each time one goes from sold out to not sold out. Separate from showtimes_seen, which the
 * regular poll owns and prunes.
 */
export const showWatches = sqliteTable("show_watches", {
  showtimeId: integer("showtime_id").primaryKey(),
  movieId: integer("movie_id").notNull(),
  theatreId: integer("theatre_id").notNull(),
  startsAt: text("starts_at").notNull(), // local ISO
  format: text("format"),
  purchaseUrl: text("purchase_url"),
  /** Last seen state; null until the first check. */
  isSoldOut: integer("is_sold_out", { mode: "boolean" }),
  isAlmostSoldOut: integer("is_almost_sold_out", { mode: "boolean" }),
  /** When it last went sold out, to say how long it was gone in the alert. */
  soldOutSince: text("sold_out_since"),
  /** When it last went from sold out to open (null while sold out, or open since before watching). */
  reopenedAt: text("reopened_at"),
  /**
   * Set when a reopening stays open a while still almost sold out: a seat AMC counts but won't sell
   * (e.g. one wheelchair seat). Reopenings are then silent until it stays sold out long enough.
   */
  mutedAt: text("muted_at"),
  checkedAt: text("checked_at"),
  /** Added by the afternoon/evening rule rather than by hand. */
  auto: integer("auto", { mode: "boolean" }).notNull().default(false),
  /** Unstarred: kept (not deleted) so the rule doesn't add it straight back. Not checked. */
  stopped: integer("stopped", { mode: "boolean" }).notNull().default(false),
  createdAt: createdAt(),
});

export type DeadlineStatus = "pending" | "met" | "missed";

export const deadlines = sqliteTable("deadlines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  movieId: integer("movie_id")
    .notNull()
    .references(() => movies.id, { onDelete: "cascade" }),
  /** Null means "any favorite theatre". */
  theatreId: integer("theatre_id").references(() => theatres.id, { onDelete: "cascade" }),
  deadlineDate: text("deadline_date").notNull(), // YYYY-MM-DD
  status: text("status").$type<DeadlineStatus>().notNull().default("pending"),
  resolvedAt: text("resolved_at"),
  createdAt: createdAt(),
});

export type AlertKind =
  | "new_showtimes"
  | "new_70mm_dates"
  | "almost_sold_out_cleared"
  | "sold_out_reopened"
  | "tickets_on_sale"
  | "deadline_met"
  | "deadline_missed"
  | "test";

export interface AlertPayload {
  title: string;
  lines: string[];
  url?: string;
  movieId?: number;
  theatreId?: number;
  /** almost_sold_out_cleared: one entry per show, for the "Real seats?" buttons in the feed. */
  seatChecks?: { changeId: number; label: string; url: string | null }[];
}

export const alerts = sqliteTable("alerts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").$type<AlertKind>().notNull(),
  payload: text("payload", { mode: "json" }).$type<AlertPayload>().notNull(),
  createdAt: createdAt(),
  deliveredAt: text("delivered_at"),
  deliveryError: text("delivery_error"),
});

export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(), // always 1
  webhookUrl: text("webhook_url"),
  pollIntervalMinutes: integer("poll_interval_minutes").notNull().default(30),
  daysAhead: integer("days_ahead").notNull().default(14),
  mockStep: integer("mock_step").notNull().default(0),
  lastPollAt: text("last_poll_at"),
  lastPollError: text("last_poll_error"),
  lastPollSummary: text("last_poll_summary"),
  last70mmCheckAt: text("last_70mm_check_at"),
  last70mmError: text("last_70mm_error"),
});

export type Settings = typeof settings.$inferSelect;
