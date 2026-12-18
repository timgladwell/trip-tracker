import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handlePing, parseTimestamp } from "../worker/ingest";

const T0 = Date.parse("2026-01-01T12:00:00Z") / 1000;
const iso = (s: number) => new Date(s * 1000).toISOString().replace(".000", "");

type P = { lat: number; lon: number; ts: number | string; acc?: number; motion?: string[] };
const feat = (p: P) => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [p.lon, p.lat] },
  properties: {
    timestamp: typeof p.ts === "number" ? iso(p.ts) : p.ts,
    horizontal_accuracy: p.acc ?? 10,
    motion: p.motion ?? ["driving"],
  },
});
const req = (body: unknown, token: string | null = "test-token") =>
  new Request("http://x/ping", {
    method: "POST",
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const post = (pts: P[]) => handlePing(req({ locations: pts.map(feat) }), env);
const count = async (t: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;
const odo = async () => {
  const r = await env.DB.prepare("SELECT value FROM state WHERE key='odometer_m'").first<{ value: string }>();
  return r ? Number(JSON.parse(r.value)) : 0;
};
// 0.01 deg lat is ~1112 m; 0.0045 deg is ~500 m. Fixes stay on a straight north line.
const line = (i: number, stepDeg = 0.0045): P => ({ lat: 40.0 + i * stepDeg + 0.0003, lon: -81.0 + 0.0007, ts: T0 + i * 60 });

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM points"),
    env.DB.prepare("DELETE FROM fine_points"),
    env.DB.prepare("DELETE FROM state"),
    env.DB.prepare("DELETE FROM trail_cells"),
    env.DB.prepare("DELETE FROM region_visits"),
  ]);
});

describe("auth and validation", () => {
  it("rejects missing, wrong and unconfigured tokens", async () => {
    for (const t of [null, "nope"]) {
      const res = await handlePing(req({ locations: [] }, t), env);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    const res = await handlePing(req({ locations: [] }, "undefined"), { ...env, INGEST_TOKEN: undefined });
    expect(res.status).toBe(401);
  });

  it("400s on malformed JSON and missing locations", async () => {
    expect((await handlePing(req("{nope"), env)).status).toBe(400);
    expect((await handlePing(req({ foo: 1 }), env)).status).toBe(400);
    expect((await handlePing(req({ locations: "x" }), env)).status).toBe(400);
  });

  it("skips invalid features without failing", async () => {
    const res = await handlePing(
      req({ locations: [{ foo: 1 }, null, feat({ lat: 40.5, lon: -81.5, ts: "garbage" }), feat(line(0))] }),
      env,
    );
    expect(await res.json()).toEqual({ result: "ok" });
    expect(await count("fine_points")).toBe(1);
  });

  it("drops fixes with accuracy over 500 m", async () => {
    await post([{ ...line(0), acc: 501 }, { ...line(1), acc: 500 }]);
    expect(await count("fine_points")).toBe(1);
  });
});

describe("storage", () => {
  it("stores 10 points on the grids and never the raw values", async () => {
    const pts = Array.from({ length: 10 }, (_, i) => ({
      lat: 40.123456 + i * 0.00123, lon: -81.654321 + i * 0.00111, ts: T0 + i * 10,
    }));
    const res = await post(pts);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "ok" });
    const { results } = await env.DB.prepare(
      "SELECT f.fine_lat, f.fine_lon, p.cell_lat, p.cell_lon, p.route_m, p.region FROM fine_points f JOIN points p ON p.id = f.id",
    ).all<any>();
    expect(results).toHaveLength(10);
    const on = (v: number, d: number) => Math.abs(v / d - 0.5 - Math.round(v / d - 0.5)) < 1e-6;
    for (const r of results) {
      expect(on(r.fine_lat, 0.01) && on(r.fine_lon, 0.013)).toBe(true);
      expect(on(r.cell_lat, 0.1) && on(r.cell_lon, 0.13)).toBe(true);
      expect(r.route_m).toBeNull();
      expect(r.region).toBeNull();
    }
    const dump = JSON.stringify(
      [(await env.DB.prepare("SELECT * FROM fine_points").all()).results,
       (await env.DB.prepare("SELECT * FROM points").all()).results,
       (await env.DB.prepare("SELECT * FROM state").all()).results],
    );
    for (const p of pts) {
      expect(dump).not.toContain(String(p.lat));
      expect(dump).not.toContain(String(p.lon));
    }
  });

  it("stores motion: stationary only when not driving", async () => {
    await post([
      { ...line(0), motion: ["stationary"] },
      { ...line(1), motion: ["driving", "stationary"] },
      { ...line(2), motion: ["walking"] },
      { ...line(3), motion: [] },
    ]);
    const { results } = await env.DB.prepare("SELECT motion FROM fine_points ORDER BY fix_ts").all<any>();
    expect(results.map((r) => r.motion)).toEqual(["stationary", "driving", "walking", null]);
  });

  it("is idempotent when a batch is re-sent", async () => {
    const pts = Array.from({ length: 5 }, (_, i) => line(i, 0.02));
    await post(pts);
    const o = await odo();
    const res = await post(pts);
    expect(await res.json()).toEqual({ result: "ok" });
    expect(await count("fine_points")).toBe(5);
    expect(await count("points")).toBe(5);
    expect(await odo()).toBe(o);
  });
});

describe("odometer", () => {
  it("counts only steps of at least 2 km along a straight line", async () => {
    // 500 m apart (8 km total), snapped to a 1 km grid: steps count only once >= 2 km,
    // so the total is a multiple of ~2-3 km steps, below the true length
    await post(Array.from({ length: 17 }, (_, i) => line(i)));
    const o = await odo();
    expect(o).toBeGreaterThan(5000);
    expect(o).toBeLessThanOrEqual(8200);
    const { results } = await env.DB.prepare("SELECT driven_m FROM points ORDER BY fix_ts").all<any>();
    expect(results[results.length - 1].driven_m).toBe(o);
    expect(results[0].driven_m).toBe(0);
  });

  it("ignores stationary points", async () => {
    await post([line(0), { ...line(10), motion: ["stationary"] }, { ...line(20), motion: ["stationary"] }]);
    expect(await odo()).toBe(0);
  });

  it("stores a late point without touching the odometer", async () => {
    await post([line(0), line(10), line(20)]);
    const o = await odo();
    expect(o).toBeGreaterThan(0);
    await post([{ ...line(30), ts: T0 + 5 }]);
    expect(await count("fine_points")).toBe(4);
    expect(await odo()).toBe(o);
  });
});

describe("timestamps", () => {
  it("parses -0700, Z and +05:30", () => {
    const base = Date.parse("2015-10-01T15:00:00Z") / 1000;
    expect(parseTimestamp("2015-10-01T08:00:00-0700")).toBe(base);
    expect(parseTimestamp("2015-10-01T15:00:00Z")).toBe(base);
    expect(parseTimestamp("2015-10-01T20:30:00+05:30")).toBe(base);
    expect(parseTimestamp("2015-10-01T08:00:00-07:00")).toBe(base);
    expect(parseTimestamp("nonsense")).toBeNull();
  });
});

describe("performance", () => {
  it("handles a 200-point batch quickly", async () => {
    const pts = Array.from({ length: 200 }, (_, i) => line(i, 0.003));
    const r = req({ locations: pts.map(feat) });
    const t = performance.now();
    const res = await handlePing(r, env);
    const ms = performance.now() - t;
    console.log(`200-point handlePing: ${ms.toFixed(1)} ms`);
    expect(res.status).toBe(200);
    expect(await count("points")).toBe(200);
    // Wall time of local workerd + SQLite, not Workers CPU time, so it varies
    // with the machine (16 ms on the build workspace, 76 ms on a GitHub runner).
    // A generous ceiling only catches gross regressions; the 10 ms CPU limit is
    // measured on the dev Worker (#14).
    expect(ms).toBeLessThan(500);
  });
});

describe("trail summaries", () => {
  const runs = async () =>
    (await env.DB.prepare("SELECT first_ts, last_ts, cell_lat, cell_lon FROM trail_cells ORDER BY id").all()).results;
  const cellA = { lat: 40.05, lon: -81.0 };
  const cellB = { lat: 40.25, lon: -81.0 };

  it("keeps one row per run of identical cells, across batches", async () => {
    const at = (c: { lat: number; lon: number }, i: number): P => ({ ...c, ts: T0 + i * 60 });
    await post([at(cellA, 0), at(cellA, 1), at(cellB, 2)]);
    await post([at(cellB, 3), at(cellA, 4)]);
    const r = (await runs()) as { first_ts: number; last_ts: number; cell_lat: number }[];
    expect(r.map((x) => [x.first_ts - T0, x.last_ts - T0])).toEqual([
      [0, 60],
      [120, 180],
      [240, 240],
    ]);
    expect(r.map((x) => x.cell_lat)).toEqual([r[0].cell_lat, r[1].cell_lat, r[0].cell_lat]);
    expect(r[0].cell_lat).not.toBe(r[1].cell_lat);
  });

  it("a late point leaves recompute to rebuild the summaries", async () => {
    await post([line(0), line(5)]);
    const before = await runs();
    await post([line(2)]);
    expect((await env.DB.prepare("SELECT value FROM state WHERE key='recompute_needed'").first())?.value).toBe("true");
    expect(await runs()).toEqual(before);
  });
});
