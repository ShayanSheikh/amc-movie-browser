import { and, eq, gte, like, lt } from "drizzle-orm";
import type { Db } from "../../db";
import { getSettings } from "../../db";
import { alerts, movies, showtimesSeen, showWatches, theatres, watchlist, type AlertPayload } from "../../db/schema";
import type { AmcClient } from "../amc/client";
import { AmcHttpError } from "../amc/httpClient";
import { matchesFormat } from "../amc/types";
import { formatShowtime, toLocalIso } from "../dates";
import { sendWebhook } from "../notify/webhook";
import { deliverPending, type SendFn } from "./deliver";
import { serialized } from "./exclusive";

/**
 * Watched shows: sold-out shows you want a seat for. Seats that come back (returns, released
 * holds) go again within minutes, so these are checked every couple of minutes, one request per
 * theatre and date, and every sold out -> not sold out change sends an alert right away.
 *
 * Besides shows starred by hand, every 70mm show on the board (70mm alerts on, favorite theatre)
 * starting in the afternoon or evening is watched automatically. Overnight and morning shows aren't.
 */

/** Start times (local HH:MM, inclusive) watched automatically. 11pm and later counts as overnight. */
export const AUTO_WATCH_FROM = "12:00";
export const AUTO_WATCH_UNTIL = "22:00";

/**
 * Leftover-seat mute. Real returned seats are bought within minutes; a reopening still open this
 * long, still almost sold out, is a seat AMC counts but won't sell (a wheelchair seat, say), and it
 * tends to bounce in and out of carts. So the show goes quiet until it has stayed sold out for
 * UNMUTE_AFTER_SOLD_OUT_MS (that seat is gone for good). A reopening that also clears almost sold
 * out is several seats: it always alerts and lifts the mute.
 */
export const MUTE_AFTER_OPEN_MS = 20 * 60_000;
export const UNMUTE_AFTER_SOLD_OUT_MS = 2 * 60 * 60_000;

export interface ShowWatchDeps {
  db: Db;
  client: AmcClient;
  now?: Date;
  send?: SendFn;
}

export interface ShowWatchSummary {
  watched: number;
  requests: number;
  alertsCreated: number;
  alertsDelivered: number;
  rateLimited: boolean;
  errors: string[];
}

export async function runShowWatch({ db, client, now = new Date(), send = sendWebhook }: ShowWatchDeps): Promise<ShowWatchSummary> {
  const stamp = now.toISOString();
  const summary: ShowWatchSummary = { watched: 0, requests: 0, alertsCreated: 0, alertsDelivered: 0, rateLimited: false, errors: [] };

  // Shows that have started are done with.
  db.delete(showWatches).where(lt(showWatches.startsAt, toLocalIso(now))).run();
  addAutoWatches(db, now);
  const watches = db.select().from(showWatches).where(eq(showWatches.stopped, false)).all();
  summary.watched = watches.length;
  if (!watches.length) return summary;

  const groups = new Map<string, typeof watches>();
  for (const w of watches) {
    const key = `${w.theatreId}|${w.startsAt.slice(0, 10)}`;
    groups.set(key, [...(groups.get(key) ?? []), w]);
  }

  for (const [key, group] of groups) {
    const [theatreId, date] = key.split("|");
    summary.requests++;
    let shows;
    try {
      shows = await client.getShowtimes(Number(theatreId), date);
    } catch (err) {
      if (err instanceof AmcHttpError && err.status === 429) summary.rateLimited = true;
      summary.errors.push(`theatre ${theatreId} ${date}: ${(err as Error).message}`);
      if (summary.rateLimited) break;
      continue;
    }
    const byId = new Map(shows.map((s) => [s.id, s]));
    for (const w of group) {
      const s = byId.get(w.showtimeId);
      if (!s) continue; // not listed (cancelled or a hiccup): keep the last state
      const reopened = w.isSoldOut === true && !s.isSoldOut;
      const soldOutSince = s.isSoldOut ? (w.isSoldOut ? w.soldOutSince : stamp) : null;
      const reopenedAt = s.isSoldOut ? null : reopened ? stamp : w.reopenedAt;
      const since = (iso: string | null) => (iso ? now.getTime() - new Date(iso).getTime() : 0);
      let mutedAt = w.mutedAt;
      if (reopened && !s.isAlmostSoldOut) mutedAt = null; // several seats: always worth a look
      else if (s.isSoldOut && mutedAt && since(soldOutSince) >= UNMUTE_AFTER_SOLD_OUT_MS) mutedAt = null;
      else if (!s.isSoldOut && s.isAlmostSoldOut && !mutedAt && since(reopenedAt) >= MUTE_AFTER_OPEN_MS) mutedAt = stamp;
      db.update(showWatches)
        .set({
          isSoldOut: s.isSoldOut,
          isAlmostSoldOut: s.isAlmostSoldOut,
          soldOutSince,
          reopenedAt,
          mutedAt,
          checkedAt: stamp,
          purchaseUrl: s.purchaseUrl ?? w.purchaseUrl,
        })
        .where(eq(showWatches.showtimeId, w.showtimeId))
        .run();
      if (!reopened || mutedAt) continue;
      const movie = db.select({ name: movies.name }).from(movies).where(eq(movies.id, w.movieId)).get();
      const theatre = db.select({ name: theatres.name }).from(theatres).where(eq(theatres.id, w.theatreId)).get();
      const payload = reopenedAlert(
        movie?.name ?? `Movie ${w.movieId}`,
        theatre?.name ?? `Theatre ${w.theatreId}`,
        { ...w, purchaseUrl: s.purchaseUrl ?? w.purchaseUrl },
        s.isAlmostSoldOut,
        w.soldOutSince,
        now,
      );
      db.insert(alerts).values({ kind: "sold_out_reopened", payload, createdAt: stamp }).run();
      summary.alertsCreated++;
    }
  }

  if (summary.alertsCreated) {
    const delivery = await deliverPending(db, getSettings(db).webhookUrl, now, send);
    summary.alertsDelivered = delivery.delivered;
    summary.errors.push(...delivery.errors);
  }
  return summary;
}

/** Watches the board's afternoon and evening 70mm shows, starting from the regular poll's view of them. */
function addAutoWatches(db: Db, now: Date) {
  const rows = db
    .select({ show: showtimesSeen, formatFilter: watchlist.formatFilter })
    .from(showtimesSeen)
    .innerJoin(watchlist, and(eq(watchlist.movieId, showtimesSeen.movieId), eq(watchlist.alert70mm, true)))
    .innerJoin(theatres, and(eq(theatres.id, showtimesSeen.theatreId), eq(theatres.isFavorite, true)))
    .where(and(like(showtimesSeen.format, "%70MM%"), gte(showtimesSeen.startsAt, toLocalIso(now))))
    .all();
  for (const { show: s, formatFilter } of rows) {
    const time = s.startsAt.slice(11, 16);
    if (time < AUTO_WATCH_FROM || time > AUTO_WATCH_UNTIL || !matchesFormat(s.format, formatFilter)) continue;
    db.insert(showWatches)
      .values({
        showtimeId: s.id,
        movieId: s.movieId,
        theatreId: s.theatreId,
        startsAt: s.startsAt,
        format: s.format,
        purchaseUrl: s.purchaseUrl,
        isSoldOut: s.isSoldOut,
        isAlmostSoldOut: s.isAlmostSoldOut,
        auto: true,
      })
      .onConflictDoNothing()
      .run();
  }
}

export function runShowWatchExclusive(deps: ShowWatchDeps): Promise<ShowWatchSummary> {
  return serialized(() => runShowWatch(deps));
}

function reopenedAlert(
  movie: string,
  theatre: string,
  w: { movieId: number; theatreId: number; startsAt: string; format: string | null; purchaseUrl: string | null },
  almost: boolean,
  soldOutSince: string | null,
  now: Date,
): AlertPayload {
  const label = `${formatShowtime(w.startsAt)}${w.format ? ` (${w.format})` : ""}`;
  const mins = soldOutSince ? Math.round((now.getTime() - new Date(soldOutSince).getTime()) / 60_000) : null;
  return {
    title: `Not sold out anymore: ${movie}, ${label} @ ${theatre}`,
    lines: [
      w.purchaseUrl ? `[Open the seat map](${w.purchaseUrl})` : "Open AMC to check the seat map.",
      `${almost ? "Still marked almost sold out" : "Not even marked almost sold out"}${mins !== null ? `; it was sold out for ${mins < 60 ? `${mins} min` : `${Math.round(mins / 6) / 10} h`}` : ""}. Seats like these tend to go again within minutes.`,
      ...(almost
        ? [
            `AMC's app can lag a few minutes behind. If this stays open ${MUTE_AFTER_OPEN_MS / 60_000} min it's probably a seat they won't sell (like a wheelchair seat), and this show goes quiet until it's been sold out ${UNMUTE_AFTER_SOLD_OUT_MS / 3_600_000} h.`,
          ]
        : []),
    ],
    url: w.purchaseUrl ?? undefined,
    movieId: w.movieId,
    theatreId: w.theatreId,
  };
}
