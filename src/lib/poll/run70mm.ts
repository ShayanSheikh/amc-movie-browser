import { and, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "../../db";
import { getSettings } from "../../db";
import {
  alerts,
  movies,
  seventyMmCoverage,
  seventyMmDates,
  seventyMmTheatres,
  settings,
  theatres,
  watchlist,
  type AlertPayload,
} from "../../db/schema";
import type { AmcClient } from "../amc/client";
import { AmcHttpError } from "../amc/httpClient";
import { is70mm, matchesFormat, type Showtime } from "../amc/types";
import { addDays, formatDay, formatTime, toLocalDate } from "../dates";
import { sendWebhook } from "../notify/webhook";
import { deliverPending, type SendFn } from "./deliver";
import { serialized } from "./exclusive";

/**
 * New 70mm dates alert.
 *
 * 70mm runs are posted further ahead than the regular poll looks (`daysAhead`), and the first
 * people in get the centre seats. AMC adds days to the end of a theatre's schedule, so each run
 * fetches the day or two past the furthest date the theatre has *any* showtimes for. (Per movie
 * wouldn't work: a 70mm run can pause while another movie has the auditorium, as The Odyssey did
 * for Dune at Lincoln Square in Dec 2026.) Once an hour, and whenever a movie or theatre is newly
 * added, it sweeps every posted date instead, which catches 70mm shows added to dates already
 * posted. A pair's first sweep records its dates silently.
 */

export interface SeventyMmDeps {
  db: Db;
  client: AmcClient;
  now?: Date;
  send?: SendFn;
}

export interface SeventyMmSummary {
  theatres: number;
  movies: number;
  requests: number;
  newDates: number;
  alertsCreated: number;
  alertsDelivered: number;
  /** AMC kept answering 429 (after the client's own retries): the scheduler backs off. */
  rateLimited: boolean;
  errors: string[];
}

const SWEEP_EVERY_MS = 60 * 60_000;
/** Empty dates in a row past the last posted date before giving up. Theatres are open every day. */
const LOOKAHEAD = 2;
const MAX_DAYS_AHEAD = 120;
const MAX_DATE_LINES = 14;

export async function run70mm({ db, client, now = new Date(), send = sendWebhook }: SeventyMmDeps): Promise<SeventyMmSummary> {
  const today = toLocalDate(now);
  const stamp = now.toISOString();
  const summary: SeventyMmSummary = {
    theatres: 0,
    movies: 0,
    requests: 0,
    newDates: 0,
    alertsCreated: 0,
    alertsDelivered: 0,
    rateLimited: false,
    errors: [],
  };

  const targets = db
    .select({ movie: movies, formatFilter: watchlist.formatFilter })
    .from(watchlist)
    .innerJoin(movies, eq(movies.id, watchlist.movieId))
    .where(eq(watchlist.alert70mm, true))
    .all()
    .map((r) => ({ ...r.movie, formatFilter: r.formatFilter }));
  const favorites = targets.length ? db.select().from(theatres).where(eq(theatres.isFavorite, true)).all() : [];
  summary.movies = targets.length;
  summary.theatres = favorites.length;
  const targetIds = new Set(targets.map((m) => m.id));
  const newAlerts: AlertPayload[] = [];

  for (const t of favorites) {
    const state = db.select().from(seventyMmTheatres).where(eq(seventyMmTheatres.theatreId, t.id)).get();
    const seeded = new Set(
      db
        .select({ movieId: seventyMmCoverage.movieId })
        .from(seventyMmCoverage)
        .where(and(eq(seventyMmCoverage.theatreId, t.id), inArray(seventyMmCoverage.movieId, [...targetIds])))
        .all()
        .map((r) => r.movieId),
    );
    const lastPosted = state?.lastPostedDate && state.lastPostedDate >= today ? state.lastPostedDate : null;
    const sweep =
      !lastPosted ||
      seeded.size < targetIds.size ||
      !state?.lastSweepAt ||
      now.getTime() - new Date(state.lastSweepAt).getTime() >= SWEEP_EVERY_MS;

    // Every posted date on a sweep, else only past the last posted one; then on until LOOKAHEAD empty dates in a row.
    let date = sweep ? today : addDays(lastPosted!, 1);
    let furthest = sweep ? null : lastPosted;
    let empties = 0;
    let failed = false;
    const found = new Map<number, Map<string, Showtime[]>>(); // movie -> date -> 70mm shows
    while (date <= addDays(today, MAX_DAYS_AHEAD)) {
      if (empties >= LOOKAHEAD && !(lastPosted && date <= lastPosted)) break;
      summary.requests++;
      let shows: Showtime[];
      try {
        shows = await client.getShowtimes(t.id, date);
      } catch (err) {
        failed = true;
        if (err instanceof AmcHttpError && err.status === 429) summary.rateLimited = true;
        summary.errors.push(`theatre ${t.id} ${date}: ${(err as Error).message}`);
        break;
      }
      if (shows.length) {
        furthest = date;
        empties = 0;
      } else empties++;
      for (const s of shows) {
        if (!targetIds.has(s.movieId) || !is70mm(s.format)) continue;
        if (!matchesFormat(s.format, targets.find((m) => m.id === s.movieId)!.formatFilter)) continue;
        const byDate = found.get(s.movieId) ?? new Map<string, Showtime[]>();
        byDate.set(date, [...(byDate.get(date) ?? []), s]);
        found.set(s.movieId, byDate);
      }
      date = addDays(date, 1);
    }

    db.transaction((tx) => {
      for (const [movieId, byDate] of found) {
        const fresh: [string, Showtime[]][] = [];
        for (const [d, shows] of byDate) {
          const { changes } = tx
            .insert(seventyMmDates)
            .values({ movieId, theatreId: t.id, date: d, firstSeenAt: stamp })
            .onConflictDoNothing()
            .run();
          if (changes && seeded.has(movieId)) fresh.push([d, shows]);
        }
        if (!fresh.length) continue;
        summary.newDates += fresh.length;
        newAlerts.push(datesAlert(targets.find((m) => m.id === movieId)!, t, fresh));
      }
      // A failed run leaves the state alone; the next one fetches the same dates and skips the rows already stored.
      if (failed) return;
      const next = { lastPostedDate: furthest, lastSweepAt: sweep ? stamp : (state?.lastSweepAt ?? null) };
      tx.insert(seventyMmTheatres)
        .values({ theatreId: t.id, ...next })
        .onConflictDoUpdate({ target: seventyMmTheatres.theatreId, set: next })
        .run();
      if (sweep) {
        for (const id of targetIds) {
          tx.insert(seventyMmCoverage).values({ movieId: id, theatreId: t.id, seededAt: stamp }).onConflictDoNothing().run();
        }
      }
    });
    if (summary.rateLimited) break;
  }

  for (const payload of newAlerts) db.insert(alerts).values({ kind: "new_70mm_dates", payload, createdAt: stamp }).run();
  summary.alertsCreated = newAlerts.length;

  const cfg = getSettings(db);
  const delivery = await deliverPending(db, cfg.webhookUrl, now, send);
  summary.alertsDelivered = delivery.delivered;
  summary.errors.push(...delivery.errors);

  db.delete(seventyMmDates).where(lt(seventyMmDates.date, today)).run();
  db.update(settings)
    .set({ last70mmCheckAt: stamp, last70mmError: summary.errors.length ? summary.errors.slice(0, 5).join("\n") : null })
    .where(eq(settings.id, 1))
    .run();
  return summary;
}

function datesAlert(
  movie: { id: number; name: string; slug: string | null },
  theatre: { id: number; name: string },
  fresh: [string, Showtime[]][],
): AlertPayload {
  fresh.sort(([a], [b]) => a.localeCompare(b));
  const first = fresh[0][0];
  const last = fresh[fresh.length - 1][0];
  const all = fresh.flatMap(([, shows]) => shows);
  const extra = fresh.length - MAX_DATE_LINES;
  return {
    title: `New 70mm dates: ${movie.name}, ${formatDay(first)}${last !== first ? ` – ${formatDay(last)}` : ""}`,
    lines: [
      `At ${theatre.name}:`,
      ...fresh.slice(0, MAX_DATE_LINES).map(
        ([d, shows]) =>
          `**${formatDay(d)}**: ${[...shows]
            .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
            .map((s) => `${formatTime(s.startsAt)} (${s.format})`)
            .join(", ")}`,
      ),
      ...(extra > 0 ? [`…and ${extra} more day${extra === 1 ? "" : "s"}`] : []),
    ],
    url: all.find((s) => s.purchaseUrl)?.purchaseUrl ?? (movie.slug ? `https://www.amctheatres.com/movies/${movie.slug}` : undefined),
    movieId: movie.id,
    theatreId: theatre.id,
  };
}

let inFlight: Promise<SeventyMmSummary> | null = null;
export function run70mmExclusive(deps: SeventyMmDeps): Promise<SeventyMmSummary> {
  if (!inFlight) inFlight = serialized(() => run70mm(deps)).finally(() => (inFlight = null));
  return inFlight;
}
