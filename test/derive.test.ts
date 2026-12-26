/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  initialState,
  LOOKAHEAD_M,
  forwardLimitM,
  MAX_OFF_M,
  OFF_ROUTE_WIDEN_S,
  step,
  type DeriveState,
} from "../worker/derive";
import { pointAt, prepareRoute, routeLength, snapPrivate } from "../worker/geo";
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
    let s: DeriveState = { cursorM: stopM(1), offSince: null, visited: ["base-a"], reachedM: 0 };
    const a = step(route, s, at(stopM(1), T0));
    expect(a.out.routeM).toBe(stopM(1));
    expect(a.state.reachedM).toBe(stopM(1));
    s = a.state;
    const out = step(route, s, at(stopM(1) + 60_000, T0 + 3600));
    expect(out.out.routeM!).toBeGreaterThan(stopM(1) + 50_000);
    expect(out.out.region).toBeNull();
    const back = step(route, out.state, at(stopM(1), T0 + 7200));
    expect(back.out.region).toBe("base-a");
    expect(back.out.routeM).toBe(stopM(1));
    expect(back.out.remainM).toBeCloseTo(total - stopM(1), 6);
    expect(back.state.reachedM).toBe(stopM(1));
  });

  it("treats a stored state without reachedM as 0 (#120)", () => {
    // As saved before the field existed: the stop behind the cursor still anchors.
    const old = { cursorM: stopM(1) + 60_000, offSince: null, visited: [] } as unknown as DeriveState;
    const r = step(route, old, at(stopM(1), T0));
    expect(r.out.routeM).toBe(stopM(1));
    expect(r.state.reachedM).toBe(stopM(1));
  });

  it("off-route gives null routeM and unchanged remainM; widens after 30 min", () => {
    // A long straight synthetic route with no regions (the sample route is too short for this).
    const coords = Array.from({ length: 41 }, (_, i) => ({ lat: 40 + i * 0.1, lon: -81 }));
    const line: ActiveRoute = { version: 1, route: prepareRoute(coords), stops: [], legs: [], regions: [] };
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

  it("chunked recompute carries the last stop reached across chunks (#120)", async () => {
    // Out to the second stop, then a fix back at the start.
    const ms: number[] = [];
    for (let m = 30_000; m < stopM(1); m += 30_000) ms.push(m);
    ms.push(stopM(1), stopM(0));
    await post(ms.map((m, i) => [m, T0 + i * 600]));

    while (!(await recomputeChunk(env.DB, { limit: 1 })).done);
    const chunked = await rows();
    const last = chunked[chunked.length - 1].route_m as number | null;
    expect(last === null || last >= stopM(1)).toBe(true);
    expect(JSON.parse((await stateVal("derive"))!).state.reachedM).toBeGreaterThanOrEqual(stopM(1));

    await env.DB.exec("DELETE FROM state WHERE key IN ('derive', 'recompute_progress')");
    await recomputeChunk(env.DB, { limit: 1000 });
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

  it("reports done with no points stored (a fresh database)", async () => {
    await env.DB.exec("DELETE FROM points");
    const res = await admin();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ done: true, processed: 0 });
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

// ---- Alternate highways and skipped day trips (#38) ----------------------------------
// Planned routes and tracks come from scripts/make-fixtures.mjs (synthetic, flat local grid).
// Tracks are fed to step() as the Worker sees them: snapped to the 1 km private grid, 40 s apart.

const altRaw = import.meta.glob("./fixtures/alt-routes/**/*", { eager: true, query: "?raw", import: "default" }) as Record<string, string>;
const gpxRaw = import.meta.glob("./fixtures/gpx/alt-*.gpx", { eager: true, query: "?raw", import: "default" }) as Record<string, string>;

async function loadAltRoute(dir: "highway" | "day-trip" | "weather"): Promise<ActiveRoute> {
  const base = `./fixtures/alt-routes/${dir}/processed/`;
  const legs: Record<string, unknown> = {};
  for (const k of Object.keys(altRaw)) if (k.startsWith(`${base}legs/`)) legs[k.slice(`${base}legs/`.length)] = JSON.parse(altRaw[k]);
  const data: TripData = { route: JSON.parse(altRaw[`${base}route.json`]), regions: JSON.parse(altRaw[`${base}regions.json`]), legs };
  for (const t of ["state", "trail_cells", "region_visits", "points", "fine_points", "route_legs", "stops", "regions", "route_versions"]) {
    await env.DB.exec(`DELETE FROM ${t}`);
  }
  clearRouteCache();
  await env.DB.batch(buildRouteStatements(data, 1, 1000).map((s) => env.DB.prepare(s.sql).bind(...s.params)));
  return (await loadActiveRoute(env.DB))!;
}

type Sample = { km: number; routeM: number | null; remainM: number; region: string | null; cursorM: number };
function drive(r: ActiveRoute, file: string): Sample[] {
  const pts = [...gpxRaw[`./fixtures/gpx/${file}`].matchAll(/<trkpt lat="([^"]+)" lon="([^"]+)"/g)];
  let s = initialState();
  return pts.map((m, i) => {
    const fine = snapPrivate({ lat: Number(m[1]), lon: Number(m[2]) });
    const out = step(r, s, { fixTs: T0 + i * 40, fineLat: fine.lat, fineLon: fine.lon, cellLat: 0, cellLon: 0 });
    s = out.state;
    return { km: i, routeM: out.out.routeM, remainM: out.out.remainM, region: out.out.region, cursorM: s.cursorM };
  });
}
const nonDecreasing = (xs: number[]) => xs.every((x, i) => i === 0 || x >= xs[i - 1]);

describe("alternate highway (#38)", () => {
  let hw: ActiveRoute;
  beforeEach(async () => {
    hw = await loadAltRoute("highway");
  });

  // Planned position (km along the plan) of a track fix: the fixtures run due east, so it is
  // the fix's east distance from the start, which the fix index tracks only on straight stretches.
  // Instead of indexing fixes, compare the end of the track and the first fix back on the plan.
  const total = () => routeLength(hw.route);
  const checkParallel = (file: string) => {
    const run = drive(hw, file);
    expect(run.every((x) => x.routeM !== null)).toBe(true); // never off-route
    expect(nonDecreasing(run.map((x) => x.routeM!))).toBe(true);
    for (const x of run) expect(x.remainM).toBeCloseTo(total() - x.routeM!, 3);
    // The track ends 150 km along the plan; left to go there is the on-plan value.
    expect(Math.abs(run[run.length - 1].remainM - (total() - 150_000))).toBeLessThan(2000);
    return run;
  };

  it("case 1: parallel highway ~8 km away never goes off-route; remain right at the rejoin", () => {
    const run = checkParallel("alt-parallel-8km.gpx");
    // Fixes 0..39 are on the plan, so the first fix on the second ramp down, at x = 100 km, ends
    // 6 km later back on the plan at x = 106 km. Find the first fix of the final straight stretch.
    const rejoin = run.find((x, i) => i > 60 && x.routeM! >= 106_000)!;
    expect(Math.abs(rejoin.remainM - (total() - rejoin.routeM!))).toBeLessThan(2000);
    expect(rejoin.routeM!).toBeLessThan(108_500);
  });

  it("case 2: parallel highway ~15 km away, bending to ~20 km, never goes off-route", () => {
    const run = checkParallel("alt-parallel-15km.gpx");
    const rejoin = run.find((x, i) => i > 60 && x.routeM! >= 100_000)!;
    expect(rejoin.routeM!).toBeLessThan(102_500);
  });

  it("case 3: detour ~35 km away is off-route while away, holds the cursor, and rejoins without going backwards", () => {
    const run = drive(hw, "alt-detour-35km.gpx");
    const off = run.filter((x) => x.routeM === null);
    expect(off.length).toBeGreaterThan(20);
    const firstOff = run.indexOf(off[0]);
    const lastOff = run.indexOf(off[off.length - 1]);
    // Off-route is one contiguous stretch.
    expect(lastOff - firstOff + 1).toBe(off.length);
    // Cursor and left-to-go hold for the whole stretch.
    expect(new Set(off.map((x) => x.cursorM)).size).toBe(1);
    expect(new Set(off.map((x) => x.remainM)).size).toBe(1);
    expect(off[0].cursorM).toBe(run[firstOff - 1].cursorM);
    // Progress resumes on the first sample back within 25 km and never goes backwards.
    const resumed = run[lastOff + 1];
    expect(resumed.routeM).not.toBeNull();
    expect(resumed.routeM!).toBeGreaterThanOrEqual(off[0].cursorM);
    expect(nonDecreasing(run.filter((x) => x.routeM !== null).map((x) => x.routeM!))).toBe(true);
    const last = run[run.length - 1];
    expect(Math.abs(last.remainM - (routeLength(hw.route) - 150_000))).toBeLessThan(2000);
  });
});

describe("skipped day trip (#38)", () => {
  it("case 4: leaving base straight for the next stop is right again by the next stop region", async () => {
    const r = await loadAltRoute("day-trip");
    const run = drive(r, "alt-skipped-day-trip.gpx");
    // Correct progress at km k of the track is 80 km (the skipped out-and-back) + k.
    // (Only up to the next stop: the track runs 10 km past it, beyond the end of the route.)
    const upto = run.filter((x) => x.km <= 100);
    const err = upto.map((x) => (x.routeM === null ? null : x.routeM - (80_000 + x.km * 1000)));
    const wrong = upto.filter((_, i) => err[i] === null || Math.abs(err[i]!) > 15_000);
    const lastWrongKm = wrong.length ? wrong[wrong.length - 1].km : -1;
    console.log(`#38 case 4: wrong >15 km for ${wrong.length} fixes, last at track km ${lastWrongKm}; max error ${Math.max(...err.map((e) => Math.abs(e ?? 0))) / 1000} km; profile ${upto.filter((x) => x.km % 5 === 0).map((x) => `${x.km}:${x.region ?? ""}:${x.routeM === null ? "off" : Math.round(x.routeM / 1000)}`).join(" ")}`);
    const nextStop = run.find((x) => x.region === "next-stop")!;
    expect(nextStop.routeM).toBe(r.stops[3].routeM);
    expect(lastWrongKm).toBeLessThan(nextStop.km);
    expect(run[run.length - 1].remainM).toBeLessThan(2000); // past the next stop, at the end of the route
  });
});

describe("weather detour onto a later leg's highway (#42)", () => {
  it("holds progress while away, labels places, never jumps ahead, and lands on C", async () => {
    const r = await loadAltRoute("weather");
    const run = drive(r, "alt-weather-detour.gpx");
    const b = r.stops[1].routeM;
    const c = r.stops[2].routeM;
    const jumps = run.map((x, i) => x.cursorM - (i ? run[i - 1].cursorM : b));
    const maxJump = Math.max(...jumps);
    const onDetour = run.filter((x) => x.km >= 12); // past the ramp off the planned road
    const wrongKm = onDetour.filter((x) => x.cursorM > b + 30_000).length; // fixes with "left to go" wrong
    console.log(`#42 structural: max forward jump ${maxJump / 1000} km; ${wrongKm} fixes (~${Math.round((wrongKm * 40) / 60)} min) with cursor >30 km past B; max cursor ${Math.max(...run.map((x) => x.cursorM)) / 1000} km; B=${b / 1000} C=${c / 1000}`);
    // Off-route while away, with the cursor (and so "left to go") held near B.
    expect(run.some((x) => x.routeM === null)).toBe(true);
    for (const x of onDetour.filter((x) => x.km < 260)) expect(x.cursorM).toBeLessThanOrEqual(b + 30_000);
    expect(maxJump).toBeLessThanOrEqual(100_000); // never past the second stop ahead of the cursor
    // The place on the detour still labels the page.
    expect(run.some((x) => x.region === "hillton")).toBe(true);
    // Arrival in C anchors to C's position.
    const arrival = run.find((x) => x.region === "c")!;
    expect(arrival.routeM).toBe(c);
    expect(run[run.length - 1].cursorM).toBeGreaterThanOrEqual(c);
    expect(run[run.length - 1].cursorM).toBeLessThan(c + 10_000);
  });
});

describe("forward limit is the second stop ahead (#42)", () => {
  const fixAt = async (stopIdx: number) => {
    const r = await loadAltRoute("weather");
    const q = pointAt(r.route, r.stops[stopIdx].routeM);
    const fine = snapPrivate(q);
    const s = { ...initialState(), cursorM: r.stops[1].routeM }; // at B; C and F are ahead
    return { r, out: step(r, s, { fixTs: T0, fineLat: fine.lat, fineLon: fine.lon, cellLat: 0, cellLon: 0 }) };
  };
  it("limit from B is the second stop ahead (F)", async () => {
    const r = await loadAltRoute("weather");
    expect(forwardLimitM(r, r.stops[1].routeM, routeLength(r.route))).toBe(r.stops[3].routeM);
    expect(forwardLimitM(r, r.stops[5].routeM, routeLength(r.route))).toBe(routeLength(r.route)); // one ahead: route end
  });
  it("allows skipping the next stop and arriving at the one after", async () => {
    const { r, out } = await fixAt(3); // F: C skipped
    expect(out.out.region).toBe("f");
    expect(out.state.cursorM).toBe(r.stops[3].routeM);
  });
  it("rejects anchoring to a stop three ahead", async () => {
    const { r, out } = await fixAt(4); // G: C and F skipped
    expect(out.out.region).toBe("g");
    expect(out.state.cursorM).toBe(r.stops[1].routeM);
    expect(out.out.routeM).toBeNull();
  });
});

// ---- Passing back through a stop already left (#120) ----------------------------------
// Invented coordinates: A is the start, B about 220 km north of it, D about 250 km east.

describe("progress never moves back past the last stop reached (#120)", () => {
  type P = [number, number]; // lat, lon
  const A: P = [40, -81];
  const B: P = [42, -81];
  const C: P = [41, -82.5];
  const D: P = [40, -78];

  /** Points every ~0.05 degrees along straight lines through the waypoints. */
  const line = (...way: P[]) =>
    way.slice(1).flatMap((to, i) => {
      const from = way[i];
      const n = Math.ceil(Math.max(Math.abs(to[0] - from[0]), Math.abs(to[1] - from[1])) / 0.05);
      return Array.from({ length: n + (i === way.length - 2 ? 1 : 0) }, (_, k) => ({
        lat: from[0] + ((to[0] - from[0]) * k) / n,
        lon: from[1] + ((to[1] - from[1]) * k) / n,
      }));
    });

  /** A route through the waypoints, with a stop (and a region around it) at each named one. */
  const planned = (way: P[], stops: [string, P][]): ActiveRoute => {
    const coords = line(...way);
    const prepared = prepareRoute(coords);
    return {
      version: 1,
      route: prepared,
      stops: stops.map(([regionId, [lat, lon]], seq) => ({
        seq,
        regionId,
        routeM: prepared.cum[coords.findIndex((q) => Math.hypot(q.lat - lat, q.lon - lon) < 1e-6)],
      })),
      legs: [],
      regions: stops.map(([id, [lat, lon]]) => ({
        id,
        name: id,
        kind: "stop" as const,
        south: lat - 0.1,
        west: lon - 0.13,
        north: lat + 0.1,
        east: lon + 0.13,
      })),
    };
  };

  const run = (r: ActiveRoute, track: { lat: number; lon: number }[]) => {
    let s = initialState();
    return track.map((q, i) => {
      const res = step(r, s, { fixTs: T0 + i * 240, fineLat: q.lat, fineLon: q.lon, cellLat: 0, cellLon: 0 });
      s = res.state;
      return { ...res.out, cursorM: s.cursorM };
    });
  };

  const check = (r: ActiveRoute, out: ReturnType<typeof run>) => {
    const stop = (id: string) => r.stops.find((x) => x.regionId === id)!.routeM;
    const reached = out.findIndex((x) => x.region === "b");
    expect(out[reached].routeM).toBe(stop("b"));
    const after = out.slice(reached);
    expect(after.some((x) => x.region === "a")).toBe(true);
    for (let i = 1; i < after.length; i++) expect(after[i].cursorM).toBeGreaterThanOrEqual(after[i - 1].cursorM);
    const last = out[out.length - 1];
    expect(last.region).toBe("d");
    expect(last.routeM).toBe(stop("d"));
  };

  it("a skipped stop and another road: passing through A does not undo B", () => {
    const r = planned([A, C, B, [42, -78], D], [["a", A], ["c", C], ["b", B], ["d", D]]);
    check(r, run(r, line(A, B, A, D)));
  });

  it("a planned return through A: progress never decreases after B", () => {
    // The return runs ~4 km east of the way out, so the two are told apart.
    const back: P = [40, -80.95];
    const r = planned([A, B, [42, -80.95], back, D], [["a", A], ["b", B], ["d", D]]);
    check(r, run(r, line(A, B, [42, -80.95], back, D)));
  });
});
