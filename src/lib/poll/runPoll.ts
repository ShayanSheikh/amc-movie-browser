import { and, eq, gte, inArray, isNull, like, lt, ne, sql } from "drizzle-orm";
import type { Db } from "../../db";
import { getSettings } from "../../db";
import {
  alerts,
  deadlines,
  movies,
  pollCoverage,
  settings,
  showtimeStatusChanges,
  showtimesSeen,
  theatres,
  watchlist,
  type AlertKind,
  type AlertPayload,
} from "../../db/schema";
import type { AmcClient } from "../amc/client";
import { is70mm, matchesFormat, type Showtime } from "../amc/types";
import { dateRange, formatDay, formatInstant, formatShowtime, formatTime, toLocalDate, toLocalIso } from "../dates";
import { sendWebhook } from "../notify/webhook";
import { deliverPending, type SendFn } from "./deliver";
import { serialized } from "./exclusive";

export interface PollDeps {
  db: Db;
  client: AmcClient;
  now?: Date;
  send?: SendFn;
}

export interface PollSummary {
  theatres: number;
  movies: number;
  requests: number;
  newShowtimes: number;
  alertsCreated: number;
  alertsDelivered: number;
  errors: string[];
}

const MAX_LINES = 15;
/** Days after a show its seat-flag changes are kept. */
const STATUS_LOG_DAYS = 60;
/** An on-sale time older than this when first noticed (app was off, or watched long ago) is skipped silently. */
const ON_SALE_ALERT_WINDOW_MS = 48 * 60 * 60_000;

/**
 * A-List eligibility, the on-sale date and the release date can change after a movie is added,
 * so refresh watched movies from the movie lists (cached by the live client). A failure here is
 * only logged: it must not count as a poll error, which would hold back "missed" deadlines.
 */
async function refreshMovieDetails(db: Db, client: AmcClient, ids: number[]) {
  const want = new Set(ids);
  for (const list of ["now-playing", "coming-soon"] as const) {
    try {
      for (const m of await client.listMovies(list)) {
        if (!want.has(m.id)) continue;
        const { id, ...details } = m;
        db.update(movies).set(details).where(eq(movies.id, id)).run();
      }
    } catch (err) {
      console.warn(`[poll] could not refresh ${list} movie details: ${(err as Error).message}`);
    }
  }
}

export async function runPoll({ db, client, now = new Date(), send = sendWebhook }: PollDeps): Promise<PollSummary> {
  const today = toLocalDate(now);
  const nowLocal = toLocalIso(now);
  const stamp = now.toISOString();
  const cfg = getSettings(db);
  const summary: PollSummary = {
    theatres: 0,
    movies: 0,
    requests: 0,
    newShowtimes: 0,
    alertsCreated: 0,
    alertsDelivered: 0,
    errors: [],
  };

  // 1. What to poll: watched movies plus pending deadlines, at favorite theatres plus deadline theatres.
  const pending = db.select().from(deadlines).where(eq(deadlines.status, "pending")).all();
  const favoriteIds = db
    .select({ id: theatres.id })
    .from(theatres)
    .where(eq(theatres.isFavorite, true))
    .all()
    .map((t) => t.id);
  const theatreIds = unique([...favoriteIds, ...pending.flatMap((d) => (d.theatreId ? [d.theatreId] : []))]);
  const movieIds = unique([
    ...db.select({ id: watchlist.movieId }).from(watchlist).all().map((w) => w.id),
    ...pending.map((d) => d.movieId),
  ]);
  summary.theatres = theatreIds.length;
  summary.movies = movieIds.length;
  if (movieIds.length) await refreshMovieDetails(db, client, movieIds);

  const movieById = new Map(
    (movieIds.length ? db.select().from(movies).where(inArray(movies.id, movieIds)).all() : []).map((m) => [m.id, m]),
  );
  const theatreById = new Map(
    (theatreIds.length ? db.select().from(theatres).where(inArray(theatres.id, theatreIds)).all() : []).map((t) => [t.id, t]),
  );

  // 2. Fetch, one request per theatre per date.
  const dates = dateRange(today, cfg.daysAhead);
  const fetched = new Map<number, { okDates: string[]; shows: Showtime[]; complete: boolean }>();
  if (movieIds.length) {
    // Movies without a watchlist row (deadline only) have no filter.
    const filterOf = new Map(db.select().from(watchlist).all().map((w) => [w.movieId, w.formatFilter]));
    const watched = new Set(movieIds);
    for (const theatreId of theatreIds) {
      const entry = { okDates: [] as string[], shows: [] as Showtime[], complete: true };
      for (const date of dates) {
        summary.requests++;
        try {
          const shows = await client.getShowtimes(theatreId, date);
          entry.shows.push(...shows.filter((s) => watched.has(s.movieId) && matchesFormat(s.format, filterOf.get(s.movieId))));
          entry.okDates.push(date);
        } catch (err) {
          entry.complete = false;
          summary.errors.push(`theatre ${theatreId} ${date}: ${(err as Error).message}`);
        }
      }
      fetched.set(theatreId, entry);
    }
  }

  // 3. Diff against the snapshot and write new showtimes.
  const newAlerts: { kind: AlertKind; payload: AlertPayload; changeIds?: number[] }[] = [];
  const seatAlertMovies = new Set(
    db.select({ id: watchlist.movieId }).from(watchlist).where(eq(watchlist.alert70mm, true)).all().map((w) => w.id),
  );
  db.transaction((tx) => {
    for (const [theatreId, { okDates, shows, complete }] of fetched) {
      const ok = new Set(okDates);
      for (const movieId of movieIds) {
        const pairShows = shows.filter((s) => s.movieId === movieId);
        const covered = tx
          .select()
          .from(pollCoverage)
          .where(and(eq(pollCoverage.movieId, movieId), eq(pollCoverage.theatreId, theatreId)))
          .get();
        const existing = new Map(
          (pairShows.length
            ? tx
                .select({ id: showtimesSeen.id, isSoldOut: showtimesSeen.isSoldOut, isAlmostSoldOut: showtimesSeen.isAlmostSoldOut })
                .from(showtimesSeen)
                .where(inArray(showtimesSeen.id, pairShows.map((s) => s.id)))
                .all()
            : []
          ).map((r) => [r.id, r]),
        );
        const priorCount = covered
          ? tx
              .select({ n: sql<number>`count(*)` })
              .from(showtimesSeen)
              .where(and(eq(showtimesSeen.movieId, movieId), eq(showtimesSeen.theatreId, theatreId)))
              .get()!.n
          : 0;

        // Dates past the last one fetched just slid into view: their shows were posted earlier, not just now.
        // (No coveredThrough yet means the pair predates this column: treat the whole window as covered.)
        const prevThrough = covered ? (covered.coveredThrough ?? dates[dates.length - 1]) : null;
        let through = prevThrough;
        for (const d of dates) {
          if (through && d <= through) continue;
          if (!ok.has(d)) break; // keep a failed date "unseen" so it's recorded silently once it loads
          through = d;
        }
        const unseen = pairShows.filter((s) => !existing.has(s.id));
        const inView = (s: Showtime) => !!prevThrough && s.startsAt.slice(0, 10) <= prevThrough;
        // Exception: a movie's first shows here still raise "Tickets are up", but only the ones with seats left.
        const fresh = unseen.filter((s) => inView(s) || (priorCount === 0 && !s.isSoldOut && !s.isAlmostSoldOut));
        const cleared: { show: Showtime; changeId: number }[] = [];
        for (const s of pairShows) {
          // 70mm availability board: log each flip of the seat flags (not the first sighting).
          const prev = existing.get(s.id);
          if (prev && is70mm(s.format)) {
            const flips: ["sold_out" | "almost_sold_out", boolean | null, boolean][] = [
              ["sold_out", prev.isSoldOut, s.isSoldOut],
              ["almost_sold_out", prev.isAlmostSoldOut, s.isAlmostSoldOut],
            ];
            for (const [field, oldValue, newValue] of flips) {
              if (oldValue === null || oldValue === newValue) continue;
              const { id: changeId } = tx
                .insert(showtimeStatusChanges)
                .values({ showtimeId: s.id, movieId, theatreId, startsAt: s.startsAt, field, oldValue, newValue, seenAt: stamp })
                .returning({ id: showtimeStatusChanges.id })
                .get();
              // "Seats opened": almost sold out cleared, not because it sold out, on a show still to come.
              // The next alert for this show needs it to be seen almost sold out again first.
              if (field === "almost_sold_out" && !newValue && !s.isSoldOut && s.startsAt > nowLocal && seatAlertMovies.has(movieId)) {
                cleared.push({ show: s, changeId });
              }
            }
          }
          tx.insert(showtimesSeen)
            .values({
              id: s.id,
              movieId: s.movieId,
              theatreId: s.theatreId,
              startsAt: s.startsAt,
              format: s.format,
              isSoldOut: s.isSoldOut,
              isAlmostSoldOut: s.isAlmostSoldOut,
              purchaseUrl: s.purchaseUrl,
              firstSeenAt: stamp,
              lastSeenAt: stamp,
            })
            .onConflictDoUpdate({
              target: showtimesSeen.id,
              set: {
                lastSeenAt: stamp,
                isSoldOut: s.isSoldOut,
                isAlmostSoldOut: s.isAlmostSoldOut,
                startsAt: s.startsAt,
                format: s.format,
                purchaseUrl: s.purchaseUrl,
              },
            })
            .run();
        }

        if (cleared.length) {
          newAlerts.push({
            kind: "almost_sold_out_cleared",
            payload: seatsOpenedAlert(
              movieById.get(movieId)?.name ?? `Movie ${movieId}`,
              theatreById.get(theatreId)?.name ?? `Theatre ${theatreId}`,
              cleared,
              movieId,
              theatreId,
            ),
            changeIds: cleared.map((c) => c.changeId),
          });
        }

        if (covered && through !== covered.coveredThrough) {
          tx.update(pollCoverage)
            .set({ coveredThrough: through })
            .where(and(eq(pollCoverage.movieId, movieId), eq(pollCoverage.theatreId, theatreId)))
            .run();
        }
        if (covered && fresh.length) {
          summary.newShowtimes += fresh.length;
          newAlerts.push({
            kind: "new_showtimes",
            payload: showtimeAlert(
              movieById.get(movieId)?.name ?? `Movie ${movieId}`,
              theatreById.get(theatreId)?.name ?? `Theatre ${theatreId}`,
              fresh,
              priorCount === 0,
              movieById.get(movieId)?.slug ?? null,
              movieId,
              theatreId,
            ),
          });
        } else if (!covered && complete) {
          // First full poll of this pair: seed it silently.
          tx.insert(pollCoverage).values({ movieId, theatreId, firstPolledAt: stamp, coveredThrough: through }).onConflictDoNothing().run();
        }
      }

      // Drop future showtimes that no longer appear on dates we fetched successfully (cancelled or moved).
      for (const date of okDates) {
        tx.delete(showtimesSeen)
          .where(
            and(
              eq(showtimesSeen.theatreId, theatreId),
              like(showtimesSeen.startsAt, `${date}%`),
              gte(showtimesSeen.startsAt, nowLocal),
              ne(showtimesSeen.lastSeenAt, stamp),
              movieIds.length ? inArray(showtimesSeen.movieId, movieIds) : sql`1`,
            ),
          )
          .run();
      }
    }

    // 4. Deadlines. Skip "missed" checks if anything failed, so an API outage doesn't cause false alarms.
    for (const d of pending) {
      const scope = d.theatreId ? [d.theatreId] : favoriteIds;
      const movieName = movieById.get(d.movieId)?.name ?? `Movie ${d.movieId}`;
      const where = scope.length
        ? and(eq(showtimesSeen.movieId, d.movieId), inArray(showtimesSeen.theatreId, scope))
        : sql`0`;
      const found = tx.select().from(showtimesSeen).where(where).orderBy(showtimesSeen.startsAt).all();
      const scopeLabel = d.theatreId ? (theatreById.get(d.theatreId)?.name ?? `theatre ${d.theatreId}`) : "your favorite theatres";

      if (found.length) {
        const at = unique(found.map((f) => theatreById.get(f.theatreId)?.name ?? `Theatre ${f.theatreId}`));
        tx.update(deadlines).set({ status: "met", resolvedAt: stamp }).where(eq(deadlines.id, d.id)).run();
        newAlerts.push({
          kind: "deadline_met",
          payload: {
            title: `${movieName} is programmed at ${scopeLabel}`,
            lines: [
              `Showtimes found before your ${formatDay(d.deadlineDate)} deadline.`,
              `Playing at: ${at.join(", ")}`,
              `Earliest: ${formatDay(found[0].startsAt.slice(0, 10))} ${formatTime(found[0].startsAt)}`,
            ],
            movieId: d.movieId,
            theatreId: d.theatreId ?? undefined,
          },
        });
      } else if (today > d.deadlineDate && summary.errors.length === 0 && scope.length) {
        tx.update(deadlines).set({ status: "missed", resolvedAt: stamp }).where(eq(deadlines.id, d.id)).run();
        newAlerts.push({
          kind: "deadline_missed",
          payload: {
            title: `${movieName}: still no showtimes at ${scopeLabel}`,
            lines: [
              `Your deadline of ${formatDay(d.deadlineDate)} has passed and no showtimes have appeared.`,
              `It's likely not being programmed there. Consider another theatre.`,
            ],
            movieId: d.movieId,
            theatreId: d.theatreId ?? undefined,
          },
        });
      }
    }

    // Tickets on sale: once per watched movie, when its on-sale time passes.
    for (const w of tx.select().from(watchlist).where(isNull(watchlist.onSaleSeenAt)).all()) {
      const m = movieById.get(w.movieId);
      const onSale = m?.ticketsOnSaleAt ? new Date(m.ticketsOnSaleAt).getTime() : NaN;
      if (!m || !(onSale <= now.getTime())) continue;
      tx.update(watchlist).set({ onSaleSeenAt: stamp }).where(eq(watchlist.movieId, w.movieId)).run();
      if (now.getTime() - onSale > ON_SALE_ALERT_WINDOW_MS) continue;
      newAlerts.push({
        kind: "tickets_on_sale",
        payload: {
          title: `Tickets on sale: ${m.name}`,
          lines: [
            `Online ticket sales opened ${formatInstant(m.ticketsOnSaleAt!)}.`,
            ...(m.releaseDate ? [`Opens ${formatDay(m.releaseDate)}.`] : []),
          ],
          movieId: m.id,
        },
      });
    }

    for (const a of newAlerts) {
      const { id } = tx.insert(alerts).values({ kind: a.kind, payload: a.payload, createdAt: stamp }).returning({ id: alerts.id }).get();
      if (a.changeIds) tx.update(showtimeStatusChanges).set({ alertId: id }).where(inArray(showtimeStatusChanges.id, a.changeIds)).run();
    }
    summary.alertsCreated = newAlerts.length;
  });

  // 5. Delivery. Includes earlier undelivered alerts still inside the retry window.
  const delivery = await deliverPending(db, cfg.webhookUrl, now, send);
  summary.alertsDelivered = delivery.delivered;
  summary.errors.push(...delivery.errors);

  // Housekeeping: forget showtimes more than a day in the past.
  const yesterday = toLocalIso(new Date(now.getTime() - 86_400_000));
  db.delete(showtimesSeen).where(lt(showtimesSeen.startsAt, yesterday)).run();
  // The board's change log is kept a while longer, to look back at when seats were released.
  const logCutoff = toLocalIso(new Date(now.getTime() - STATUS_LOG_DAYS * 86_400_000));
  db.delete(showtimeStatusChanges).where(lt(showtimeStatusChanges.startsAt, logCutoff)).run();

  db.update(settings)
    .set({
      lastPollAt: stamp,
      lastPollError: summary.errors.length ? summary.errors.slice(0, 5).join("\n") : null,
      lastPollSummary: JSON.stringify(summary),
    })
    .where(eq(settings.id, 1))
    .run();

  return summary;
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

function showtimeAlert(
  movie: string,
  theatre: string,
  shows: Showtime[],
  firstEver: boolean,
  slug: string | null,
  movieId: number,
  theatreId: number,
): AlertPayload {
  const byDate = new Map<string, Showtime[]>();
  for (const s of [...shows].sort((a, b) => a.startsAt.localeCompare(b.startsAt))) {
    const d = s.startsAt.slice(0, 10);
    byDate.set(d, [...(byDate.get(d) ?? []), s]);
  }
  const lines = [...byDate].map(
    ([d, list]) =>
      `**${formatDay(d)}**: ${list.map((s) => formatTime(s.startsAt) + (s.format ? ` (${s.format})` : "")).join(", ")}`,
  );
  const extra = lines.length - MAX_LINES;
  return {
    title: firstEver ? `Tickets are up: ${movie} @ ${theatre}` : `${shows.length} new showtime${shows.length === 1 ? "" : "s"}: ${movie} @ ${theatre}`,
    lines: extra > 0 ? [...lines.slice(0, MAX_LINES), `…and ${extra} more day${extra === 1 ? "" : "s"}`] : lines,
    url: shows.find((s) => s.purchaseUrl)?.purchaseUrl ?? (slug ? `https://www.amctheatres.com/movies/${slug}` : undefined),
    movieId,
    theatreId,
  };
}

function seatsOpenedAlert(
  movie: string,
  theatre: string,
  cleared: { show: Showtime; changeId: number }[],
  movieId: number,
  theatreId: number,
): AlertPayload {
  const sorted = [...cleared].sort((a, b) => a.show.startsAt.localeCompare(b.show.startsAt));
  const label = (s: Showtime) => `${formatShowtime(s.startsAt)}${s.format ? ` (${s.format})` : ""}`;
  const shows = sorted.slice(0, MAX_LINES);
  const extra = sorted.length - shows.length;
  return {
    title:
      sorted.length === 1
        ? `Seats opened? ${movie}, ${label(sorted[0].show)} @ ${theatre}`
        : `Seats opened? ${movie}: ${sorted.length} 70mm shows @ ${theatre}`,
    lines: [
      ...shows.map(({ show: s }) => (s.purchaseUrl ? `[${label(s)}](${s.purchaseUrl})` : label(s))),
      ...(extra > 0 ? [`…and ${extra} more`] : []),
      "No longer marked almost sold out. Check the seat map: it may be a real block of seats, or just a wheelchair seat.",
    ],
    url: sorted.find((c) => c.show.purchaseUrl)?.show.purchaseUrl ?? undefined,
    movieId,
    theatreId,
    seatChecks: sorted.map(({ show: s, changeId }) => ({ changeId, label: label(s), url: s.purchaseUrl })),
  };
}

// Shared by the scheduler and the API route so two polls never overlap (nor overlap the 70mm check).
let inFlight: Promise<PollSummary> | null = null;
export function runPollExclusive(deps: PollDeps): Promise<PollSummary> {
  if (!inFlight) inFlight = serialized(() => runPoll(deps)).finally(() => (inFlight = null));
  return inFlight;
}
