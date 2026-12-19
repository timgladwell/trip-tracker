/// <reference types="vite/client" />
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { clearRouteCache, buildRouteStatements, loadActiveRoute, type TripData } from "../worker/route";
import { routeLength } from "../worker/geo";
import { handleRoute, handleState } from "../worker/public";
import { rebuildSummaries } from "../worker/recompute";
import type { Env } from "../worker/index";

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

const NOW_S = Math.floor(Date.now() / 1000);
const NOW_MS = NOW_S * 1000;
const DELAY = 3600;
const testEnv = { ...env, DELAY_SECONDS: String(DELAY) } as Env;
const req = (path: string) => new Request(`http://x${path}`);
// These tests insert straight into `points`, so build the summaries /state reads first.
const getState = async () => {
  await rebuildSummaries(env.DB);
  return (await handleState(req("/state"), testEnv, null, NOW_MS)).text();
};
const getRoute = () => handleRoute(req("/route"), testEnv, null);

type Pt = {
  ts: number;
  lat: number;
  lon: number;
  driven?: number;
  region?: string | null;
  routeM?: number | null;
  remain?: number | null;
};
let nextId = 1;
async function insert(p: Pt, fine = { lat: 40.005, lon: -81.0065 }) {
  const id = nextId++;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO fine_points (id, fix_ts, fine_lat, fine_lon, motion) VALUES (?,?,?,?,?)").bind(
      id, p.ts, fine.lat, fine.lon, "driving",
    ),
    env.DB.prepare(
      "INSERT INTO points (id, fix_ts, cell_lat, cell_lon, driven_m, route_version, region, route_m, remain_m) VALUES (?,?,?,?,?,?,?,?,?)",
    ).bind(id, p.ts, p.lat, p.lon, p.driven ?? 0, 1, p.region ?? null, p.routeM === undefined ? 0 : p.routeM, p.remain ?? null),
  ]);
}

async function loadRoute() {
  const stmts = buildRouteStatements(fixture(), 1, 1000);
  await env.DB.batch(stmts.map((s) => env.DB.prepare(s.sql).bind(...s.params)));
  const a = (await loadActiveRoute(env.DB))!;
  return { a, total: routeLength(a.route) };
}

beforeEach(async () => {
  clearRouteCache();
  nextId = 1;
  for (const t of ["state", "trail_cells", "region_visits", "points", "fine_points", "route_legs", "stops", "regions", "route_versions"]) {
    await env.DB.exec(`DELETE FROM ${t}`);
  }
});

describe("GET /state", () => {
  it("is empty-safe with no data", async () => {
    const b = JSON.parse(await getState());
    expect(b.latest).toBeNull();
    expect(b.drivenM).toBe(0);
    expect(b.remainM).toBeNull();
    expect(b.totalM).toBeNull();
    expect(b.between).toBeNull();
    expect(b.visited).toEqual([]);
    expect(b.trail).toEqual([]);
    expect(b.delaySeconds).toBe(DELAY);
  });

  it("never includes rows newer than the delay", async () => {
    await insert({ ts: NOW_S - DELAY - 600, lat: 40.05, lon: -81.065, driven: 100 });
    await insert({ ts: NOW_S - DELAY + 1, lat: 41.05, lon: -80.065, driven: 99999 });
    await insert({ ts: NOW_S - 10, lat: 42.05, lon: -79.065, driven: 88888 });
    const b = JSON.parse(await getState());
    expect(b.trail).toEqual([[40.05, -81.065]]);
    expect(b.drivenM).toBe(100);
    expect(b.latest.cell).toEqual([40.05, -81.065]);
    const text = JSON.stringify(b);
    expect(text).not.toContain("99999");
    expect(text).not.toContain("41.05");
  });

  it("includes a row exactly at the cutoff", async () => {
    await insert({ ts: NOW_S - DELAY, lat: 40.05, lon: -81.065 });
    expect(JSON.parse(await getState()).trail).toHaveLength(1);
  });

  it("dedups consecutive trail cells but keeps revisits", async () => {
    const t = NOW_S - DELAY - 1000;
    await insert({ ts: t, lat: 40.05, lon: -81.065 });
    await insert({ ts: t + 10, lat: 40.05, lon: -81.065 });
    await insert({ ts: t + 20, lat: 40.15, lon: -81.065 });
    await insert({ ts: t + 30, lat: 40.05, lon: -81.065 });
    expect(JSON.parse(await getState()).trail).toEqual([
      [40.05, -81.065],
      [40.15, -81.065],
      [40.05, -81.065],
    ]);
  });

  it("derives between, visited, region and offRoute from the active route", async () => {
    const { a, total } = await loadRoute();
    const base = a.stops[1].routeM;
    const t = NOW_S - DELAY - 1000;
    await insert({ ts: t, lat: 40.65, lon: -81.9, region: "home", routeM: 0, remain: total, driven: 0 });
    await insert({ ts: t + 10, lat: 41.45, lon: -81.0, region: "base-a", routeM: base, remain: total - base, driven: 5000 });
    await insert({ ts: t + 20, lat: 41.45, lon: -81.0, region: "base-a", routeM: base, remain: total - base, driven: 6000 });
    // Past base-a, heading to base-b, flagged off-route, in no region.
    const mid = base + 1000;
    await insert({ ts: t + 30, lat: 41.65, lon: -80.9, region: null, routeM: null, remain: total - mid, driven: 7000 });
    const b = JSON.parse(await getState());
    expect(b.totalM).toBeCloseTo(total, 3);
    expect(b.remainM).toBeCloseTo(total - mid, 3);
    expect(b.drivenM).toBe(7000);
    expect(b.latest.region).toBeNull();
    expect(b.latest.offRoute).toBe(true);
    expect(b.between).toEqual({ behind: "Base A", ahead: "Base B" });
    expect(b.visited).toEqual([
      { id: "home", name: "Home", kind: "stop" },
      { id: "base-a", name: "Base A", kind: "stop" },
    ]);
  });

  it("reports the region and on-route for the latest row", async () => {
    const { total } = await loadRoute();
    await insert({ ts: NOW_S - DELAY - 5, lat: 40.65, lon: -81.9, region: "home", routeM: 0, remain: total });
    const b = JSON.parse(await getState());
    expect(b.latest.region).toEqual({ id: "home", name: "Home", kind: "stop" });
    expect(b.latest.offRoute).toBe(false);
    expect(b.between).toEqual({ behind: "Home", ahead: "Base A" });
  });

  it("canary: fine_points data never appears in either response", async () => {
    await loadRoute();
    await insert({ ts: NOW_S - DELAY - 5, lat: 40.05, lon: -81.065 }, { lat: 43.123456, lon: -79.654321 });
    const state = await getState();
    const route = await (await getRoute()).text();
    for (const body of [state, route]) {
      expect(body).not.toContain("43.123456");
      expect(body).not.toContain("79.654321");
      expect(body).not.toContain("fine");
    }
  });
});

describe("GET /state read bound (#31)", () => {
  it("reads under 1,000 rows with 20,000 points", async () => {
    const N = 20_000;
    const t0 = NOW_S - DELAY - N * 20;
    // 40 cells, 500 consecutive points each: a long trail with few runs.
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < N; i++) {
      const cell = Math.floor(i / 500);
      stmts.push(
        env.DB.prepare("INSERT INTO fine_points (id, fix_ts, fine_lat, fine_lon, motion) VALUES (?,?,?,?,?)").bind(i + 1, t0 + i * 20, 40, -81, "driving"),
        env.DB.prepare("INSERT INTO points (id, fix_ts, cell_lat, cell_lon, driven_m) VALUES (?,?,?,?,?)").bind(i + 1, t0 + i * 20, 40.05 + cell * 0.1, -81.065, i),
      );
      if (stmts.length >= 500) await env.DB.batch(stmts.splice(0));
    }
    if (stmts.length) await env.DB.batch(stmts);
    await rebuildSummaries(env.DB);
    const stats = { rowsRead: 0 };
    const b = (await (await handleState(req("/state"), testEnv, null, NOW_MS, stats)).json()) as any;
    console.log("rows_read for /state with 20,000 points:", stats.rowsRead);
    expect(b.trail).toHaveLength(40);
    expect(b.drivenM).toBe(N - 1);
    expect(stats.rowsRead).toBeLessThan(1000);
  }, 120_000);
});

describe("GET /route", () => {
  it("404s without an active route", async () => {
    const r = await getRoute();
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "no active route" });
  });

  it("serves version, stops and a simplified line with endpoints kept", async () => {
    const { a, total } = await loadRoute();
    const r = await getRoute();
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("public, max-age=300");
    expect(r.headers.get("etag")).toBe('"1"');
    const b = (await r.json()) as any;
    expect(b.version).toBe(1);
    expect(b.totalM).toBeCloseTo(total, 3);
    expect(b.stops.map((s: any) => [s.seq, s.id, s.name])).toEqual([
      [0, "home", "Home"],
      [1, "base-a", "Base A"],
      [2, "base-b", "Base B"],
      [3, "base-a", "Base A"],
    ]);
    expect(b.stops[1].routeM).toBeCloseTo(a.stops[1].routeM, 3);
    const first = a.route.coords[0];
    const last = a.route.coords[a.route.coords.length - 1];
    expect(b.line[0]).toEqual([first.lat, first.lon]);
    expect(b.line[b.line.length - 1]).toEqual([last.lat, last.lon]);
    expect(b.line.length).toBeLessThan(a.route.coords.length);
  });
});

describe("GET /route legs (#107)", () => {
  it("lists each leg's day-trip destinations with names; none for an old route version", async () => {
    const td = fixture();
    td.route.legs[2] = { file: "03-base-b-base-a.geojson", via: ["stop-c"] };
    await env.DB.batch(buildRouteStatements(td, 1, 1001).map((s) => env.DB.prepare(s.sql).bind(...s.params)));
    const b = (await (await getRoute()).json()) as any;
    expect(b.legs).toEqual([
      { seq: 0, via: [] },
      { seq: 1, via: [] },
      { seq: 2, via: [{ id: "stop-c", name: "Stop C" }] },
    ]);
    // Leg `seq` runs from stops[seq] to stops[seq + 1].
    expect(b.stops[2].name).toBe("Base B");
    expect(b.stops[3].name).toBe("Base A");

    await env.DB.exec("UPDATE route_legs SET via = NULL");
    clearRouteCache();
    const old = (await (await getRoute()).json()) as any;
    expect(old.legs.map((l: any) => l.via)).toEqual([[], [], []]);
  });
});

describe("caching", () => {
  it("/state sets Cache-Control", async () => {
    const r = await handleState(req("/state"), testEnv, null, NOW_MS);
    expect(r.headers.get("cache-control")).toBe("public, max-age=300");
  });
});

describe("GET /state build (#78)", () => {
  const SHA = "a".repeat(40);
  const stateWith = async (e: Partial<Env>) =>
    (await (await handleState(req("/state"), { ...testEnv, ...e } as Env, null, NOW_MS)).json()) as any;

  it("exposes the commit, version id and deploy time", async () => {
    const b = await stateWith({
      GIT_SHA: SHA,
      CF_VERSION_METADATA: { id: "v-1", tag: "", timestamp: "2026-12-18T10:00:00.000Z" },
    });
    expect(b.build).toEqual({ sha: SHA, versionId: "v-1", deployedAt: "2026-12-18T10:00:00.000Z" });
  });

  it("has null fields when unset, as locally", async () => {
    const b = await stateWith({ GIT_SHA: undefined, CF_VERSION_METADATA: undefined });
    expect(b.build).toEqual({ sha: null, versionId: null, deployedAt: null });
  });
});
