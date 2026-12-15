"use server";

import { revalidatePath } from "next/cache";
import { and, eq } from "drizzle-orm";
import { getDb, getSettings, schema } from "@/db";
import type { Movie, Theatre } from "@/lib/amc";
import { check70mmNow, pollNow } from "@/lib/poll/service";
import { sendWebhook } from "@/lib/notify/webhook";

const { theatres, movies, watchlist, deadlines, settings, alerts, seventyMmCoverage, pollCoverage, showtimeStatusChanges, showtimesSeen, showWatches } =
  schema;

function refreshAll() {
  revalidatePath("/", "layout");
}

export async function toggleFavorite(formData: FormData) {
  const t = JSON.parse(String(formData.get("theatre"))) as Theatre;
  const db = getDb();
  const existing = db.select().from(theatres).where(eq(theatres.id, t.id)).get();
  const isFavorite = !existing?.isFavorite;
  db.insert(theatres)
    .values({ ...t, isFavorite })
    .onConflictDoUpdate({ target: theatres.id, set: { ...t, isFavorite } })
    .run();
  // Starred again later: record its 70mm dates silently again rather than alert on everything posted meanwhile.
  if (!isFavorite) db.delete(seventyMmCoverage).where(eq(seventyMmCoverage.theatreId, t.id)).run();
  refreshAll();
}

function upsertMovie(m: Movie) {
  getDb().insert(movies).values(m).onConflictDoUpdate({ target: movies.id, set: m }).run();
}

/** Tickets already on sale when a movie is added: nothing to alert about later. */
function onSaleSeenAt(ticketsOnSaleAt: string | null | undefined): string | null {
  return ticketsOnSaleAt && new Date(ticketsOnSaleAt) <= new Date() ? new Date().toISOString() : null;
}

export async function toggleWatch(formData: FormData) {
  const m = JSON.parse(String(formData.get("movie"))) as Movie;
  const db = getDb();
  upsertMovie(m);
  const existing = db.select().from(watchlist).where(eq(watchlist.movieId, m.id)).get();
  if (existing) db.delete(watchlist).where(eq(watchlist.movieId, m.id)).run();
  else db.insert(watchlist).values({ movieId: m.id, onSaleSeenAt: onSaleSeenAt(m.ticketsOnSaleAt) }).run();
  refreshAll();
}

export async function toggle70mmAlerts(formData: FormData) {
  const movieId = Number(formData.get("movieId"));
  const db = getDb();
  const row = db.select().from(watchlist).where(eq(watchlist.movieId, movieId)).get();
  if (!row) return;
  db.update(watchlist).set({ alert70mm: !row.alert70mm }).where(eq(watchlist.movieId, movieId)).run();
  // Turned on (again): the first check records the dates already posted without alerting.
  if (!row.alert70mm) db.delete(seventyMmCoverage).where(eq(seventyMmCoverage.movieId, movieId)).run();
  refreshAll();
}

export async function setFormatFilter(formData: FormData) {
  const movieId = Number(formData.get("movieId"));
  const formatFilter = String(formData.get("formatFilter") ?? "") || null;
  const db = getDb();
  const row = db.select().from(watchlist).where(eq(watchlist.movieId, movieId)).get();
  if (!row || row.formatFilter === formatFilter) return;
  db.update(watchlist).set({ formatFilter }).where(eq(watchlist.movieId, movieId)).run();
  // Re-seed silently, so showtimes that only now pass the filter don't arrive as "new" alerts.
  db.delete(pollCoverage).where(eq(pollCoverage.movieId, movieId)).run();
  db.delete(seventyMmCoverage).where(eq(seventyMmCoverage.movieId, movieId)).run();
  refreshAll();
}

export async function check70mmNowAction() {
  await check70mmNow();
  refreshAll();
}

export async function addDeadline(formData: FormData) {
  const movieId = Number(formData.get("movieId"));
  const theatreRaw = String(formData.get("theatreId") ?? "any");
  const deadlineDate = String(formData.get("deadlineDate") ?? "");
  if (!movieId || !/^\d{4}-\d{2}-\d{2}$/.test(deadlineDate)) return;
  const db = getDb();
  db.insert(deadlines)
    .values({ movieId, theatreId: theatreRaw === "any" ? null : Number(theatreRaw), deadlineDate })
    .run();
  const movie = db.select().from(movies).where(eq(movies.id, movieId)).get();
  db.insert(watchlist).values({ movieId, onSaleSeenAt: onSaleSeenAt(movie?.ticketsOnSaleAt) }).onConflictDoNothing().run();
  refreshAll();
}

export async function deleteDeadline(formData: FormData) {
  getDb().delete(deadlines).where(eq(deadlines.id, Number(formData.get("id")))).run();
  refreshAll();
}

export async function saveSettings(formData: FormData) {
  // The form never shows the saved URL, so empty means "keep it" unless removal is ticked.
  const entered = String(formData.get("webhookUrl") ?? "").trim();
  const webhookUrl = formData.get("removeWebhook") ? null : entered || getSettings(getDb()).webhookUrl;
  const pollIntervalMinutes = clamp(Number(formData.get("pollIntervalMinutes")), 5, 24 * 60, 30);
  const daysAhead = clamp(Number(formData.get("daysAhead")), 1, 60, 14);
  getDb().update(settings).set({ webhookUrl, pollIntervalMinutes, daysAhead }).where(eq(settings.id, 1)).run();
  refreshAll();
}

export async function sendTestWebhook(): Promise<{ ok: boolean; message: string }> {
  const cfg = getSettings(getDb());
  if (!cfg.webhookUrl) return { ok: false, message: "Save a webhook URL first." };
  try {
    await sendWebhook(cfg.webhookUrl, "test", {
      title: "Test alert from AMC Showtimes",
      lines: ["If you can read this, alerts are wired up."],
    });
    return { ok: true, message: "Sent! Check your channel." };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

export async function pollNowAction() {
  await pollNow();
  refreshAll();
}

export async function setMockStep(formData: FormData) {
  const step = Math.max(0, Number(formData.get("step")) || 0);
  getDb().update(settings).set({ mockStep: step }).where(eq(settings.id, 1)).run();
  refreshAll();
}

export async function clearAlerts() {
  getDb().delete(alerts).run();
  refreshAll();
}

/** "Real seats? yes / no" on a seats-opened alert: what the seat map showed for that show. Same answer again clears it. */
export async function setRealSeats(formData: FormData) {
  const changeId = Number(formData.get("changeId"));
  const answer = String(formData.get("realSeats")) === "yes";
  const db = getDb();
  const row = db.select().from(showtimeStatusChanges).where(eq(showtimeStatusChanges.id, changeId)).get();
  if (!row?.alertId) return;
  db.update(showtimeStatusChanges)
    .set({ realSeats: row.realSeats === answer ? null : answer })
    .where(eq(showtimeStatusChanges.id, changeId))
    .run();
  refreshAll();
}

/** Watch / stop watching one show closely (70mm board). Starts from the regular poll's last view of it. */
export async function toggleShowWatch(formData: FormData) {
  const showtimeId = Number(formData.get("showtimeId"));
  const db = getDb();
  const row = db.select().from(showWatches).where(eq(showWatches.showtimeId, showtimeId)).get();
  if (row?.stopped) {
    // Restarted: the old state may be stale, so the next check only re-records it.
    db.update(showWatches).set({ stopped: false, isSoldOut: null, soldOutSince: null }).where(eq(showWatches.showtimeId, showtimeId)).run();
  } else if (row?.auto) {
    db.update(showWatches).set({ stopped: true }).where(eq(showWatches.showtimeId, showtimeId)).run();
  } else if (row) {
    db.delete(showWatches).where(eq(showWatches.showtimeId, showtimeId)).run();
  } else {
    const s = db.select().from(showtimesSeen).where(eq(showtimesSeen.id, showtimeId)).get();
    if (!s) return;
    db.insert(showWatches)
      .values({
        showtimeId,
        movieId: s.movieId,
        theatreId: s.theatreId,
        startsAt: s.startsAt,
        format: s.format,
        purchaseUrl: s.purchaseUrl,
        isSoldOut: s.isSoldOut,
        isAlmostSoldOut: s.isAlmostSoldOut,
      })
      .run();
  }
  refreshAll();
}

export async function updateNotes(formData: FormData) {
  const movieId = Number(formData.get("movieId"));
  const notes = String(formData.get("notes") ?? "").trim() || null;
  getDb().update(watchlist).set({ notes }).where(and(eq(watchlist.movieId, movieId))).run();
  refreshAll();
}

function clamp(n: number, min: number, max: number, fallback: number) {
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}
