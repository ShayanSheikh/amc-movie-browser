import Link from "next/link";
import { getDb, getSettings } from "@/db";
import { formatDay, formatShowtime, formatTime } from "@/lib/dates";
import { realSeatTally, statusChanges, upcoming70mmShowtimes, watchedShows } from "@/lib/queries";
import { SHOW_WATCH_INTERVAL_MINUTES } from "@/lib/poll/service";
import { AUTO_WATCH_FROM, AUTO_WATCH_UNTIL, UNMUTE_AFTER_SOLD_OUT_MS } from "@/lib/poll/runShowWatch";
import { toggleShowWatch } from "../actions";

type Status = "open" | "almost" | "sold" | "unknown";

const STYLE: Record<Status, { label: string; cls: string }> = {
  open: { label: "Open", cls: "border-green-300 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-950 dark:text-green-300" },
  almost: { label: "Almost sold out", cls: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300" },
  sold: { label: "Sold out", cls: "border-red-300 bg-red-50 text-red-800 line-through dark:border-red-800 dark:bg-red-950 dark:text-red-300" },
  unknown: { label: "Not recorded yet", cls: "border-zinc-300 text-zinc-500 dark:border-zinc-700" },
};

function statusOf(s: { isSoldOut: boolean; isAlmostSoldOut: boolean | null }): Status {
  if (s.isSoldOut) return "sold";
  if (s.isAlmostSoldOut === null) return "unknown";
  return s.isAlmostSoldOut ? "almost" : "open";
}

const CHANGE_TEXT = {
  sold_out: { true: "went sold out", false: "no longer sold out" },
  almost_sold_out: { true: "went almost sold out", false: "no longer almost sold out" },
} as const;

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export default function SeventyMmBoard() {
  const cfg = getSettings(getDb());
  const rows = upcoming70mmShowtimes();
  const movieIds = [...new Set(rows.map((r) => r.show.movieId))];
  const changes = statusChanges(movieIds);
  const tally = realSeatTally();
  const watched = watchedShows();
  const watchedIds = new Set(watched.map((w) => w.watch.showtimeId));
  const lastChange = new Map<number, string>();
  for (const { change } of changes) if (!lastChange.has(change.showtimeId)) lastChange.set(change.showtimeId, change.seenAt);

  // movie -> theatre -> date -> shows
  const board = new Map<number, { name: string; theatres: Map<number, { name: string; days: Map<string, typeof rows> }> }>();
  for (const r of rows) {
    const m = board.get(r.show.movieId) ?? { name: r.movieName, theatres: new Map() };
    const t = m.theatres.get(r.show.theatreId) ?? { name: r.theatreName, days: new Map() };
    const day = r.show.startsAt.slice(0, 10);
    t.days.set(day, [...(t.days.get(day) ?? []), r]);
    m.theatres.set(r.show.theatreId, t);
    board.set(r.show.movieId, m);
  }

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h1 className="text-xl font-semibold">70mm availability</h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          AMC&apos;s sold-out and almost-sold-out flags for every 70mm show of your watched movies at your theatres, and when each one
          changed. The regular check records them (every {cfg.pollIntervalMinutes} min, {cfg.daysAhead} days ahead), so a change time
          means &quot;seen by this check&quot;: the real change happened up to {cfg.pollIntervalMinutes} min earlier.{" "}
          {cfg.lastPollAt ? `Last checked ${new Date(cfg.lastPollAt).toLocaleString()}.` : "Not checked yet."}
        </p>
        <div className="flex flex-wrap gap-1.5 text-xs">
          {(Object.keys(STYLE) as Status[]).map((k) => (
            <span key={k} className={`rounded border px-1.5 py-0.5 ${STYLE[k].cls}`}>
              {STYLE[k].label}
            </span>
          ))}
        </div>
      </div>

      <div className="card text-sm">
        <p className="font-medium">&quot;Seats opened?&quot; alerts</p>
        <p className="mt-1 text-zinc-600 dark:text-zinc-400">
          With &quot;70mm alerts&quot; on for a movie, a 70mm show that stops being almost sold out (without selling out) sends an alert.
          That might be a real block of seats or just one wheelchair seat, so answer &quot;Real seats?&quot; on each alert in the feed
          after looking at the seat map. If it&apos;s mostly &quot;no&quot; after about 10, the alert is noise.
        </p>
        <p className="mt-2">
          {`${tally.alerted} show${tally.alerted === 1 ? "" : "s"} alerted · real seats: ${tally.yes} yes, ${tally.no} no, ${tally.alerted - tally.yes - tally.no} not answered`}
        </p>
      </div>

      <div className="card space-y-2 text-sm">
        <p className="font-medium">Watched shows</p>
        <p className="text-zinc-600 dark:text-zinc-400">
          Watched shows are checked every {SHOW_WATCH_INTERVAL_MINUTES} minutes, with an alert the moment one stops being sold out.
          Returned seats go again fast, so act on these right away. Shows starting {formatTime(`2000-01-01T${AUTO_WATCH_FROM}`)}–
          {formatTime(`2000-01-01T${AUTO_WATCH_UNTIL}`)} are watched automatically (★); star or unstar any show below to change that.
        </p>
        {watched.length === 0 ? (
          <p className="text-xs text-zinc-500">None yet.</p>
        ) : (
          <ul className="space-y-1">
            {watched.map(({ watch: w, movieName, theatreName }) => {
              const st = w.isSoldOut === null ? "unknown" : statusOf({ isSoldOut: w.isSoldOut, isAlmostSoldOut: w.isAlmostSoldOut });
              return (
                <li key={w.showtimeId} className="flex flex-wrap items-center gap-2 text-xs">
                  <span className={`rounded border px-1.5 py-0.5 ${STYLE[st].cls}`}>{STYLE[st].label}</span>
                  {w.purchaseUrl ? (
                    <a href={w.purchaseUrl} target="_blank" rel="noreferrer" className="underline">
                      {movieName ?? `Movie ${w.movieId}`}, {formatShowtime(w.startsAt)}
                    </a>
                  ) : (
                    <span>
                      {movieName ?? `Movie ${w.movieId}`}, {formatShowtime(w.startsAt)}
                    </span>
                  )}
                  <span className="text-zinc-500">
                    @ {theatreName ?? `Theatre ${w.theatreId}`} · {w.checkedAt ? `checked ${when(w.checkedAt)}` : "not checked yet"}
                    {w.mutedAt && ` · muted since ${when(w.mutedAt)}: leftover seat, quiet until sold out ${UNMUTE_AFTER_SOLD_OUT_MS / 3_600_000} h`}
                  </span>
                  <form action={toggleShowWatch}>
                    <input type="hidden" name="showtimeId" value={w.showtimeId} />
                    <button type="submit" className="text-zinc-500 underline hover:text-red-600">
                      stop
                    </button>
                  </form>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {board.size === 0 && (
        <div className="card text-sm text-zinc-600 dark:text-zinc-400">
          No 70mm showtimes posted yet. Watch a movie on <Link className="underline" href="/movies">Movies</Link> and star a theatre
          with a 70mm screen on <Link className="underline" href="/theatres">Theatres</Link>; its 70mm shows in the next{" "}
          {cfg.daysAhead} days show up here after the next check.
        </div>
      )}

      {[...board].map(([movieId, m]) => {
        const log = changes.filter((c) => c.change.movieId === movieId);
        return (
          <article key={movieId} className="card space-y-4">
            <h2 className="text-lg font-semibold">{m.name}</h2>
            {[...m.theatres].map(([theatreId, t]) => (
              <div key={theatreId}>
                <p className="mb-1 text-sm font-medium">{t.name}</p>
                <div className="space-y-1">
                  {[...t.days].map(([day, shows]) => (
                    <div key={day} className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="w-24 shrink-0 text-zinc-500">{formatDay(day)}</span>
                      {shows.map(({ show: s }) => {
                        const st = statusOf(s);
                        const changed = lastChange.get(s.id);
                        const title = `${STYLE[st].label} · ${changed ? `changed ${when(changed)}` : `as first seen ${when(s.firstSeenAt)}`}`;
                        const cls = `rounded border px-1.5 py-0.5 ${STYLE[st].cls}`;
                        const body = (
                          <>
                            {formatTime(s.startsAt)}
                            {changed && <span className="ml-1">•</span>}
                          </>
                        );
                        const isWatched = watchedIds.has(s.id);
                        return (
                          <span key={s.id} className="inline-flex items-center">
                            {s.purchaseUrl ? (
                              <a href={s.purchaseUrl} target="_blank" rel="noreferrer" title={title} className={`${cls} hover:opacity-80`}>
                                {body}
                              </a>
                            ) : (
                              <span title={title} className={cls}>
                                {body}
                              </span>
                            )}
                            <form action={toggleShowWatch}>
                              <input type="hidden" name="showtimeId" value={s.id} />
                              <button
                                type="submit"
                                title={isWatched ? "Watched: click to stop" : `Watch: check every ${SHOW_WATCH_INTERVAL_MINUTES} min, alert when it stops being sold out`}
                                className={`px-0.5 ${isWatched ? "text-amber-500" : "text-zinc-400 hover:text-amber-500"}`}
                              >
                                {isWatched ? "★" : "☆"}
                              </button>
                            </form>
                          </span>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            ))}
            <div>
              <p className="mb-1 text-sm font-medium">Changes {log.length > 0 && <span className="font-normal text-zinc-500">(• on a show above)</span>}</p>
              {log.length === 0 ? (
                <p className="text-xs text-zinc-500">No changes seen yet.</p>
              ) : (
                <ul className="space-y-0.5 text-xs text-zinc-600 dark:text-zinc-400">
                  {log.slice(0, 50).map(({ change: c, theatreName }) => (
                    <li key={c.id}>
                      <span className="text-zinc-400">{when(c.seenAt)}</span> · {formatShowtime(c.startsAt)}
                      {m.theatres.size > 1 && theatreName ? ` @ ${theatreName}` : ""}: {CHANGE_TEXT[c.field][`${c.newValue}`]}
                      {c.alertId && (
                        <span className="text-zinc-400">
                          {" "}
                          · alerted, real seats: {c.realSeats === null ? "not answered" : c.realSeats ? "yes" : "no"}
                        </span>
                      )}
                    </li>
                  ))}
                  {log.length > 50 && <li>…and {log.length - 50} earlier</li>}
                </ul>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}
