import { describe, expect, it } from "vitest";
import { HttpAmcClient } from "./httpClient";

const REL = "https://api.amctheatres.com/rels/v2/locations";
const suggestion = (title: string, lat: number, lng: number) => ({
  title,
  type: "theatre",
  _links: { [REL]: { href: `https://api.amctheatres.com/v2/locations?latitude=${lat}&longitude=${lng}` } },
});
const location = (id: number, name: string) => ({ rank: 1, distance: 0.1, _embedded: { theatre: { id, name } } });

/** Fake fetch that answers by path prefix, shaped like the live API (checked 2026-11-13). */
function fakeFetch(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: string[] = [];
  const impl = (async (url: string) => {
    const path = url.replace("https://api.amctheatres.com", "");
    calls.push(path);
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    if (!key) return new Response("not found", { status: 404 });
    const { status = 200, body } = routes[key];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { impl, calls };
}

const client = (impl: typeof fetch) => new HttpAmcClient({ apiKey: "k", minIntervalMs: 0, fetchImpl: impl });

describe("HttpAmcClient.searchTheatres", () => {
  it("reads coordinates from suggestion links and dedupes theatres across suggestions", async () => {
    const { impl, calls } = fakeFetch({
      "/v2/location-suggestions/": {
        body: { count: 2, _embedded: { suggestions: [suggestion("A", 1, 2), suggestion("B", 3, 4)] } },
      },
      "/v2/locations?latitude=1&longitude=2": { body: { count: 2, _embedded: { locations: [location(10, "Ten"), location(11, "Eleven")] } } },
      "/v2/locations?latitude=3&longitude=4": { body: { count: 2, _embedded: { locations: [location(11, "Eleven"), location(12, "Twelve")] } } },
    });
    const theatres = await client(impl).searchTheatres("Springfield");
    expect(theatres.map((t) => t.id)).toEqual([10, 11, 12]);
    expect(calls.filter((c) => c.startsWith("/v2/locations"))).toHaveLength(2);
  });

  it("returns [] when AMC answers a no-match query with 400 / code 5004", async () => {
    const { impl } = fakeFetch({
      "/v2/location-suggestions/": {
        status: 400,
        body: { errors: [{ code: 5004, exceptionMessage: "We were unable to find any locations" }] },
      },
    });
    await expect(client(impl).searchTheatres("zzqxv")).resolves.toEqual([]);
  });

  it("still throws on other 400s", async () => {
    const { impl } = fakeFetch({
      "/v2/location-suggestions/": { status: 400, body: { errors: [{ code: 1234 }] } },
    });
    await expect(client(impl).searchTheatres("x")).rejects.toThrow(/AMC API 400/);
  });
});
