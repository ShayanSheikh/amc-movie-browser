import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, type Db } from "../../db";
import { alerts, deadlines, movies, settings, showtimeStatusChanges, showtimesSeen, theatres, watchlist } from "../../db/schema";
import { MockAmcClient, MOCK_THEATRES } from "../amc/mockClient";
import type { AmcClient } from "../amc/client";
import { runPoll } from "./runPoll";
import type { PollDeps } from "./runPoll";

type SendFn = NonNullable<PollDeps["send"]>;
import { addDays, toLocalDate } from "../dates";

const NOW = new Date(2026, 10, 11, 9, 0, 0); // Nov 11 2026, 9:00 local
const STARFALL = 71001;
const GLASS_MERIDIAN = 72001; // shows only appear from mock step 1
const PAPER_COMETS = 72002; // only ever at theatre 9003
const RIVERSIDE = 9001;

let db: Db;
let step: number;
let client: MockAmcClient;
let send: Mock<SendFn>;

async function seedMovie(id: number) {
  const all = [...(await client.listMovies("now-playing")), ...(await client.listMovies("coming-soon"))];
  const m = all.find((x) => x.id === id)!;
  db.insert(movies).values(m).onConflictDoNothing().run();
}

function favorite(id: number) {
  const t = MOCK_THEATRES.find((x) => x.id === id)!;
  db.insert(theatres).values({ ...t, isFavorite: true }).onConflictDoNothing().run();
}

const poll = (now = NOW, c: AmcClient = client) => runPoll({ db, client: c, now, send });
const allAlerts = () => db.select().from(alerts).all();

beforeEach(() => {
  db = createDb(":memory:");
  step = 0;
  client = new MockAmcClient(() => step, () => NOW);
  send = vi.fn<SendFn>().mockResolvedValue(undefined);
  db.update(settings).set({ daysAhead: 14 }).run();
});

describe("runPoll", () => {
  const onSaleAlerts = () => allAlerts().filter((a) => a.kind === "tickets_on_sale");

  it("alerts once when a watched movie's tickets go on sale", async () => {
    favorite(RIVERSIDE);
    await seedMovie(GLASS_MERIDIAN); // mock: on sale tomorrow at step 0, an hour ago from step 1
    db.update(settings).set({ webhookUrl: "https://example.com/hook" }).run();
    db.insert(watchlist).values({ movieId: GLASS_MERIDIAN }).run();

    await poll();
    expect(onSaleAlerts()).toHaveLength(0);

    step = 1;
    await poll();
    const [a] = onSaleAlerts();
    expect(onSaleAlerts()).toHaveLength(1);
    expect(a.payload.title).toBe("Tickets on sale: Glass Meridian");
    expect(a.payload.lines[1]).toBe("Opens Wed, Nov 18.");
    expect(send).toHaveBeenCalledWith(expect.anything(), "tickets_on_sale", expect.anything());

    await poll();
    expect(onSaleAlerts()).toHaveLength(1);
  });

  it("skips the on-sale alert when the time passed long ago", async () => {
    favorite(RIVERSIDE);
    await seedMovie(72003); // The Long Thaw: on sale 10 days after NOW
    db.insert(watchlist).values({ movieId: 72003 }).run();

    await poll(new Date(NOW.getTime() + 15 * 86_400_000)); // first noticed 5 days late
    expect(onSaleAlerts()).toHaveLength(0);
    expect(db.select().from(watchlist).get()!.onSaleSeenAt).not.toBeNull();
  });

  it("refreshes A-List and on-sale details of watched movies, and a failed refresh is not a poll error", async () => {
    favorite(RIVERSIDE);
    // Stored before these fields existed: both null.
    db.insert(movies).values({ id: PAPER_COMETS, name: "Paper Comets", aListEligible: null, ticketsOnSaleAt: null }).run();
    db.insert(watchlist).values({ movieId: PAPER_COMETS }).run();

    await poll();
    const m = db.select().from(movies).where(eq(movies.id, PAPER_COMETS)).get()!;
    expect(m.aListEligible).toBe(false);
    expect(m.ticketsOnSaleAt).toBe(new Date(2026, 10, 9).toISOString()); // mock: on sale since 2 days ago
    expect(m.releaseDate).toBe("2026-11-16");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const broken: AmcClient = { ...client, getShowtimes: client.getShowtimes.bind(client), searchTheatres: client.searchTheatres.bind(client), listMovies: () => Promise.reject(new Error("boom")) };
    const summary = await poll(NOW, broken);
    expect(summary.errors).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps only showtimes in the movie's format filter", async () => {
    favorite(RIVERSIDE);
    await seedMovie(STARFALL); // mock formats: IMAX, none, DOLBY, none
    db.insert(watchlist).values({ movieId: STARFALL, formatFilter: "IMAX" }).run();

    await poll();
    const formats = new Set(db.select().from(showtimesSeen).all().map((r) => r.format));
    expect([...formats]).toEqual(["IMAX"]);

    step = 1;
    await poll();
    const [a] = allAlerts().filter((x) => x.kind === "new_showtimes");
    expect(a.payload.lines.every((l) => /^\*\*[^*]+\*\*: (\d+:\d+[ap]m \(IMAX\)(, )?)+$/.test(l))).toBe(true);
  });

  it("seeds silently on first poll, then alerts only on new showtimes", async () => {
    favorite(RIVERSIDE);
    await seedMovie(STARFALL);
    db.insert(watchlist).values({ movieId: STARFALL }).run();

    const first = await poll();
    expect(first.newShowtimes).toBe(0);
    expect(allAlerts()).toHaveLength(0);
    const seeded = db.select().from(showtimesSeen).all().length;
    expect(seeded).toBeGreaterThan(0);

    // Same data, so nothing new.
    await poll();
    expect(allAlerts()).toHaveLength(0);

    // AMC posts 4 more days.
    step = 1;
    const third = await poll();
    expect(third.newShowtimes).toBeGreaterThan(0);
    const [a] = allAlerts();
    expect(a.kind).toBe("new_showtimes");
    expect(a.payload.title).toContain("Starfall @ AMC Riverside 16");
    expect(db.select().from(showtimesSeen).all().length).toBe(seeded + third.newShowtimes);
  });

  it("doesn't alert on showtimes that only slid into the window", async () => {
    favorite(RIVERSIDE);
    await seedMovie(STARFALL);
    db.insert(watchlist).values({ movieId: STARFALL }).run();
    db.update(settings).set({ daysAhead: 3 }).run();
    step = 1; // AMC has 8 days posted (mock dates stay anchored to NOW), the window sees 3
    const tomorrow = new Date(NOW.getTime() + 86_400_000);
    const newDate = addDays(toLocalDate(NOW), 3);
    const stored = () => db.select().from(showtimesSeen).all();

    await poll();
    expect(allAlerts()).toHaveLength(0);

    // Next day the window includes a date never fetched before.
    const summary = await poll(tomorrow);
    expect(summary.newShowtimes).toBe(0);
    expect(allAlerts()).toHaveLength(0);
    expect(stored().some((r) => r.startsAt.startsWith(newDate))).toBe(true);

    // Raising daysAhead is the same: nothing new, just more in view.
    db.update(settings).set({ daysAhead: 6 }).run();
    await poll(tomorrow);
    expect(allAlerts()).toHaveLength(0);

    // A show that appears on a date already in view still alerts (forget one to simulate it).
    db.delete(showtimesSeen).where(eq(showtimesSeen.id, stored().find((r) => r.startsAt.startsWith(newDate))!.id)).run();
    await poll(tomorrow);
    expect(allAlerts().filter((x) => x.kind === "new_showtimes")).toHaveLength(1);
  });

  it("says tickets are up when a movie's first shows slide into view, skipping almost sold out ones", async () => {
    favorite(RIVERSIDE);
    await seedMovie(GLASS_MERIDIAN); // opens day 7: IMAX, 70MM (almost sold out at step 1), standard
    db.insert(watchlist).values({ movieId: GLASS_MERIDIAN }).run();
    db.update(settings).set({ daysAhead: 7 }).run(); // days 0-6
    step = 1;
    const tomorrow = new Date(NOW.getTime() + 86_400_000);
    const upAlerts = () => allAlerts().filter((x) => x.kind === "new_showtimes");

    await poll();
    expect(upAlerts()).toHaveLength(0);

    await poll(tomorrow); // opening day slides in
    const [a] = upAlerts();
    expect(upAlerts()).toHaveLength(1);
    expect(a.payload.title).toBe("Tickets are up: Glass Meridian @ AMC Riverside 16");
    expect(a.payload.lines).toHaveLength(1);
    expect(a.payload.lines[0]).toContain("(IMAX)");
    expect(a.payload.lines[0]).not.toContain("70MM");

    await poll(tomorrow);
    expect(upAlerts()).toHaveLength(1);
  });

  it("logs flips of a 70mm show's seat flags for the availability board", async () => {
    favorite(RIVERSIDE);
    await seedMovie(GLASS_MERIDIAN);
    await seedMovie(STARFALL);
    db.insert(watchlist).values([{ movieId: GLASS_MERIDIAN }, { movieId: STARFALL }]).run();
    const changes = () => db.select().from(showtimeStatusChanges).all();

    step = 1; // Glass Meridian's release day is posted; its 70mm show is almost sold out
    await poll();
    const [show] = db.select().from(showtimesSeen).where(eq(showtimesSeen.format, "70MM")).all();
    expect(show).toMatchObject({ startsAt: "2026-11-18T14:15:00", isSoldOut: false, isAlmostSoldOut: true });
    expect(changes()).toHaveLength(0); // first sighting is not a change

    step = 2; // that show sells out; the newly posted 70mm days are almost sold out (first sighting, not logged)
    const later = new Date(NOW.getTime() + 30 * 60_000);
    await poll(later);
    expect(changes().map(({ showtimeId, field, oldValue, newValue, seenAt }) => ({ showtimeId, field, oldValue, newValue, seenAt }))).toEqual([
      { showtimeId: show.id, field: "sold_out", oldValue: false, newValue: true, seenAt: later.toISOString() },
      { showtimeId: show.id, field: "almost_sold_out", oldValue: true, newValue: false, seenAt: later.toISOString() },
    ]);
    expect(db.select().from(showtimesSeen).where(eq(showtimesSeen.id, show.id)).get()).toMatchObject({ isSoldOut: true, isAlmostSoldOut: false });

    await poll(later);
    expect(changes()).toHaveLength(2);

    // A row stored before the flag was recorded (null) takes the value without logging a change.
    db.update(showtimesSeen).set({ isAlmostSoldOut: null }).run();
    step = 1;
    await poll(later);
    expect(changes()).toHaveLength(3); // only sold_out true -> false
    expect(changes()[2]).toMatchObject({ field: "sold_out", oldValue: true, newValue: false });
  });

  describe("seats opened (almost sold out cleared)", () => {
    const seatAlerts = () => allAlerts().filter((a) => a.kind === "almost_sold_out_cleared");
    const cleared = () => db.select().from(showtimeStatusChanges).where(eq(showtimeStatusChanges.field, "almost_sold_out")).all();

    // Mock: Glass Meridian's one 70mm show a day is almost sold out; at step 2 the release-day one (Nov 18)
    // sells out and Nov 19-22 get posted (still almost sold out); at step 3 those open up.
    async function setup(alert70mm = true) {
      favorite(RIVERSIDE);
      await seedMovie(GLASS_MERIDIAN);
      db.insert(watchlist).values({ movieId: GLASS_MERIDIAN, alert70mm }).run();
      db.update(settings).set({ webhookUrl: "https://example.com/hook" }).run();
      step = 1;
      await poll();
      step = 2;
      await poll();
    }

    it("alerts once per pair when 70mm shows stop being almost sold out, not for a sell-out", async () => {
      await setup();
      expect(seatAlerts()).toHaveLength(0); // the release-day show sold out: no alert

      step = 3;
      await poll();
      const [a] = seatAlerts();
      expect(seatAlerts()).toHaveLength(1);
      expect(a.payload.title).toBe("Seats opened? Glass Meridian: 4 70mm shows @ AMC Riverside 16");
      expect(a.payload.seatChecks!.map((c) => c.label)).toEqual([
        "Thu, Nov 19, 2:15 PM (70MM)",
        "Fri, Nov 20, 2:15 PM (70MM)",
        "Sat, Nov 21, 2:15 PM (70MM)",
        "Sun, Nov 22, 2:15 PM (70MM)",
      ]);
      expect(send).toHaveBeenCalledWith(expect.anything(), "almost_sold_out_cleared", expect.anything());
      const alerted = cleared().filter((c) => c.alertId === a.id);
      expect(alerted.map((c) => c.id).sort()).toEqual(a.payload.seatChecks!.map((c) => c.changeId).sort());
      expect(cleared().find((c) => c.startsAt.startsWith("2026-11-18"))!.alertId).toBeNull(); // the sell-out

      await poll();
      expect(seatAlerts()).toHaveLength(1);

      // Seen almost sold out again, then cleared again: alerts again, for that show only.
      const nov20 = db.select().from(showtimesSeen).where(eq(showtimesSeen.startsAt, "2026-11-20T14:15:00")).get()!;
      db.update(showtimesSeen).set({ isAlmostSoldOut: true }).where(eq(showtimesSeen.id, nov20.id)).run();
      await poll();
      expect(seatAlerts()).toHaveLength(2);
      expect(seatAlerts()[1].payload.title).toBe("Seats opened? Glass Meridian, Fri, Nov 20, 2:15 PM (70MM) @ AMC Riverside 16");
    });

    it("skips shows that have started", async () => {
      await setup();
      step = 3;
      await poll(new Date(2026, 10, 19, 23, 0)); // Nov 19's 2:15 PM show has started
      expect(seatAlerts()[0].payload.seatChecks!.map((c) => c.label)).toEqual([
        "Fri, Nov 20, 2:15 PM (70MM)",
        "Sat, Nov 21, 2:15 PM (70MM)",
        "Sun, Nov 22, 2:15 PM (70MM)",
      ]);
    });

    it("needs 70mm alerts on for the movie (the board still logs the change)", async () => {
      await setup(false);
      step = 3;
      await poll();
      expect(seatAlerts()).toHaveLength(0);
      expect(cleared().filter((c) => !c.newValue)).toHaveLength(5);
    });
  });

  it("titles the first showtimes for a coming-soon movie as 'Tickets are up'", async () => {
    favorite(RIVERSIDE);
    await seedMovie(GLASS_MERIDIAN);
    db.insert(watchlist).values({ movieId: GLASS_MERIDIAN }).run();

    await poll(); // step 0: nothing yet, but the pair is now covered
    expect(allAlerts()).toHaveLength(0);

    step = 2;
    await poll();
    const [a] = allAlerts();
    expect(a.payload.title).toMatch(/^Tickets are up: Glass Meridian/);
  });

  it("does not seed coverage when a fetch fails, so nothing is lost", async () => {
    favorite(RIVERSIDE);
    await seedMovie(STARFALL);
    db.insert(watchlist).values({ movieId: STARFALL }).run();
    const flaky: AmcClient = {
      ...client,
      mode: "mock",
      searchTheatres: client.searchTheatres.bind(client),
      listMovies: client.listMovies.bind(client),
      getShowtimes: async (t, d) => {
        if (d === addDays(toLocalDate(NOW), 1)) throw new Error("boom");
        return client.getShowtimes(t, d);
      },
    };
    const s = await poll(NOW, flaky);
    expect(s.errors).toHaveLength(1);
    // The next good poll is still the silent seed.
    await poll();
    expect(allAlerts()).toHaveLength(0);
  });

  it("delivers alerts to the webhook and marks them delivered", async () => {
    db.update(settings).set({ webhookUrl: "https://discord.com/api/webhooks/x/y" }).run();
    favorite(RIVERSIDE);
    await seedMovie(STARFALL);
    db.insert(watchlist).values({ movieId: STARFALL }).run();
    await poll();
    step = 1;
    const s = await poll();
    expect(s.alertsDelivered).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(allAlerts()[0].deliveredAt).not.toBeNull();

    // A failed delivery is kept and retried on the next poll.
    send.mockRejectedValueOnce(new Error("down"));
    step = 2;
    await poll();
    expect(allAlerts()[1].deliveryError).toBe("down");
    await poll();
    expect(allAlerts()[1].deliveredAt).not.toBeNull();
  });

  describe("deadlines", () => {
    it("marks met when showtimes appear before the deadline", async () => {
      favorite(RIVERSIDE);
      await seedMovie(GLASS_MERIDIAN);
      db.insert(deadlines).values({ movieId: GLASS_MERIDIAN, theatreId: RIVERSIDE, deadlineDate: "2026-11-20" }).run();

      await poll();
      expect(db.select().from(deadlines).get()!.status).toBe("pending");

      step = 2;
      await poll();
      expect(db.select().from(deadlines).get()!.status).toBe("met");
      expect(allAlerts().map((a) => a.kind)).toContain("deadline_met");
    });

    it("marks missed once the date passes with no showtimes", async () => {
      favorite(RIVERSIDE);
      await seedMovie(PAPER_COMETS);
      db.insert(deadlines).values({ movieId: PAPER_COMETS, theatreId: RIVERSIDE, deadlineDate: "2026-11-15" }).run();

      await poll(new Date(2026, 10, 15, 12)); // on the deadline day: still pending
      expect(db.select().from(deadlines).get()!.status).toBe("pending");

      await poll(new Date(2026, 10, 16, 9));
      const d = db.select().from(deadlines).get()!;
      expect(d.status).toBe("missed");
      const missed = allAlerts().find((a) => a.kind === "deadline_missed")!;
      expect(missed.payload.title).toContain("Paper Comets");
      expect(missed.payload.title).toContain("AMC Riverside 16");
    });

    it("'any favorite' deadlines are met by any favorite theatre", async () => {
      favorite(RIVERSIDE);
      favorite(9003);
      await seedMovie(PAPER_COMETS);
      db.insert(deadlines).values({ movieId: PAPER_COMETS, theatreId: null, deadlineDate: "2026-11-30" }).run();
      step = 2; // Paper Comets opens Nov 16, which is past the step-0 horizon
      await poll();
      expect(db.select().from(deadlines).where(eq(deadlines.movieId, PAPER_COMETS)).get()!.status).toBe("met");
    });
  });
});
