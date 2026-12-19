/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { pointAt, prepareRoute, routeLength } from "../worker/geo";
import {
  alignToPublicGrid,
  buildRouteStatements,
  clearRouteCache,
  loadActiveRoute,
  validateTripData,
  type TripData,
} from "../worker/route";
import { recomputeChunk } from "../worker/recompute";

const raw = import.meta.glob("./fixtures/sample-trip/processed/**/*", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;
const readJson = (p: string) => JSON.parse(raw[`./fixtures/sample-trip/processed/${p}`]);
function fixture(): TripData {
  const legs: Record<string, unknown> = {};
  for (const k of Object.keys(raw)) {
    const m = k.match(/\/legs\/(.+)$/);
    if (m) legs[m[1]] = JSON.parse(raw[k]);
  }
  return { route: readJson("route.json"), regions: readJson("regions.json"), legs };
}

async function apply(td: TripData, version: number) {
  const stmts = buildRouteStatements(td, version, 1000 + version);
  await env.DB.batch(stmts.map((s) => env.DB.prepare(s.sql).bind(...s.params)));
}

beforeEach(async () => {
  clearRouteCache();
  for (const t of ["state", "trail_cells", "region_visits", "points", "fine_points", "route_legs", "stops", "regions", "route_versions"]) {
    await env.DB.exec(`DELETE FROM ${t}`);
  }
});

describe("validateTripData", () => {
  it("accepts the fixture", () => {
    expect(validateTripData(fixture()).legCoords).toHaveLength(3);
  });

  const bad = (mutate: (t: TripData) => void, msg: RegExp) => {
    const t = fixture();
    mutate(t);
    expect(() => validateTripData(t)).toThrow(msg);
  };

  it("rejects a stop with no region", () =>
    bad((t) => { t.route.stops[1].region = "nope"; }, /stop nope has no region/));
  it("rejects a stop region of kind place", () =>
    bad((t) => { t.route.stops[1].region = "stop-c"; }, /stop stop-c must have kind "stop"/));
  it("orders stops by seq, not array position", () => {
    const t = fixture();
    t.route.stops.reverse();
    expect(validateTripData(t).route.stops).toEqual(["home", "base-a", "base-b", "base-a"]);
  });
  it("rejects a duplicate seq", () =>
    bad((t) => { t.route.stops[2].seq = 2; }, /unique and contiguous 1\.\.4 \(expected 3, found 2\)/));
  it("rejects a seq gap", () =>
    bad((t) => { t.route.stops[3].seq = 5; }, /expected 4, found 5/));
  it("rejects a seq starting at 0", () =>
    bad((t) => { t.route.stops.forEach((s) => s.seq--); }, /expected 1, found 0/));
  it("rejects a leg count mismatch", () =>
    bad((t) => { t.route.legs.pop(); }, /legs.length \(2\) must equal stops.length - 1 \(3\)/));
  it("rejects a missing leg file", () =>
    bad((t) => { delete t.legs["02-base-a-base-b.geojson"]; }, /02-base-a-base-b.geojson.*missing/));
  it("rejects an empty LineString", () =>
    bad((t) => {
      t.legs["01-home-base-a.geojson"] = { type: "LineString", coordinates: [] };
    }, /at least 2 coordinates/));
  it("rejects a leg with no LineString", () =>
    bad((t) => {
      t.legs["01-home-base-a.geojson"] = { type: "Point", coordinates: [0, 0] };
    }, /exactly one LineString, found 0/));
  it("rejects an out-of-range latitude", () =>
    bad((t) => {
      t.legs["01-home-base-a.geojson"] = { type: "LineString", coordinates: [[-81, 95], [-80, 96]] };
    }, /out of range/));
  it("rejects north <= south", () =>
    bad((t) => { t.regions[0].north = t.regions[0].south; }, /north must be greater than south/));
  it("rejects east <= west", () =>
    bad((t) => { t.regions[0].east = t.regions[0].west; }, /east must be greater than west/));
  it("rejects duplicate region ids", () =>
    bad((t) => { t.regions.push({ ...t.regions[0] }); }, /duplicate region id home/));
  it("rejects a bad kind", () =>
    bad((t) => { (t.regions[0] as { kind: string }).kind = "city"; }, /kind must be/));
});

describe("leg via (#107)", () => {
  // Leg 3 (base-b -> base-a) goes via the fixture's one Place.
  const withVia = (via: string[] = ["stop-c"]): TripData => {
    const t = fixture();
    t.route.legs[2] = { file: "03-base-b-base-a.geojson", via };
    return t;
  };

  it("accepts a file name or a { file, via } entry, and none means no via", () => {
    expect(validateTripData(fixture()).route.via).toEqual([[], [], []]);
    const v = validateTripData(withVia());
    expect(v.route.legs).toEqual(["01-home-base-a.geojson", "02-base-a-base-b.geojson", "03-base-b-base-a.geojson"]);
    expect(v.route.via).toEqual([[], [], ["stop-c"]]);
    expect(validateTripData(withVia([])).route.via).toEqual([[], [], []]);
  });
  it("rejects a via with no region, a via of kind stop, and a malformed entry", () => {
    const bad = (t: TripData, msg: RegExp) => expect(() => validateTripData(t)).toThrow(msg);
    bad(withVia(["nope"]), /via nope, which has no region/);
    bad(withVia(["home"]), /via home, which must have kind "place" but has kind "stop"/);
    bad({ ...fixture(), route: { ...fixture().route, legs: [{ file: "a", via: [1] } as never, "b", "c"] } }, /legs must be an array of file names or/);
  });
  it("stores via as JSON on the leg row, NULL when none, and loads it back", async () => {
    await apply(withVia(), 1);
    const rows = (await env.DB.prepare("SELECT seq, via FROM route_legs ORDER BY seq").all()).results as { seq: number; via: string | null }[];
    expect(rows.map((r) => r.via)).toEqual([null, null, '["stop-c"]']);
    expect((await loadActiveRoute(env.DB))!.legs).toEqual([
      { id: "01-home-base-a.geojson", via: [] },
      { id: "02-base-a-base-b.geojson", via: [] },
      { id: "03-base-b-base-a.geojson", via: ["stop-c"] },
    ]);
  });
  it("a route version loaded before the column existed (via NULL) has no via", async () => {
    await apply(fixture(), 1);
    await env.DB.exec("UPDATE route_legs SET via = NULL");
    clearRouteCache();
    expect((await loadActiveRoute(env.DB))!.legs.map((l) => l.via)).toEqual([[], [], []]);
  });
});

describe("alignToPublicGrid", () => {
  it("expands outward to 0.1 / 0.13 cell edges", () => {
    const a = alignToPublicGrid({ id: "x", name: "X", kind: "stop", south: 40.52, north: 40.68, west: -82.05, east: -81.8 });
    expect(a.south).toBeCloseTo(40.5, 9);
    expect(a.north).toBeCloseTo(40.7, 9);
    expect(a.west).toBeCloseTo(-82.16, 9);
    expect(a.east).toBeCloseTo(-81.77, 9);
  });
  it("leaves already-aligned edges unchanged", () => {
    const r = { id: "x", name: "X", kind: "place" as const, south: 41.4, north: 41.5, west: -81.12, east: -80.99 };
    expect(alignToPublicGrid(r)).toEqual(r);
  });
});

describe("buildRouteStatements + loadActiveRoute", () => {
  it("round-trips the fixture", async () => {
    const td = fixture();
    await apply(td, 1);
    const loaded = await loadActiveRoute(env.DB);
    expect(loaded).not.toBeNull();
    const v = validateTripData(td);
    const expected = routeLength(prepareRoute(v.legCoords.flat()));
    // leg 3 starts 0.01 deg from leg 2's end (not a duplicate), so the gap is included
    expect(loaded!.version).toBe(1);
    expect(routeLength(loaded!.route)).toBeCloseTo(expected, 3);
    expect(loaded!.stops.map((s) => s.regionId)).toEqual(["home", "base-a", "base-b", "base-a"]);
    const m = loaded!.stops.map((s) => s.routeM);
    expect(m[0]).toBe(0);
    expect(m[1]).toBeGreaterThan(0);
    expect(m[2]).toBeGreaterThan(m[1]);
    expect(m[3]).toBeGreaterThan(m[2]);
    expect(m[3]).toBeCloseTo(routeLength(loaded!.route), 3);
    expect(m[1]).not.toBe(m[3]); // base-a visited twice, two positions
    expect(loaded!.regions.map((r) => r.id).sort()).toEqual(["base-a", "base-b", "home", "stop-c"]);
    const home = loaded!.regions.find((r) => r.id === "home")!;
    expect(home.south).toBeCloseTo(40.5, 9);
  });

  it("drops a duplicated junction point", async () => {
    await apply(fixture(), 1);
    const loaded = await loadActiveRoute(env.DB);
    // leg1 (4) + leg2 (4, first dropped) + leg3 (4, no drop) = 11
    expect(loaded!.route.coords).toHaveLength(11);
  });

  it("returns null with no active route", async () => {
    expect(await loadActiveRoute(env.DB)).toBeNull();
  });

  it("version 2 deactivates version 1 and the cache follows", async () => {
    const td = fixture();
    await apply(td, 1);
    const first = await loadActiveRoute(env.DB);
    expect((await loadActiveRoute(env.DB))).toBe(first); // cached object
    const td2 = fixture();
    td2.legs["01-home-base-a.geojson"] = {
      type: "LineString",
      coordinates: [[-81.9, 40.6], [-81.0, 41.5]],
    };
    await apply(td2, 2);
    const second = await loadActiveRoute(env.DB);
    expect(second!.version).toBe(2);
    expect(second!.route.coords).toHaveLength(9);
    const { results } = await env.DB.prepare("SELECT version, active FROM route_versions ORDER BY version").all();
    expect(results).toEqual([{ version: 1, active: 0 }, { version: 2, active: 1 }]);
  });
});

describe("recomputeChunk", () => {
  it("processes in fix_ts order across chunks and is idempotent", async () => {
    await apply(fixture(), 1);
    const loaded = (await loadActiveRoute(env.DB))!;
    const n = 25;
    const ins: D1PreparedStatement[] = [];
    for (let i = 1; i <= n; i++) {
      // ids run opposite to time, to verify fix_ts ordering
      const ts = 2000 - i;
      const q = pointAt(loaded.route, 40_000 + 2000 * (n - i + 1));
      ins.push(env.DB.prepare("INSERT INTO fine_points (id, fix_ts, fine_lat, fine_lon, motion) VALUES (?, ?, ?, ?, 'driving')").bind(i, ts, q.lat, q.lon));
      ins.push(env.DB.prepare("INSERT INTO points (id, fix_ts, cell_lat, cell_lon, driven_m) VALUES (?, ?, 41.05, -81.055, 7)").bind(i, ts));
    }
    await env.DB.batch(ins);
    const snapshot = async () =>
      (await env.DB.prepare("SELECT * FROM points ORDER BY fix_ts").all()).results as Record<string, number | null>[];

    let processed = 0;
    for (;;) {
      const r = await recomputeChunk(env.DB, { limit: 10 });
      processed += r.processed;
      if (r.done) break;
    }
    expect(processed).toBe(n);
    const a = await snapshot();
    for (const r of a) {
      expect(r.route_version).toBe(1);
      expect(r.driven_m).toBe(7); // never touched
    }
    for (let i = 1; i < a.length; i++) {
      expect(a[i].route_m!).toBeGreaterThan(a[i - 1].route_m!);
    }

    for (;;) if ((await recomputeChunk(env.DB, { limit: 10 })).done) break;
    expect(await snapshot()).toEqual(a);
  });

  it("throws with no active route", async () => {
    await expect(recomputeChunk(env.DB)).rejects.toThrow(/no active route/);
  });
});
