import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createDb, type Db } from "../../db";
import { alerts, movies, settings, showWatches, theatres } from "../../db/schema";
import type { AmcClient } from "../amc/client";
import { AmcHttpError } from "../amc/httpClient";
import type { Showtime } from "../amc/types";
import type { SendFn } from "./deliver";
import { runShowWatch } from "./runShowWatch";

const NOW = new Date(2026, 11, 14, 12, 0, 0); // Dec 14 2026, noon local
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const SHOW = 501;

let db: Db;
let send: Mock<SendFn>;
let state: { soldOut: boolean; almost: boolean };
let getShowtimes: Mock<AmcClient["getShowtimes"]>;

const show = (id: number, startsAt: string, s = state): Showtime => ({
  id,
  movieId: 1,
  movieName: "Dune: Part Three",
  theatreId: 10,
  startsAt,
  format: "IMAX 70MM",
  isSoldOut: s.soldOut,
  isAlmostSoldOut: s.almost,
  purchaseUrl: `https://amc.example/${id}`,
});

function watch(id: number, startsAt: string, isSoldOut: boolean | null = null) {
  db.insert(showWatches).values({ showtimeId: id, movieId: 1, theatreId: 10, startsAt, format: "IMAX 70MM", isSoldOut }).run();
}

const run = (at = NOW) =>
  runShowWatch({ db, client: { getShowtimes } as unknown as AmcClient, now: at, send });
const reopenAlerts = () => db.select().from(alerts).all().filter((a) => a.kind === "sold_out_reopened");

beforeEach(() => {
  db = createDb(":memory:");
  db.insert(movies).values({ id: 1, name: "Dune: Part Three" }).run();
  db.insert(theatres).values({ id: 10, name: "AMC Lincoln Square 13", isFavorite: true }).run();
  db.update(settings).set({ webhookUrl: "https://example.com/hook" }).run();
  send = vi.fn<SendFn>().mockResolvedValue(undefined);
  state = { soldOut: true, almost: true };
  getShowtimes = vi.fn(async (_t: number, date: string) =>
    date === "2026-12-17" ? [show(SHOW, "2026-12-17T21:30:00"), show(502, "2026-12-17T14:00:00", { soldOut: true, almost: true })] : [],
  );
});

describe("runShowWatch", () => {
  it("alerts each time a watched show stops being sold out, and right away", async () => {
    watch(SHOW, "2026-12-17T21:30:00");

    await run(); // first look: sold out, nothing to say
    expect(reopenAlerts()).toHaveLength(0);

    state = { soldOut: false, almost: true };
    await run(minutes(10));
    const [a] = reopenAlerts();
    expect(a.payload.title).toBe("Not sold out anymore: Dune: Part Three, Thu, Dec 17, 9:30 PM (IMAX 70MM) @ AMC Lincoln Square 13");
    expect(a.payload.lines[1]).toContain("sold out for 10 min");
    expect(a.payload.url).toBe(`https://amc.example/${SHOW}`);
    expect(send).toHaveBeenCalledWith("https://example.com/hook", "sold_out_reopened", expect.anything());

    await run(minutes(12)); // still open: no repeat
    expect(reopenAlerts()).toHaveLength(1);

    state = { soldOut: true, almost: true };
    await run(minutes(14));
    state = { soldOut: false, almost: false };
    await run(minutes(16));
    expect(reopenAlerts()).toHaveLength(2);
    expect(reopenAlerts()[1].payload.lines[1]).toMatch(/^Not even marked almost sold out; it was sold out for 2 min/);
  });

  it("doesn't alert on the first look, or when a watched show was never sold out", async () => {
    state = { soldOut: false, almost: true };
    watch(SHOW, "2026-12-17T21:30:00");
    await run();
    await run(minutes(2));
    expect(reopenAlerts()).toHaveLength(0);
    expect(db.select().from(showWatches).get()!.checkedAt).toBe(minutes(2).toISOString());
  });

  it("fetches each theatre and date once, and drops shows that have started", async () => {
    watch(SHOW, "2026-12-17T21:30:00", true);
    watch(502, "2026-12-17T14:00:00", true);
    watch(503, "2026-12-14T11:00:00", true); // started an hour ago
    const s = await run();
    expect(s.requests).toBe(1);
    expect(getShowtimes).toHaveBeenCalledWith(10, "2026-12-17");
    expect(db.select().from(showWatches).all().map((w) => w.showtimeId).sort()).toEqual([SHOW, 502]);
  });

  it("keeps the last state when the show isn't listed or AMC fails", async () => {
    watch(SHOW, "2026-12-17T21:30:00", true);
    getShowtimes.mockResolvedValueOnce([]);
    await run();
    getShowtimes.mockRejectedValueOnce(new AmcHttpError(429, "/v2/showtimes", "Too Many Requests"));
    const s = await run(minutes(2));
    expect(s.rateLimited).toBe(true);
    expect(db.select().from(showWatches).get()!.isSoldOut).toBe(true);

    state = { soldOut: false, almost: true };
    await run(minutes(4));
    expect(reopenAlerts()).toHaveLength(1);
  });
});
