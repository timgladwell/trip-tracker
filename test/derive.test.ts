/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  initialState,
  LOOKAHEAD_M,
  MAX_OFF_M,
  OFF_ROUTE_WIDEN_S,
  step,
  type DeriveState,
} from "../worker/derive";
import { pointAt, prepareRoute, routeLength } from "../worker/geo";
import worker from "../worker/index";
import { handlePing } from "../worker/ingest";
import { rebuildSummaries, recomputeChunk } from "../worker/recompute";
import { buildRouteStatements, clearRouteCache, loadActiveRoute, type ActiveRoute, type TripData } from "../worker/route";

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
async function apply(version: number) {
  const stmts = buildRouteStatements(fixture(), version, 1000 + version);
  await env.DB.batch(stmts.map((s) => env.DB.prepare(s.sql).bind(...s.params)));
}

const T0 = Date.parse("2026-01-01T12:00:00Z") / 1000;
let route: ActiveRoute;
let total: number;
const at = (m: number, ts: number, dLat = 0) => {
  const q = pointAt(route.route, m);
  return { fixTs: ts, fineLat: q.lat + dLat, fineLon: q.lon, cellLat: 0, cellLon: 0 };
};
const stopM = (k: number) => route.stops[k].routeM;

beforeEach(async () => {
  clearRouteCache();
  for (const t of ["state", "trail_cells", "region_visits", "points", "fine_points", "route_legs", "stops", "regions", "route_versions"]) {
    await env.DB.exec(`DELETE FROM ${t}`);
  }
  await apply(1);
  route = (await loadActiveRoute(env.DB))!;
  total = routeLength(route.route);
});

describe("step", () => {
  it("advances monotonically along leg 1 and remainM = total - routeM", () => {
    let s = initialState();
    let prev = -1;
    for (let m = 20_000; m < stopM(1) - 20_000; m += 10_000) {
      const r = step(route, s, at(m, T0 + m));
      s = r.state;
      expect(r.out.routeM!).toBeGreaterThan(prev);
      expect(r.out.routeM!).toBeCloseTo(m, -1);
      expect(r.out.remainM).toBeCloseTo(total - r.out.routeM!, 6);
      prev = r.out.routeM!;
    }
    expect(prev).toBeGreaterThan(0);
  });

  it("anchors a twice-visited stop to the nearer occurrence", () => {
    let s = initialState();
    let ts = T0;
    const seen: (number | null)[] = [];
    for (const target of [stopM(1), stopM(2), stopM(3)]) {
      const from = s.cursorM;
      for (let m = from + 30_000; m < target; m += 30_000) {
        s = step(route, s, at(m, (ts += 60))).state;
      }
      const r = step(route, s, at(target, (ts += 60)));
      s = r.state;
      seen.push(r.out.routeM);
    }
    expect(seen[0]).toBe(stopM(1)); // first visit: first occurrence
    expect(seen[2]).toBe(stopM(3)); // second visit: second occurrence
    expect(stopM(1)).not.toBe(stopM(3));
    expect(s.visited).toEqual(expect.arrayContaining(["base-a", "base-b", "stop-c"]));
    expect(new Set(s.visited).size).toBe(s.visited.length);
    expect(s.visited.indexOf("base-a")).toBeLessThan(s.visited.indexOf("base-b"));
  });

  it("day trip out and back: moves ahead while out, returns to the stop on re-entry", () => {
    let s: DeriveState = { cursorM: stopM(1), offSince: null, visited: ["base-a"] };
    const a = step(route, s, at(stopM(1), T0));
    expect(a.out.routeM).toBe(stopM(1));
    s = a.state;
    const out = step(route, s, at(stopM(1) + 60_000, T0 + 3600));
    expect(out.out.routeM!).toBeGreaterThan(stopM(1) + 50_000);
    expect(out.out.region).toBeNull();
    const back = step(route, out.state, at(stopM(1), T0 + 7200));
    expect(back.out.region).toBe("base-a");
    expect(back.out.routeM).toBe(stopM(1));
    expect(back.out.remainM).toBeCloseTo(total - stopM(1), 6);
  });

  it("off-route gives null routeM and unchanged remainM; widens after 30 min", () => {
    // A long straight synthetic route with no regions (the sample route is too short for this).
    const coords = Array.from({ length: 41 }, (_, i) => ({ lat: 40 + i * 0.1, lon: -81 }));
    const line: ActiveRoute = { version: 1, route: prepareRoute(coords), stops: [], regions: [] };
    const len = routeLength(line.route);
    const pt = (m: number, ts: number, dLon = 0) => {
      const q = pointAt(line.route, m);
      return { fixTs: ts, fineLat: q.lat, fineLon: q.lon + dLon, cellLat: 0, cellLon: 0 };
    };
    const s = step(line, initialState(), pt(30_000, T0)).state;
    const cursor = s.cursorM;
    const off = step(line, s, pt(30_000, T0 + 60, 0.5)); // about 40 km east
    expect(off.out.routeM).toBeNull();
    expect(off.out.remainM).toBeCloseTo(len - cursor, 6);
    expect(off.state.cursorM).toBe(cursor);
    expect(off.state.offSince).toBe(T0 + 60);

    const far = cursor + LOOKAHEAD_M + 100_000;
    const early = step(line, off.state, pt(far, T0 + 60 + OFF_ROUTE_WIDEN_S));
    expect(early.out.routeM).toBeNull(); // exactly 30 min is not "more than"
    expect(early.state.cursorM).toBe(cursor);
    const late = step(line, off.state, pt(far, T0 + 60 + OFF_ROUTE_WIDEN_S + 1));
    expect(late.out.routeM!).toBeCloseTo(far, -1);
    expect(late.state.offSince).toBeNull();
    expect(MAX_OFF_M).toBe(25_000);
  });
});

// Raw coordinates for ingest tests, from a route position.
const feat = (m: number, ts: number) => {
  const q = pointAt(route.route, m);
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [q.lon, q.lat] },
    properties: {
      timestamp: new Date(ts * 1000).toISOString().replace(".000", ""),
      horizontal_accuracy: 10,
      motion: ["driving"],
    },
  };
};
const post = (pts: [number, number][], token = "test-token") =>
  handlePing(
    new Request("http://x/ping", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ locations: pts.map(([m, ts]) => feat(m, ts)) }),
    }),
    env,
  );
const rows = async () =>
  (
    await env.DB.prepare(
      "SELECT fix_ts, route_version, region, route_m, remain_m, driven_m FROM points ORDER BY fix_ts, id",
    ).all()
  ).results as Record<string, number | string | null>[];
const stateVal = async (k: string) =>
  (await env.DB.prepare("SELECT value FROM state WHERE key = ?").bind(k).first<{ value: string }>())?.value ?? null;
const admin = (token: string | null = "test-token") =>
  worker.fetch!(
    new Request("http://x/admin/recompute", {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }) as never,
    env,
  );

describe("ingest derivation", () => {
  const batch1: [number, number][] = [20, 40, 60, 80].map((km, i) => [km * 1000, T0 + i * 600]);
  const batch2: [number, number][] = [100, 120].map((km, i) => [km * 1000, T0 + 3600 + i * 600]);

  it("fills route fields for in-order batches", async () => {
    await post(batch1);
    await post(batch2);
    const r = await rows();
    expect(r).toHaveLength(6);
    for (const x of r) {
      expect(x.route_version).toBe(1);
      expect(x.route_m).not.toBeNull();
      expect(x.remain_m).toBeCloseTo(total - (x.route_m as number), 3);
    }
    for (let i = 1; i < r.length; i++) expect(r[i].route_m as number).toBeGreaterThan(r[i - 1].route_m as number);
    expect(JSON.parse((await stateVal("derive"))!).version).toBe(1);
    expect(await stateVal("recompute_needed")).toBeNull();
  });

  it("leaves fields NULL with no active route", async () => {
    await env.DB.exec("UPDATE route_versions SET active = 0");
    clearRouteCache();
    await post(batch1);
    for (const x of await rows()) expect(x.route_version).toBeNull();
  });

  it("late batch sets recompute_needed; chunked recompute equals a one-pass computation", async () => {
    await post(batch1);
    await post(batch2);
    await post([[50_000, T0 + 300]]); // late: older than the newest stored point
    expect(await stateVal("recompute_needed")).toBe("true");
    expect((await rows())[1].route_version).toBeNull();

    const run = async (limit: number) => {
      let n = 0;
      for (;;) {
        const r = await recomputeChunk(env.DB, { limit });
        n += r.processed;
        if (r.done) return n;
      }
    };
    expect(await run(3)).toBe(7);
    const chunked = await rows();
    expect(await stateVal("recompute_needed")).toBeNull();
    expect(await stateVal("recompute_progress")).toBeNull();
    expect(JSON.parse((await stateVal("derive"))!).version).toBe(1);
    for (const x of chunked) expect(x.route_m).not.toBeNull();
    expect(chunked.map((x) => x.route_m)).toEqual([...chunked.map((x) => x.route_m)].sort((a, b) => (a as number) - (b as number)));

    await env.DB.exec("UPDATE points SET route_version = NULL, region = NULL, route_m = NULL, remain_m = NULL");
    await env.DB.exec("DELETE FROM state WHERE key IN ('derive', 'recompute_progress')");
    expect(await run(1000)).toBe(7);
    expect(await rows()).toEqual(chunked);
    expect(await run(3)).toBe(7); // idempotent
    expect(await rows()).toEqual(chunked);
  });

  it("a route version change sets recompute_needed and leaves new points NULL", async () => {
    await post(batch1);
    await apply(2);
    clearRouteCache();
    await post(batch2);
    expect(await stateVal("recompute_needed")).toBe("true");
    const r = await rows();
    expect(r.slice(0, 4).every((x) => x.route_version === 1)).toBe(true);
    expect(r.slice(4).every((x) => x.route_version === null)).toBe(true);
    for (;;) if ((await recomputeChunk(env.DB)).done) break;
    expect((await rows()).every((x) => x.route_version === 2)).toBe(true);
  });
});

describe("summaries", () => {
  const summaries = async () => ({
    trail: (await env.DB.prepare("SELECT first_ts, last_ts, cell_lat, cell_lon FROM trail_cells ORDER BY first_ts").all()).results,
    visits: (await env.DB.prepare("SELECT region, first_ts FROM region_visits ORDER BY first_ts").all()).results,
  });

  it("ingest records first visit per region, and rebuild gives identical summaries", async () => {
    const pts: [number, number][] = [20, 40, 60, 80, 100, 120].map((km, i) => [km * 1000, T0 + i * 600]);
    await post(pts);
    const live = await summaries();
    expect(live.visits.length).toBeGreaterThan(0);
    const regions = (await rows()).map((r) => r.region).filter(Boolean);
    expect(live.visits.map((v) => v.region)).toEqual([...new Set(regions)]);
    for (const v of live.visits) {
      const first = (await rows()).find((r) => r.region === v.region)!;
      expect(v.first_ts).toBe(first.fix_ts);
    }
    expect(live.trail.length).toBeGreaterThan(0);

    await rebuildSummaries(env.DB);
    expect(await summaries()).toEqual(live);
  });
});

describe("POST /admin/recompute", () => {
  it("requires the bearer token", async () => {
    expect((await admin(null)).status).toBe(401);
    expect((await admin("nope")).status).toBe(401);
  });

  it("runs one chunk and reports done", async () => {
    await post([[20_000, T0], [40_000, T0 + 600]]);
    await env.DB.exec("UPDATE points SET route_m = NULL, route_version = NULL");
    const res = await admin();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ done: true, processed: 2 });
    expect((await rows()).every((x) => x.route_m !== null)).toBe(true);
  });
});
