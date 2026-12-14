import cron from "node-cron";
import { check70mmIsDue, check70mmNow, checkWatchedShowsNow, pollIsDue, pollNow, watchedShowsAreDue } from "./service";

const g = globalThis as unknown as { __amcScheduler?: boolean };

/**
 * In-process scheduler for local/home-server use. Ticks every minute and polls once the
 * interval set on /settings has passed, so changing the interval needs no restart. The 70mm
 * check runs every 5 minutes, watched shows every 2 (on their own schedule, so a long poll
 * doesn't hold them up beyond the shared request queue).
 * Set DISABLE_SCHEDULER=1 when hosting somewhere that calls /api/cron/poll instead.
 */
export function startScheduler() {
  if (g.__amcScheduler || process.env.DISABLE_SCHEDULER === "1") return;
  g.__amcScheduler = true;
  cron.schedule("* * * * *", async () => {
    try {
      if (!watchedShowsAreDue()) return;
      const s = await checkWatchedShowsNow();
      if (s.alertsCreated || s.errors.length) {
        console.log(`[watch] ${s.watched} shows, ${s.requests} requests, ${s.alertsCreated} alerts, ${s.errors.length} errors`);
      }
    } catch (err) {
      console.error("[watch] failed:", err);
    }
  });
  cron.schedule("* * * * *", async () => {
    try {
      if (check70mmIsDue()) {
        const s = await check70mmNow();
        if (s.alertsCreated || s.errors.length) {
          console.log(`[70mm] ${s.requests} requests, ${s.newDates} new dates, ${s.alertsCreated} alerts, ${s.errors.length} errors`);
        }
      }
    } catch (err) {
      console.error("[70mm] failed:", err);
    }
    try {
      if (!pollIsDue()) return;
      const s = await pollNow();
      console.log(
        `[poll] ${s.requests} requests, ${s.newShowtimes} new showtimes, ${s.alertsCreated} alerts` +
          (s.errors.length ? `, ${s.errors.length} errors` : ""),
      );
    } catch (err) {
      console.error("[poll] failed:", err);
    }
  });
  console.log("[poll] scheduler started");
}
