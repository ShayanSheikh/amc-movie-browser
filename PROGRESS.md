# Progress

We work through this in small batches: take the next unchecked item plus any small items that use the same code (2–3 at most), verify, commit, tick them off, then clear context. Bigger or unrelated items (Deadlines, README, Live AMC API) get a session each. Prefer a reusable verification script over one-off curl checks.
The original design is summarized at the bottom.

## Checklist

- [x] **Build check**: `tsc`, `eslint`, 12/12 vitest, `next build` all clean; prod server serves every page, `/api/cron/poll` returns 401 without the secret.
- [x] **Favorite theatres**: `npm run dev`, search on /theatres (mock: `62701`, `Springfield`, `Chicago`), star/unstar, favorites list updates. Verified against a dev server: `62701` returns Riverside/Downtown/Northgate (mock zip search matches the first 3 digits), `Springfield` returns 2, `Chicago` returns 1, a nonsense query shows the empty state, star/unstar toggles the button and the "Your theatres" list.
- [x] **Watchlist**: /movies, Watch/unwatch from Now playing + Coming soon, save notes, dashboard shows the movie. Covered by `npm run verify`.
- [x] **New-showtime alerts**: Check now (first poll seeds silently, no alerts), Settings → Advance mock step → Check now → "Tickets are up: Glass Meridian" alert in-app, Send test, delivery to a local fake webhook, re-poll adds nothing, Clear. Covered by `npm run verify`.
  - [ ] Real webhook (needs the user's URL): `WEBHOOK_URL=https://discord.com/api/webhooks/... npm run verify`, then confirm the test message and the Glass Meridian alert show up in the channel.
- [x] **Programming deadlines**: add a deadline for Paper Comets (only plays at AMC Harborview 8). Check it goes Programmed when that theatre is a favorite, and "Likely not programmed" after the date passes without it. Covered by `npm run verify`: two "any favorite" deadlines (today+14 and yesterday, since the form accepts past dates), poll with only Riverside starred, so the past one goes missed with a "still no showtimes" alert and the future one stays Waiting. Then star Harborview and poll, so the future one goes Programmed with an "is programmed" alert. Both alerts reach the webhook, and Remove deletes a deadline.
- [x] **README**: setup, mock mode, going live, webhooks, cron hosting, env vars, dev/verify commands. Notes that SQLite needs a persistent disk (not Vercel's ephemeral FS) and that `/api/cron/poll` ignores the settings interval.
- [x] **Live AMC API: fix theatre search.** `searchTheatres` now reads the coordinates from each suggestion's `rels/v2/locations` link and calls `/v2/locations?latitude=&longitude=` (the theatre is at `_embedded.locations[i]._embedded.theatre`). A city query returns one "theatre" suggestion per matching AMC, all in different places, so it searches near up to 3 distinct suggestions (20 theatres each) and dedupes. Verified on 2026-11-13: `npm run amc:smoke -- 10001` passes every step (20 theatres; now playing 25, which is the API's real `count`; coming soon 302 across pages; 65 showtimes at AMC 34th Street 14), and `Springfield` returns 4 theatres. A live `runPoll` against a scratch DB (34th Street 14 starred, The Cat in the Hat watched) made 14 requests, seeded 27 showtimes silently with no errors, and the re-poll added nothing.
- [x] **Live end-to-end** (2026-11-29): `npm run verify:live` runs the same harness against the live API on a scratch DB. It searches 10001 (nearest is AMC 34th Street 14), Springfield, and a nonsense query, stars the theatre, checks /movies for live lists with no errors, watches the first 5 movies, then polls twice. Expected: no poll errors, real showtimes on the dashboard with amctheatres.com buy links, a silent first poll, and no alerts on the re-poll. It found a bug: a query with no matches returns **400 with error code 5004**, not an empty list, so /theatres showed the raw error. `searchTheatres` now returns [] for that case (tested in `httpClient.test.ts`). A *real* new-showtime alert still depends on AMC posting new showtimes, so leave the app running with some coming-soon movies watched.
- [x] **A-List + on-sale badges** (2026-12-01): AMC's movie objects have `availableForAList` and `onlineTicketAvailabilityDateUtc` (movie-level; showtimes have nothing A-List related). Stored as `movies.a_list_eligible` / `tickets_on_sale_at` (migration `0001`), shown by `MovieBadges` on /movies and the dashboard ("A-List" / "No A-List"; "Tickets on sale <date>" if in the future, "Tickets on sale now" if already on sale but not yet released). Each poll refreshes these from the cached movie lists for watched movies; a failure there is only logged, not a poll error. Covered by `runPoll.test.ts`, `npm run verify` and `npm run verify:live` (live on 2026-12-01: 34 movies not A-List, 339 with an on-sale date).

## Notes for a fresh session

- Node is installed with nvm, so run `. ~/.nvm/nvm.sh` before any `npm`/`npx` command.
- `AMC_API_KEY` is exported in the shell and active (since 2026-11-13), so the app runs live by default. All live endpoints are verified. Run with `AMC_MODE=mock npm run dev` to force mock mode.
- With no `AMC_API_KEY`, the app runs in mock mode (`src/lib/amc/mockClient.ts`). The mock's "release step" lives in settings and is changed from /settings.
- DB: SQLite at `./data/app.db` (gitignored). Delete it to start fresh. Migrations are in `./drizzle` and run at startup.
- The scheduler runs from `src/instrumentation.ts`. `DISABLE_SCHEDULER=1` turns it off.
- Testing server actions without a browser: each `<form>` renders a hidden `$ACTION_ID_<hash>` input. POST multipart to the page with that field plus the form fields, e.g. `curl -F '$ACTION_ID_<hash>=' -F 'theatre={...}' localhost:3000/theatres`. Point `DATABASE_URL` at a scratch file so the real DB isn't touched.
- `npm run verify:live` is the live-API variant (read-only against AMC, ~1 min).
- `npm run verify` (`scripts/verify-flows.mjs`) starts `next dev` on :3100 with a scratch DB and mock mode, drives the server actions like the forms do, and checks the pages (~1 min). Extend it for new flows (e.g. Deadlines) instead of writing one-off curl checks. Non-form actions are called by name via `.next/server/server-reference-manifest.json`.
- Main logic is in `src/lib/poll/runPoll.ts`, with tests in `runPoll.test.ts`.

## Design summary

- Next.js 15 App Router + server actions, Tailwind v4, Drizzle + better-sqlite3, zod, node-cron, vitest.
- Each poll fetches showtimes for every favorite theatre × each day ahead and diffs them against `showtimes_seen`. A newly added movie/theatre pair is seeded silently, so adding things doesn't flood you with alerts. Each pair with new showtimes gets one alert.
- Deadlines: `met` once any showtime exists in scope. `missed` once the date has passed, but only if that poll had no errors.
- Alerts go into the in-app feed and to the webhook (Discord embed or Slack blocks, detected from the URL). Failed deliveries are retried for 24h.
