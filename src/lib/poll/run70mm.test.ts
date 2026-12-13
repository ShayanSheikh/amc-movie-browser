import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createDb, type Db } from "../../db";
import { alerts, movies, seventyMmTheatres, settings, theatres, watchlist } from "../../db/schema";
import { MockAmcClient, MOCK_THEATRES } from "../amc/mockClient";
import type { AmcClient } from "../amc/client";
import { AmcHttpError } from "../amc/httpClient";
import type { Showtime } from "../amc/types";
import { addDays } from "../dates";
import { run70mm } from "./run70mm";
import type { SendFn } from "./deliver";

const NOW = new Date(2026, 10, 11, 9, 0, 0); // Nov 11 2026, 9:00 local
const TODAY = "2026-11-11";
const GLASS_MERIDIAN = 72001; // mock: shows (one 70MM per day) from step 1, from release day (+7)
const RIVERSIDE = 9001;

let db: Db;
let send: Mock<SendFn>;

function favorite(id: number) {
  const t = MOCK_THEATRES.find((x) => x.id === id)!;
  db.insert(theatres).values({ ...t, isFavorite: true }).onConflictDoNothing().run();
}
function watch70mm(id: number, name: string) {
  db.insert(movies).values({ id, name, slug: name.toLowerCase().replace(/\s+/g, "-") }).onConflictDoNothing().run();
  db.insert(watchlist).values({ movieId: id, alert70mm: true }).run();
}
const dateAlerts = () => db.select().from(alerts).all().filter((a) => a.kind === "new_70mm_dates");
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);

/** A theatre schedule you can edit: date -> showtimes. Records every date requested. */
function scheduleClient(theatreId: number) {
  const schedule = new Map<string, Showtime[]>();
  const calls: string[] = [];
  let failWith: Error | null = null;
  const client: AmcClient = {
    mode: "mock",
    searchTheatres: async () => [],
    listMovies: async () => [],
    getShowtimes: async (_t, date) => {
      calls.push(date);
      if (failWith) throw failWith;
      return schedule.get(date) ?? [];
    },
  };
  let nextId = 1;
  const post = (date: string, movieId: number, format: string | null, time = "19:00") =>
    schedule.set(date, [
      ...(schedule.get(date) ?? []),
      { id: nextId++, movieId, movieName: null, theatreId, startsAt: `${date}T${time}:00`, format, isSoldOut: false, isAlmostSoldOut: false, purchaseUrl: `https://www.amctheatres.com/showtimes/${nextId}` },
    ]);
  return { client, calls, post, fail: (e: Error | null) => (failWith = e) };
}

beforeEach(() => {
  db = createDb(":memory:");
  send = vi.fn<SendFn>().mockResolvedValue(undefined);
});

describe("run70mm", () => {
  it("does nothing without a 70mm-watched movie", async () => {
    favorite(RIVERSIDE);
    db.insert(movies).values({ id: GLASS_MERIDIAN, name: "Glass Meridian" }).run();
    db.insert(watchlist).values({ movieId: GLASS_MERIDIAN }).run(); // alert70mm off
    const s = await run70mm({ db, client: new MockAmcClient(() => 0, () => NOW), now: NOW, send });
    expect(s.requests).toBe(0);
    expect(db.select().from(settings).get()!.last70mmCheckAt).toBe(NOW.toISOString());
  });

  it("seeds silently, then alerts when AMC posts new 70mm dates (mock release steps)", async () => {
    let step = 0;
    const client = new MockAmcClient(() => step, () => NOW);
    favorite(RIVERSIDE);
    watch70mm(GLASS_MERIDIAN, "Glass Meridian");
    db.update(settings).set({ webhookUrl: "https://example.com/hook" }).run();

    await run70mm({ db, client, now: NOW, send });
    expect(dateAlerts()).toHaveLength(0);
    expect(db.select().from(seventyMmTheatres).get()!.lastPostedDate).toBe(addDays(TODAY, 3)); // mock horizon at step 0

    // Step 1 posts days 4-7; Glass Meridian opens on day 7 with one 70MM show.
    step = 1;
    const s = await run70mm({ db, client, now: minutes(5), send });
    expect(s.requests).toBe(6); // days 4-7, then 2 empty
    const [a] = dateAlerts();
    expect(dateAlerts()).toHaveLength(1);
    expect(a.payload.title).toBe("New 70mm dates: Glass Meridian, Wed, Nov 18");
    expect(a.payload.lines).toEqual(["At AMC Riverside 16:", "**Wed, Nov 18**: 2:15pm (70MM)"]);
    expect(a.payload.url).toBe("https://www.amctheatres.com/movies/glass-meridian");
    expect(send).toHaveBeenCalledWith("https://example.com/hook", "new_70mm_dates", expect.anything());

    await run70mm({ db, client, now: minutes(10), send });
    expect(dateAlerts()).toHaveLength(1);

    // Step 2 posts days 8-11: one alert covering all four.
    step = 2;
    await run70mm({ db, client, now: minutes(15), send });
    expect(dateAlerts()).toHaveLength(2);
    expect(dateAlerts()[1].payload.title).toBe("New 70mm dates: Glass Meridian, Thu, Nov 19 – Sun, Nov 22");
  });

  it("probes only past the last posted date between sweeps, and only 70mm shows of chosen movies count", async () => {
    const { client, calls, post } = scheduleClient(2116);
    db.insert(theatres).values({ id: 2116, name: "AMC Lincoln Square 13", isFavorite: true }).run();
    watch70mm(77032, "Dune: Part Three");
    for (let i = 0; i < 10; i++) post(addDays(TODAY, i), 77032, "IMAX 70MM");

    await run70mm({ db, client, now: NOW, send });
    expect(calls).toHaveLength(12); // 10 posted days + 2 empty
    calls.length = 0;

    post(addDays(TODAY, 10), 77032, "IMAX"); // a new day, but not 70mm
    post(addDays(TODAY, 10), 99999, "IMAX 70MM"); // 70mm, but not a chosen movie
    await run70mm({ db, client, now: minutes(5), send });
    expect(calls).toEqual([addDays(TODAY, 10), addDays(TODAY, 11), addDays(TODAY, 12)]);
    expect(dateAlerts()).toHaveLength(0);
    calls.length = 0;

    post(addDays(TODAY, 11), 77032, "IMAX 70MM", "12:00");
    post(addDays(TODAY, 11), 77032, "IMAX 70MM", "09:30");
    await run70mm({ db, client, now: minutes(10), send });
    expect(calls).toEqual([addDays(TODAY, 11), addDays(TODAY, 12), addDays(TODAY, 13)]);
    expect(dateAlerts().map((a) => a.payload.lines[1])).toEqual(["**Sun, Nov 22**: 9:30am (IMAX 70MM), 12:00pm (IMAX 70MM)"]);
  });

  it("respects the movie's format filter (IMAX 70MM only skips plain 70MM)", async () => {
    const { client, post } = scheduleClient(2116);
    db.insert(theatres).values({ id: 2116, name: "AMC Lincoln Square 13", isFavorite: true }).run();
    watch70mm(77032, "Dune: Part Three");
    db.update(watchlist).set({ formatFilter: "IMAX 70MM" }).run();
    for (let i = 0; i < 3; i++) post(addDays(TODAY, i), 77032, "IMAX 70MM");
    await run70mm({ db, client, now: NOW, send });

    post(addDays(TODAY, 3), 77032, "70MM");
    await run70mm({ db, client, now: minutes(5), send });
    expect(dateAlerts()).toHaveLength(0);
    post(addDays(TODAY, 4), 77032, "IMAX 70MM");
    await run70mm({ db, client, now: minutes(10), send });
    expect(dateAlerts().map((a) => a.payload.title)).toEqual(["New 70mm dates: Dune: Part Three, Sun, Nov 15"]);
  });

  it("the hourly sweep catches a 70mm run resuming on dates already posted", async () => {
    const { client, post } = scheduleClient(2116);
    db.insert(theatres).values({ id: 2116, name: "AMC Lincoln Square 13", isFavorite: true }).run();
    watch70mm(85695, "The Odyssey");
    post(TODAY, 85695, "IMAX 70MM");
    for (let i = 1; i < 30; i++) post(addDays(TODAY, i), 77032, "IMAX 70MM"); // Dune has the house after today

    await run70mm({ db, client, now: NOW, send });
    post(addDays(TODAY, 20), 85695, "IMAX 70MM"); // The Odyssey comes back on day 20

    await run70mm({ db, client, now: minutes(30), send }); // probe only: misses it
    expect(dateAlerts()).toHaveLength(0);
    await run70mm({ db, client, now: minutes(60), send }); // sweep
    expect(dateAlerts().map((a) => a.payload.title)).toEqual(["New 70mm dates: The Odyssey, Tue, Dec 1"]);
  });

  it("a movie switched on later is seeded silently by its own sweep", async () => {
    const { client, post } = scheduleClient(2116);
    db.insert(theatres).values({ id: 2116, name: "AMC Lincoln Square 13", isFavorite: true }).run();
    watch70mm(77032, "Dune: Part Three");
    for (let i = 0; i < 5; i++) post(addDays(TODAY, i), 77032, "IMAX 70MM");
    post(addDays(TODAY, 2), 85695, "70MM");
    await run70mm({ db, client, now: NOW, send });

    watch70mm(85695, "The Odyssey");
    await run70mm({ db, client, now: minutes(5), send });
    expect(dateAlerts()).toHaveLength(0);
  });

  it("stops and reports rate limiting on a 429, keeping state for the next run", async () => {
    const { client, post, fail } = scheduleClient(2116);
    db.insert(theatres).values({ id: 2116, name: "AMC Lincoln Square 13", isFavorite: true }).run();
    watch70mm(77032, "Dune: Part Three");
    for (let i = 0; i < 5; i++) post(addDays(TODAY, i), 77032, "IMAX 70MM");
    await run70mm({ db, client, now: NOW, send });

    post(addDays(TODAY, 5), 77032, "IMAX 70MM");
    fail(new AmcHttpError(429, "/v2/theatres/2116/showtimes/x", "slow down"));
    const s = await run70mm({ db, client, now: minutes(5), send });
    expect(s.rateLimited).toBe(true);
    expect(s.requests).toBe(1);
    expect(db.select().from(settings).get()!.last70mmError).toMatch(/429/);

    fail(null);
    await run70mm({ db, client, now: minutes(10), send });
    expect(dateAlerts()).toHaveLength(1);
    expect(db.select().from(settings).get()!.last70mmError).toBeNull();
  });
});
