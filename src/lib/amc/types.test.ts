import { describe, expect, it } from "vitest";
import { is70mm, normalizeMovie, normalizeShowtime } from "./types";

const show = (codes: string[]) =>
  normalizeShowtime({
    id: 1,
    movieId: 77032,
    theatreId: 2116,
    showDateTimeLocal: "2026-12-18T19:00:00",
    attributes: codes.map((code) => ({ code })),
  });

describe("normalizeShowtime format", () => {
  it('reports IMAX 70mm shows as "IMAX 70MM" (live codes at Lincoln Square, 2026-12-12)', () => {
    expect(show(["IMAX", "IMAX70MM", "RESERVEDSEATING"]).format).toBe("IMAX 70MM");
    expect(show(["IMAX", "70MM", "RESERVEDSEATING"]).format).toBe("IMAX 70MM");
  });

  it('reports non-IMAX 70mm as "70MM" and keeps the other formats', () => {
    expect(show(["70MM", "RESERVEDSEATING"]).format).toBe("70MM");
    expect(show(["IMAX", "RESERVEDSEATING"]).format).toBe("IMAX");
    expect(show(["RESERVEDSEATING"]).format).toBeNull();
  });

  it("is70mm", () => {
    expect(is70mm("IMAX 70MM")).toBe(true);
    expect(is70mm("70MM")).toBe(true);
    expect(is70mm("IMAX")).toBe(false);
    expect(is70mm(null)).toBe(false);
  });
});

describe("normalizeMovie on-sale time", () => {
  const movie = (releaseDateUtc: string, onlineTicketAvailabilityDateUtc: string | null) =>
    normalizeMovie({ id: 77032, name: "Dune: Part Three", releaseDateUtc, onlineTicketAvailabilityDateUtc });

  it("drops AMC's placeholder (the release day) as unknown", () => {
    expect(movie("2026-12-18T06:00:00Z", "2026-12-18T06:00:00Z").ticketsOnSaleAt).toBeNull();
    expect(movie("2027-05-19T05:00:00Z", "2027-05-19T05:00:00Z").ticketsOnSaleAt).toBeNull();
  });

  it("keeps a real on-sale time", () => {
    expect(movie("2026-12-18T06:00:00Z", "2026-11-20T15:00:00Z").ticketsOnSaleAt).toBe("2026-11-20T15:00:00Z");
    expect(movie("2026-12-18T06:00:00Z", null).ticketsOnSaleAt).toBeNull();
  });
});
