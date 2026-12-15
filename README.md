# AMC Movie Browser

A small self-hosted app that watches AMC showtimes for you. Star the theatres you go to, add movies to a watchlist, and it polls AMC on a schedule. When tickets go on sale for a movie you're watching, it alerts you in the app and through a Discord or Slack webhook. It can also track **programming deadlines** ("will Paper Comets be at one of my theatres by the 20th?") and tells you when a deadline is met or has passed.

Built with Next.js 15 (App Router + server actions), Tailwind v4, Drizzle + SQLite (better-sqlite3), zod and node-cron.

## Setup

Requires Node 20+.

```bash
npm install
cp .env.example .env.local   # optional: every setting has a default
npm run dev                  # http://localhost:3000
```

The SQLite database is created at `./data/app.db` on first start, and migrations in `./drizzle` run automatically. To start fresh, stop the server and delete `./data/app.db`.

Pages:

- **/** shows the dashboard: your watchlist with per-movie showtime status, deadlines and the alert feed.
- **/theatres**: search by zip or city, then star theatres. Only starred theatres get polled.
- **/movies**: Now playing and Coming soon. Add movies to your watchlist (with notes) and add deadlines. Each watched movie also has a **Formats** filter and a **70mm alerts** toggle (see below).
- **/settings**: webhook URL (never shown again once saved; leave the box empty to keep it), poll interval, how many days ahead to check, "Check now", and mock controls.

## Mock mode

With no `AMC_API_KEY` set, the app uses built-in fixture data (`src/lib/amc/mockClient.ts`), so you can try everything offline. Theatre searches that work: `62701`, `Springfield`, `Chicago`.

To simulate new showtimes appearing, go to /settings → Mock data controls, click **Advance →**, then **Check now**. At step 1, Glass Meridian goes on sale. Paper Comets only ever plays at AMC Harborview 8, which makes it handy for testing deadlines. The first poll after you add a theatre or movie fills the baseline silently, so you won't get alerts for showtimes that already existed.

If `AMC_API_KEY` is exported in your shell but you want mock data anyway, set `AMC_MODE=mock`.

## Watchlist extras

**A-List and on-sale badges.** Movies on /movies and the dashboard show "A-List" or "No A-List" (from AMC's movie-level `availableForAList`), and "Tickets on sale <date>" or "Tickets on sale now" when AMC gives an on-sale time. Each poll refreshes these for watched movies.

**Tickets-on-sale alert.** Fires once per watched movie on the first poll after its on-sale time passes. It's skipped if the movie was already on sale when you watched it, or if the app first notices the on-sale time more than 48 hours late (for example, the app was off). In practice it rarely fires live: AMC's on-sale field is almost always just the movie's release day, which the app treats as unknown. The reliable "tickets are up" signal is showtimes appearing, which the regular new-showtime alert covers. Mock mode exercises it: Glass Meridian goes on sale at mock step 1.

**Format filter.** Pick a format (e.g. "IMAX 70MM") on a watchlist row and only showtimes in exactly that format count: the dashboard, new-showtime alerts, deadlines and the 70mm check all ignore the rest. Changing the filter re-seeds that movie silently on the next check.

**70mm alerts.** Turn on "70mm alerts" for a movie and the app checks your starred theatres every 5 minutes for 70mm showtimes on dates that had none, then sends a `new_70mm_dates` alert listing the new dates and times with a buy link. Each check fetches the day or two past the furthest date each theatre has posted (2 requests per theatre). Once an hour, and right after a movie is switched on or a theatre is starred, it sweeps every posted date to catch shows added to dates already on sale. The first sweep for a movie/theatre pair is silent. If AMC returns `429`, the check backs off for 10, 20, 40, then 60 minutes. You need a starred 70mm theatre (e.g. AMC Lincoln Square 13) for this to find anything.

**Seats opened? alerts.** With "70mm alerts" on, the regular poll also sends an `almost_sold_out_cleared` alert when a 70mm show stops being marked almost sold out without selling out (one alert per movie/theatre per poll, listing the shows). Nothing fires on a show's first sighting or after it starts, and a show alerts again only after it's been seen almost sold out again. AMC's flag can't tell a block of seats from one wheelchair seat, so each show in the feed has "Real seats? yes / no" buttons. The answers are kept with the change log on **/70mm** (Clear doesn't remove them), which shows the tally.

**Watched shows.** On **/70mm**, star (☆) a show to watch it closely: it's checked every 2 minutes, and each time it goes from sold out to not sold out you get a `sold_out_reopened` alert ("Not sold out anymore: …") with a seat-map link. With "70mm alerts" on, every board show starting 12pm–10pm is watched automatically (not overnight or morning shows); unstarring one keeps it off. It costs one AMC request per theatre per date with watched shows, and backs off on `429`. AMC's own app and site can lag the API by several minutes, so if the seat map says sold out or "page not found", refresh it in a minute. The flag can't tell real seats from a single wheelchair seat.

**New days in the window.** As the "days ahead" window moves forward each day (or you raise it), shows on the newly visible days are recorded silently rather than alerted as new. A movie's very first shows at a theatre still raise "Tickets are up", listing only those not sold out or almost sold out.

## Going live

1. Get an AMC vendor API key and set `AMC_API_KEY` in `.env.local`.
2. Run the smoke test before relying on it:

   ```bash
   AMC_API_KEY=... npm run amc:smoke -- 10001   # any zip or city
   ```

   It calls each endpoint once and validates the responses. All of them were checked against the live API on 2026-11-13. If a step fails later (AMC changed something), fix the path in `ENDPOINTS` (`src/lib/amc/httpClient.ts`) or the zod schema in `src/lib/amc/types.ts`.

Mind the request budget: each poll makes one request per starred theatre per day ahead (3 theatres × 14 days = 42 requests). The client backs off when AMC returns `429`.

## Webhooks

Paste a webhook URL on /settings and use **Send test** to check it. The format is picked from the URL:

| URL | Format |
| --- | --- |
| `https://discord.com/api/webhooks/...` | Discord embed, colour-coded by alert type |
| `https://hooks.slack.com/...` | Slack header + section blocks |
| anything else | generic JSON: `{ kind, title, text, lines, url?, movieId?, theatreId? }` |

Alert types: `new_showtimes`, `tickets_on_sale`, `new_70mm_dates`, `almost_sold_out_cleared`, `sold_out_reopened`, `deadline_met`, `deadline_missed`, `test`. Every alert also stays in the in-app feed. If a delivery fails, it's retried on each poll for 24 hours, then dropped (it stays in the feed).

## Scheduling polls

There are two ways to run polls. Pick one.

**Built-in scheduler (default).** It suits a home server, a VPS, or `npm run dev` on your laptop. The scheduler starts with the server (`src/instrumentation.ts`), ticks every minute, and polls once the interval set on /settings has passed (default 30 minutes). The 70mm check runs every 5 minutes and watched shows every 2, each on its own schedule. It makes no AMC requests unless some movie has 70mm alerts on. Changing the interval doesn't need a restart. In production:

```bash
npm run build
npm start          # keep it running with systemd, pm2, Docker, etc.
```

**External cron.** Use this for hosts where the process doesn't stay running. Set `DISABLE_SCHEDULER=1` and a `CRON_SECRET`, then have something call the poll endpoint:

```bash
curl -X POST -H "Authorization: Bearer $CRON_SECRET" https://your-host/api/cron/poll
```

It accepts GET or POST and returns the poll summary as JSON (`401` without the right secret). Vercel Cron sends the `Authorization: Bearer $CRON_SECRET` header for you. The endpoint polls every time it's called and ignores the interval on /settings, so your cron schedule sets the interval.

Watched shows only run under the built-in scheduler; the cron endpoint doesn't cover them yet.

If you use 70mm alerts, add a second job that runs every 5 minutes and calls the endpoint with `?only=70mm`. That runs just the 70mm check, not a full poll:

```bash
curl -X POST -H "Authorization: Bearer $CRON_SECRET" "https://your-host/api/cron/poll?only=70mm"
```

The database is a SQLite file, so the host needs a **persistent disk**. On serverless platforms with ephemeral filesystems (e.g. Vercel) the data won't survive between invocations. Point `DATABASE_URL` at a mounted volume or use a host with a disk.

## Viewing on your phone (same WiFi)

```bash
npm run build
npx next start -H 0.0.0.0 -p 3000
```

Find the laptop's IP with `ip -4 addr` and open `http://<laptop-ip>:3000` on the phone. Type the `http://`, or the browser may try HTTPS. Use the production server, not `npm run dev`: `next dev` blocks some requests from other devices unless `allowedDevOrigins` is set in `next.config.ts`. This uses the real `./data/app.db` and runs the scheduler.

If the phone can't connect and `ufw` is on, allow your home network (adjust the range to yours):

```bash
sudo ufw allow from 192.168.1.0/24 to any port 3000 proto tcp
```

The app has no login, so anyone on that network can use it. The webhook URL is never sent to the browser. On public WiFi that uses the same address range, stop the server or remove the rule (`sudo ufw delete allow ...`).

`npm run verify` and `verify:live` run `next dev`, which writes to the same `.next` folder and breaks a running `next start`. After running them, stop the server, run `npm run build` again and restart it.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `AMC_API_KEY` | none | AMC vendor key. Leave unset for mock mode. |
| `AMC_MODE` | `live` if a key is set, else `mock` | Force `mock` or `live`. |
| `DATABASE_URL` | `./data/app.db` | SQLite file path. |
| `CRON_SECRET` | none | Required for `/api/cron/poll`. Without it the endpoint always returns 401. |
| `DISABLE_SCHEDULER` | unset | `1` turns off the built-in scheduler. |

## Development

```bash
npm test          # vitest: poll diffing, deadlines, webhook formatting
npm run lint
npm run verify    # end-to-end: starts next dev on :3100 with a scratch DB in mock mode
                  # and drives theatres, watchlist, alerts and deadlines (~1 min)
WEBHOOK_URL=https://discord.com/api/webhooks/... npm run verify   # also send to a real webhook
npm run verify:live   # same idea against the live AMC API (needs AMC_API_KEY): search, star, watch, poll twice
```

The core logic is `src/lib/poll/runPoll.ts`. Each poll fetches showtimes for every starred theatre × day ahead, diffs them against the `showtimes_seen` table, and creates one alert per movie/theatre pair with new showtimes. A deadline is `met` once any showtime exists in its scope. It is `missed` once its date has passed, but only if that poll had no errors.
