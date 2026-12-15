#!/usr/bin/env node
/**
 * End-to-end check of the main flows in mock mode, without a browser.
 *
 * Starts `next dev` on a scratch DB (your ./data/app.db is untouched), drives the
 * server actions the same way the forms do, and checks the rendered pages.
 * A local HTTP server stands in for the webhook unless WEBHOOK_URL is set
 * (then a real Discord/Slack webhook gets a test message and one alert).
 *
 *   npm run verify                      # local fake webhook
 *   WEBHOOK_URL=https://discord.com/api/webhooks/... npm run verify
 *   PORT=3200 npm run verify            # default 3100
 *   npm run verify:live                 # live AMC API instead (needs AMC_API_KEY), read-only
 *
 * Live mode searches real theatres, stars one, watches a few now-playing movies and
 * polls twice. It can't force AMC to add showtimes, so it checks the silent first poll,
 * real showtimes on the dashboard, and that a re-poll adds nothing.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const LIVE = process.argv.includes("--live");
if (LIVE && !process.env.AMC_API_KEY) {
  console.error("--live needs AMC_API_KEY.");
  process.exit(1);
}
const PORT = Number(process.env.PORT || 3100);
const BASE = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amc-verify-"));
const dbFile = path.join(tmp, "app.db");

let failures = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "  ✓" : "  ✗"} ${label}${!ok && detail ? `\n      ${detail}` : ""}`);
  if (!ok) failures++;
}
const section = (s) => console.log(`\n${s}`);

// ---------- fake webhook receiver ----------
const received = [];
const hook = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    try {
      received.push(JSON.parse(body));
    } catch {
      received.push(body);
    }
    res.writeHead(204).end();
  });
});
await new Promise((r) => hook.listen(0, "127.0.0.1", r));
const webhookUrl = process.env.WEBHOOK_URL || `http://127.0.0.1:${hook.address().port}/hook`;
const realWebhook = Boolean(process.env.WEBHOOK_URL);

// ---------- dev server ----------
const server = spawn("npx", ["next", "dev", "-p", String(PORT)], {
  env: { ...process.env, DATABASE_URL: dbFile,
    DISABLE_SCHEDULER: "1",
    ...(LIVE ? { AMC_MODE: "live" } : { AMC_MODE: "mock", AMC_API_KEY: "" }),
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

function cleanup() {
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {}
  hook.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});

async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${BASE}/api/cron/poll`);
      if (r.status) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`dev server did not start on ${PORT}\n${serverLog}`);
}

// ---------- helpers ----------
const decode = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

async function page(p) {
  const r = await fetch(BASE + p);
  if (!r.ok) throw new Error(`GET ${p} -> ${r.status}`);
  return r.text();
}

/** Every <form> on the page that posts to a server action, with its hidden fields. */
function forms(html) {
  return html
    .split(/<form\b/)
    .slice(1)
    .map((chunk) => chunk.slice(0, chunk.indexOf("</form>")))
    .map((f) => {
      const id = f.match(/name="\$ACTION_ID_([0-9a-f]+)"/)?.[1];
      const fields = {};
      for (const m of f.matchAll(/<input[^>]*>/g)) {
        const name = m[0].match(/name="([^"]+)"/)?.[1];
        if (!name || name.startsWith("$ACTION")) continue;
        fields[name] = decode(m[0].match(/value="([^"]*)"/)?.[1] ?? m[0].match(/defaultValue="([^"]*)"/)?.[1] ?? "");
      }
      return { id, fields, text: decode(f.replace(/<[^>]+>/g, " ")) };
    })
    .filter((f) => f.id);
}

/** Submit the first form on `p` matching `pick`, overriding fields with `extra`. */
async function submit(p, pick, extra = {}) {
  const f = forms(await page(p)).find(pick);
  if (!f) throw new Error(`no matching form on ${p}`);
  const fd = new FormData();
  fd.append(`$ACTION_ID_${f.id}`, "");
  for (const [k, v] of Object.entries({ ...f.fields, ...extra })) fd.append(k, v);
  const r = await fetch(BASE + p, { method: "POST", body: fd, redirect: "manual" });
  if (r.status >= 400) throw new Error(`POST ${p} -> ${r.status}\n${(await r.text()).slice(0, 500)}`);
}

const movieForm = (name) => (f) => f.fields.movie && JSON.parse(f.fields.movie).name === name;
const buttonForm = (label) => (f) => f.text.includes(label);
const text = (html) => decode(html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");

/** Text of the dashboard's alert sidebar. */
async function alertFeed() {
  const t = text(await page("/"));
  return t.slice(t.indexOf("Alerts"));
}

/** Calls a server action that isn't bound to a <form> (e.g. sendTestWebhook) by name. */
async function callAction(name, args = []) {
  const manifest = JSON.parse(fs.readFileSync(".next/server/server-reference-manifest.json", "utf8"));
  const id = Object.entries(manifest.node).find(([, v]) => v.exportedName === name)?.[0];
  if (!id) throw new Error(`action ${name} not found in manifest`);
  const r = await fetch(`${BASE}/settings`, {
    method: "POST",
    headers: { "Next-Action": id, "Content-Type": "text/plain;charset=UTF-8", Accept: "text/x-component" },
    body: JSON.stringify(args),
  });
  return r.text();
}

// ---------- live flow ----------
async function liveFlows() {
  const theatreForms = (html) => forms(html).filter((f) => f.fields.theatre);
  const pollError = (html) => html.match(/<pre[^>]*bg-red-50[^>]*>([^<]*)/)?.[1];
  const redError = (html) => html.match(/class="[^"]*text-red-600[^"]*">([^<]+)</)?.[1];

  section("Theatre search (live)");
  const zipHtml = await page("/theatres?q=10001");
  const zip = theatreForms(zipHtml).map((f) => JSON.parse(f.fields.theatre));
  check("zip 10001 finds theatres", zip.length >= 5, `${zip.length} found; ${redError(zipHtml) ?? ""}`);
  check("nearest is AMC 34th Street 14", zip[0]?.name === "AMC 34th Street 14", zip[0]?.name);
  const cityHtml = await page("/theatres?q=Springfield");
  const city = theatreForms(cityHtml).length;
  check("city name finds theatres", city >= 1, `${city} found; ${redError(cityHtml) ?? ""}`);
  const nonsense = text(await page("/theatres?q=zzqxv"));
  check("nonsense query shows the empty state", nonsense.includes("No theatres found"), nonsense.slice(0, 300));

  const theatre = zip[0];
  await submit("/theatres?q=10001", (f) => f.fields.theatre && JSON.parse(f.fields.theatre).id === theatre.id);
  check(`starred ${theatre.name}`, text(await page("/theatres")).includes(theatre.name));

  section("Movies (live)");
  const moviesHtml = await page("/movies");
  check("no API errors on /movies", !redError(moviesHtml), redError(moviesHtml));
  const listed = forms(moviesHtml).filter((f) => f.fields.movie).map((f) => JSON.parse(f.fields.movie));
  check("Now playing + Coming soon have live movies", listed.length >= 20, `${listed.length} movies`);
  const noAList = listed.filter((mv) => typeof mv.aListEligible !== "boolean");
  check(
    "AMC sends A-List eligibility for every movie",
    noAList.length === 0,
    `${noAList.length}/${listed.length} missing: ${noAList.slice(0, 10).map((mv) => mv.name).join(" | ")}`,
  );
  check("A-List badges render", text(moviesHtml).includes("A-List"));
  const onSale = listed.filter((mv) => mv.ticketsOnSaleAt).length;
  // AMC's on-sale time is normally just the release day, which the client drops as unknown (2026-12-12: all of them).
  console.log(`      (${listed.filter((mv) => mv.aListEligible === false).length} not A-List; ${onSale} with a real on-sale date)`);
  // Watch the first few; at least one should be playing at a big Manhattan theatre.
  const picks = listed.slice(0, 5);
  for (const mv of picks) await submit("/movies", movieForm(mv.name));
  check(`watching ${picks.length} movies`, (text(await page("/movies")).match(/Watching ✓/g) ?? []).length === picks.length * 2);

  section("Polling (live)");
  await submit("/", buttonForm("Check now"));
  let html = await page("/");
  let dash = text(html);
  check("poll ran", !dash.includes("Not checked yet"));
  check("no poll errors", !pollError(html), pollError(html));
  const counts = [...dash.matchAll(new RegExp(`${theatre.name} (\\d+) showtimes`, "g"))].map((m) => Number(m[1]));
  check("dashboard shows real showtimes", counts.some((n) => n > 0), dash.slice(0, 500));
  check("showtimes link to AMC to buy", /href="https:\/\/www\.amctheatres\.com\/[^"]+"/.test(html));
  check("first poll seeds silently (no alerts)", (await alertFeed()).includes("No alerts yet"));

  await submit("/", buttonForm("Check now"));
  html = await page("/");
  check("re-poll: no errors", !pollError(html), pollError(html));
  const feed = await alertFeed();
  // AMC could genuinely add a showtime in the seconds between polls, so say so if this fails.
  check("re-poll adds no alerts", feed.includes("No alerts yet"), `(AMC may have just added showtimes) ${feed.slice(0, 300)}`);
}

// ---------- mock flows ----------
async function mockFlows() {
  section("Setup");
  await submit("/theatres?q=62701", (f) => f.fields.theatre && JSON.parse(f.fields.theatre).id === 9001);
  check("starred AMC Riverside 16", text(await page("/theatres")).includes("AMC Riverside 16"));

  section("Watchlist");
  const movies0 = text(await page("/movies"));
  check("/movies lists Now playing and Coming soon", movies0.includes("Now playing") && movies0.includes("Coming soon"));
  check("watchlist starts empty", movies0.includes("Nothing yet"));
  const row = (t, name) => t.slice(t.indexOf(name), t.indexOf(name) + 160);
  check("A-List badge on an eligible movie", row(movies0, "Starfall").includes("A-List") && !row(movies0, "Starfall").includes("No A-List"), row(movies0, "Starfall"));
  check('"No A-List" on an ineligible movie', row(movies0, "Midnight Cartographers").includes("No A-List"), row(movies0, "Midnight Cartographers"));
  check('"Tickets on sale now" for a coming-soon movie already on sale', row(movies0, "Paper Comets").includes("Tickets on sale now"), row(movies0, "Paper Comets"));
  check("future on-sale date shown", /Tickets on sale \w{3}, \w{3} \d+/.test(row(movies0, "The Long Thaw")), row(movies0, "The Long Thaw"));
  check("no on-sale badge for a movie already playing", !row(movies0, "Starfall").includes("Tickets on sale"), row(movies0, "Starfall"));

  await submit("/movies", movieForm("Starfall")); // now playing
  await submit("/movies", movieForm("Glass Meridian")); // coming soon
  let m = await page("/movies");
  let watchingButtons = (text(m).match(/Watching ✓/g) ?? []).length;
  check("watch from Now playing + Coming soon", watchingButtons === 4, `expected 4 "Watching ✓" (2 in watchlist, 2 in lists), got ${watchingButtons}`);

  await submit("/movies", (f) => f.fields.movieId === "71001" && "notes" in f.fields, { notes: "IMAX 70mm only" });
  check("notes saved on /movies", (await page("/movies")).includes('value="IMAX 70mm only"'));

  let dash = text(await page("/"));
  check("dashboard shows Starfall with notes", dash.includes("Starfall") && dash.includes("IMAX 70mm only"));
  check("dashboard shows Glass Meridian", dash.includes("Glass Meridian"));
  check("dashboard shows badges", row(dash, "Glass Meridian").includes("A-List") && /Tickets on sale \w{3}, /.test(row(dash, "Glass Meridian")), row(dash, "Glass Meridian"));

  await submit("/movies", movieForm("The Long Thaw"));
  await submit("/movies", movieForm("The Long Thaw"));
  m = text(await page("/movies"));
  check("watch then unwatch removes it", (m.match(/Watching ✓/g) ?? []).length === 4 && !text(await page("/")).includes("The Long Thaw"));

  section("New-showtime alerts");
  await submit("/settings", (f) => "webhookUrl" in f.fields, { webhookUrl });
  const settingsHtml = await page("/settings");
  check("webhook URL saved, and not sent to the browser", text(settingsHtml).includes("webhook is saved (hidden)") && !settingsHtml.includes(webhookUrl));
  // Saving other settings with the (always empty) URL box keeps it; the alert deliveries below prove it.
  await submit("/settings", (f) => "webhookUrl" in f.fields, { daysAhead: "14" });

  const test = await callAction("sendTestWebhook");
  check("Send test reports success", test.includes('"ok":true'), test.slice(-300));
  if (!realWebhook) check("test message delivered", received.some((b) => b.kind === "test"), JSON.stringify(received));

  await submit("/", buttonForm("Check now"));
  dash = text(await page("/"));
  check("first poll ran", !dash.includes("Not checked yet"));
  check("first poll seeds silently (no alerts)", (await alertFeed()).includes("No alerts yet"));
  check("dashboard shows seeded Starfall showtimes", /AMC Riverside 16 \d+ showtimes/.test(dash));

  section("70mm dates");
  const toggle70 = (f) => f.fields.movieId === "72001" && f.text.includes("70mm alerts");
  check("70mm alerts start off", text(await page("/movies")).includes("70mm alerts off"));
  await submit("/movies", toggle70);
  let mv = text(await page("/movies"));
  check("toggle turns 70mm alerts on", mv.includes("70mm alerts on") && mv.includes("Not checked yet"), mv.slice(0, 600));
  await submit("/movies", buttonForm("Check 70mm now"));
  mv = text(await page("/movies"));
  check("first 70mm check ran and seeded silently", mv.includes("70mm dates are checked") && !mv.includes("Not checked yet") && (await alertFeed()).includes("No alerts yet"), mv.slice(0, 600));

  await submit("/settings", buttonForm("Advance"));
  check("mock step advanced to 1", text(await page("/settings")).includes("Current step: 1"));

  const before70 = received.length;
  await submit("/movies", buttonForm("Check 70mm now"));
  let feed70 = await alertFeed();
  check('"New 70mm dates: Glass Meridian" alert in-app', /New 70mm dates: Glass Meridian, \w{3}, \w{3} \d+ At AMC Riverside 16: \w{3}, \w{3} \d+: 2:15pm \(70MM\)/.test(feed70), feed70.slice(0, 400));
  if (!realWebhook) check("70mm alert delivered to webhook", received.slice(before70).some((b) => b.kind === "new_70mm_dates" && b.title.includes("Glass Meridian")), JSON.stringify(received.slice(before70)).slice(0, 300));
  await submit("/movies", buttonForm("Check 70mm now"));
  feed70 = await alertFeed();
  check("re-checking adds no 70mm alert", (feed70.match(/New 70mm dates/g) ?? []).length === 1, feed70.slice(0, 400));
  await submit("/movies", toggle70);
  check("toggle turns 70mm alerts off", text(await page("/movies")).includes("70mm alerts off"));

  section("New-showtime alerts after AMC posts more");

  const before = received.length;
  await submit("/", buttonForm("Check now"));
  const feed = await alertFeed();
  check('"Tickets are up: Glass Meridian" alert in-app', feed.includes("Tickets are up: Glass Meridian @ AMC Riverside 16"), feed.slice(0, 400));
  check('"Tickets on sale: Glass Meridian" alert in-app', feed.includes("Tickets on sale: Glass Meridian"), feed.slice(0, 400));
  check("Starfall gets a new-showtimes alert for the extra days", /\d+ new showtimes: Starfall @ AMC Riverside 16/.test(feed));
  check("alerts marked sent", feed.includes("· sent") && !feed.includes("send failed"));
  if (!realWebhook) {
    const bodies = received.slice(before);
    check("alerts delivered to webhook", bodies.some((b) => b.kind === "new_showtimes" && b.title.includes("Tickets are up: Glass Meridian")), JSON.stringify(bodies).slice(0, 300));
    check("on-sale alert delivered to webhook", bodies.some((b) => b.kind === "tickets_on_sale" && b.title.includes("Glass Meridian")), JSON.stringify(bodies.map((b) => b.kind)));
  }

  await submit("/", buttonForm("Check now"));
  const feed2 = await alertFeed();
  check("on-sale alert is not repeated", (feed2.match(/Tickets on sale: Glass Meridian/g) ?? []).length === 1, feed2.slice(0, 400));
  check("re-polling without changes adds no alerts", (feed2.match(/@ AMC Riverside 16/g) ?? []).length === (feed.match(/@ AMC Riverside 16/g) ?? []).length);

  await submit("/", buttonForm("Clear"));
  check("Clear empties the feed", (await alertFeed()).includes("No alerts yet"));

  section("Programming deadlines");
  // Paper Comets only ever plays at AMC Harborview 8 (release +5 days, so it needs mock step >= 1, set above).
  const localDate = (offset) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const pills = async () => {
    const t = text(await page("/movies"));
    const count = (label) => (t.match(new RegExp(`${label} by `, "g")) ?? []).length;
    return { waiting: count("Waiting"), met: count("Programmed"), missed: count("Likely not programmed") };
  };
  const deadlineForm = (f) => f.fields.movieId === "72002" && "deadlineDate" in f.fields;

  await submit("/movies", movieForm("Paper Comets"));
  await submit("/movies", deadlineForm, { deadlineDate: localDate(14), theatreId: "any" });
  await submit("/movies", deadlineForm, { deadlineDate: localDate(-1), theatreId: "any" });
  let p = await pills();
  check("two deadlines added, both Waiting", p.waiting === 2 && p.met === 0 && p.missed === 0, JSON.stringify(p));
  check("deadline shows on the dashboard", text(await page("/")).includes("Waiting by"));

  await submit("/", buttonForm("Check now"));
  p = await pills();
  check("past deadline -> Likely not programmed (Harborview not a favorite)", p.missed === 1, JSON.stringify(p));
  check("future deadline stays Waiting", p.waiting === 1, JSON.stringify(p));
  let feed3 = await alertFeed();
  check('"still no showtimes" alert', feed3.includes("Paper Comets: still no showtimes at your favorite theatres"), feed3.slice(0, 400));

  await submit("/theatres?q=Harborview", (f) => f.fields.theatre && JSON.parse(f.fields.theatre).id === 9003);
  await submit("/", buttonForm("Check now"));
  p = await pills();
  check("starring Harborview -> future deadline Programmed", p.met === 1 && p.waiting === 0 && p.missed === 1, JSON.stringify(p));
  feed3 = await alertFeed();
  check('"is programmed" alert', feed3.includes("Paper Comets is programmed at your favorite theatres"), feed3.slice(0, 400));
  if (!realWebhook) {
    check("deadline alerts delivered to webhook", ["deadline_met", "deadline_missed"].every((k) => received.some((b) => b.kind === k)), JSON.stringify(received.map((b) => b.kind)));
  }

  await submit("/movies", (f) => "id" in f.fields && f.text.includes("Remove"));
  p = await pills();
  check("Remove deletes a deadline", p.met + p.waiting + p.missed === 1, JSON.stringify(p));

  section("Format filter");
  const starfallChips = async () => {
    const t = text(await page("/"));
    const i = t.indexOf("Starfall");
    return t.slice(i, t.indexOf("Glass Meridian", i));
  };
  check("Starfall shows several formats", /IMAX/.test(await starfallChips()) && /DOLBY/.test(await starfallChips()));
  const beforeAlerts = (await alertFeed()).match(/Starfall/g)?.length ?? 0;
  await submit("/movies", (f) => f.fields.movieId === "71001" && f.text.includes("All formats"), { formatFilter: "IMAX" });
  check("filter saved", (await page("/movies")).match(/<option[^>]*selected[^>]*value="IMAX"|<option value="IMAX" selected/) !== null || text(await page("/")).includes("IMAX only"));
  await submit("/", buttonForm("Check now"));
  let chips = await starfallChips();
  check('dashboard shows "IMAX only" and only IMAX showtimes', chips.includes("IMAX only") && !chips.includes("DOLBY") && /\d+ showtimes/.test(chips), chips.slice(0, 300));
  await submit("/movies", (f) => f.fields.movieId === "71001" && f.text.includes("All formats"), { formatFilter: "" });
  await submit("/", buttonForm("Check now"));
  chips = await starfallChips();
  check("clearing the filter brings the other formats back", chips.includes("DOLBY") && !chips.includes("IMAX only"), chips.slice(0, 300));
  check("widening the filter adds no alerts", ((await alertFeed()).match(/Starfall/g)?.length ?? 0) === beforeAlerts);

  section("70mm availability board");
  // Mock: Glass Meridian's 70mm shows are almost sold out through step 1; at step 2 the release-day ones sell out.
  let board = await page("/70mm");
  let boardText = text(board);
  check("board lists Glass Meridian's 70mm shows", boardText.includes("Glass Meridian") && boardText.includes("AMC Riverside 16") && !boardText.includes("Starfall"), boardText.slice(0, 500));
  check("shows are marked almost sold out, no changes yet", board.includes('title="Almost sold out · as first seen') && boardText.includes("No changes seen yet"), boardText.slice(0, 500));
  await submit("/settings", buttonForm("Advance"));
  await submit("/", buttonForm("Check now"));
  board = await page("/70mm");
  boardText = text(board);
  check("release-day show went sold out", boardText.includes("went sold out") && board.includes('title="Sold out · changed'), boardText.slice(0, 800));
  check('"no longer almost sold out" logged', boardText.includes("no longer almost sold out"), boardText.slice(0, 800));
  check("newly posted 70mm days show as almost sold out", board.includes('title="Almost sold out · as first seen'), boardText.slice(0, 800));
  check("no seats-opened alert for a sell-out", !(await alertFeed()).includes("Seats opened?"));

  section("Seats opened (almost sold out cleared) alert");
  // Mock step 3: the 70mm days posted at step 2 stop being almost sold out.
  await submit("/movies", toggle70);
  check("70mm alerts on for Glass Meridian", text(await page("/movies")).includes("70mm alerts on"));
  const beforeSeats = received.length;
  await submit("/settings", buttonForm("Advance"));
  await submit("/", buttonForm("Check now"));
  let seatFeed = await alertFeed();
  check('"Seats opened? Glass Meridian" alert in-app', /Seats opened\? Glass Meridian: \d+ 70mm shows @ AMC Riverside 16/.test(seatFeed), seatFeed.slice(0, 500));
  check("alert asks Real seats? per show", (seatFeed.match(/Real seats\? yes no/g) ?? []).length >= 2, seatFeed.slice(0, 500));
  if (!realWebhook) check("seats-opened alert delivered to webhook", received.slice(beforeSeats).some((b) => b.kind === "almost_sold_out_cleared" && b.title.includes("Glass Meridian")), JSON.stringify(received.slice(beforeSeats)).slice(0, 300));
  await submit("/", buttonForm("Check now"));
  seatFeed = await alertFeed();
  check("re-polling adds no seats-opened alert", (seatFeed.match(/Seats opened\? Glass Meridian: \d+ 70mm shows @ AMC Riverside 16/g) ?? []).length === 1, seatFeed.slice(0, 500));
  await submit("/", buttonForm("Real seats?"), { realSeats: "yes" });
  board = await page("/70mm");
  boardText = text(board);
  check("answer is recorded on the board", /\d+ shows alerted · real seats: 1 yes, 0 no, \d+ not answered/.test(boardText) && boardText.includes("alerted, real seats: yes"), boardText.slice(0, 1200));
  await submit("/", buttonForm("Clear"));
  check("Clear keeps the answers", text(await page("/70mm")).includes("real seats: 1 yes, 0 no"));
  await submit("/movies", toggle70);

  await submit("/settings", (f) => "webhookUrl" in f.fields, { removeWebhook: "on" });
  check("webhook can be removed", !text(await page("/settings")).includes("is saved (hidden)"));
}

// ---------- run ----------
try {
  process.stdout.write(`Starting next dev on :${PORT} in ${LIVE ? "LIVE" : "mock"} mode (scratch DB ${dbFile})…`);
  await waitForServer();
  console.log(" up.");
  await (LIVE ? liveFlows() : mockFlows());
} catch (err) {
  failures++;
  console.error(`\n✗ ${err.stack || err}`);
} finally {
  cleanup();
}

console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
if (realWebhook && !failures && !LIVE) console.log("Check your channel for the test message and the Glass Meridian alert.");
process.exit(failures ? 1 : 0);
