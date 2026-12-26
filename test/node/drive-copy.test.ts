import { describe, expect, it } from "vitest";
import {
  buildReplaceSql,
  compareFingerprints,
  estimateWrites,
  fingerprintSql,
  MAX_STATEMENT_BYTES,
  MAX_WRITES,
  selectSql,
  type D1Result,
} from "../../scripts/drive-copy-lib.mjs";

const ok = (results: Record<string, unknown>[]): D1Result => ({ success: true, results });
const fine = (id: number, motion: string | null = "driving") => ({
  id, fix_ts: 1000 + id, fine_lat: 40.005, fine_lon: -80.9935, motion,
});
const point = (id: number) => ({
  id, fix_ts: 1000 + id, cell_lat: 40.05, cell_lon: -80.995, driven_m: 0,
  route_version: null, region: null, route_m: null, remain_m: null,
});
const drive = (n: number, over: Record<number, D1Result> = {}) => {
  const ids = Array.from({ length: n }, (_, i) => i + 1);
  const results = [
    ok(ids.map((i) => fine(i))),
    ok(ids.map(point)),
    ok([{ id: 1, first_ts: 1001, last_ts: 1002, cell_lat: 40.05, cell_lon: -80.995 }]),
    ok([{ region: "base-a", first_ts: 1001 }]),
    ok([{ key: "odometer_m", value: "0" }]),
  ];
  for (const [i, r] of Object.entries(over)) results[Number(i)] = r;
  return results;
};

describe("selectSql", () => {
  it("is five SELECTs, cut off at the given time", () => {
    const parts = selectSql(5000).split("; ");
    expect(parts.map((p) => /FROM (\w+)/.exec(p)![1])).toEqual([
      "fine_points", "points", "trail_cells", "region_visits", "state",
    ]);
    expect(parts[2]).toContain("MIN(last_ts, 5000) AS last_ts");
    expect(parts.slice(0, 4).every((p) => p.includes("<= 5000"))).toBe(true);
  });

  it("rejects a cutoff that is not an integer", () => {
    for (const bad of [1.5, NaN, -1, "5000; DROP TABLE state" as unknown as number]) {
      expect(() => selectSql(bad)).toThrow(/integer/);
    }
  });
});

describe("estimateWrites", () => {
  const devRows = { fine_points: 0, points: 0, trail_cells: 0, region_visits: 0, state: 0 };

  it("counts 6 a copied fix and 2 a deleted dev row", () => {
    expect(estimateWrites({ prodFixes: 10, devRows })).toBe(60);
    expect(estimateWrites({ prodFixes: 10, devRows: { fine_points: 1, points: 2, trail_cells: 3, region_visits: 4, state: 5 } }))
      .toBe(90);
  });

  it("reaches the cap between these two fix counts", () => {
    expect(estimateWrites({ prodFixes: 8333, devRows: { ...devRows, state: 1 } })).toBe(MAX_WRITES);
    expect(estimateWrites({ prodFixes: 8334, devRows })).toBeGreaterThan(MAX_WRITES);
  });

  it("rejects a missing count", () => {
    expect(() => estimateWrites({ prodFixes: 1, devRows: { fine_points: 0 } })).toThrow(/integer/);
  });
});

describe("buildReplaceSql", () => {
  it("deletes, then inserts fine_points before points", () => {
    const { sql, counts } = buildReplaceSql(drive(2));
    const lines = sql.trim().split("\n").map((l) => /^(DELETE FROM|INSERT INTO) (\w+)/.exec(l)!.slice(1).join(" "));
    expect(lines).toEqual([
      ...["points", "fine_points", "trail_cells", "region_visits", "state"].map((t) => `DELETE FROM ${t}`),
      ...["fine_points", "points", "trail_cells", "region_visits", "state"].map((t) => `INSERT INTO ${t}`),
    ]);
    expect(counts).toEqual({ fine_points: 2, points: 2, trail_cells: 1, region_visits: 1, state: 1 });
  });

  it("escapes quotes and writes NULL", () => {
    const { sql } = buildReplaceSql(
      drive(1, { 0: ok([fine(1, null)]), 4: ok([{ key: "derive", value: `{"a":"it's; ?"}` }]) }),
    );
    expect(sql).toContain("-80.9935,NULL)");
    expect(sql).toContain(`('derive','{"a":"it''s; ?"}')`);
  });

  it("keeps every statement under the byte limit and loses no row", () => {
    const n = 4000;
    const motion = "é".repeat(20); // two bytes each, so characters and bytes differ
    const { sql } = buildReplaceSql(drive(n, { 0: ok(Array.from({ length: n }, (_, i) => fine(i + 1, motion))) }));
    const lines = sql.trim().split("\n");
    expect(Math.max(...lines.map((l) => Buffer.byteLength(l)))).toBeLessThanOrEqual(MAX_STATEMENT_BYTES);
    const inserted = lines.filter((l) => l.startsWith("INSERT INTO fine_points"));
    expect(inserted.length).toBeGreaterThan(1);
    expect(inserted.join("").split(motion).length - 1).toBe(n);
  });

  it("rejects a wrong number of results, a failed one, or an empty drive", () => {
    expect(() => buildReplaceSql(drive(1).slice(1))).toThrow(/expected 5/);
    expect(() => buildReplaceSql(drive(1, { 3: { success: false, results: [] } }))).toThrow(/successful/);
    expect(() => buildReplaceSql(drive(1, { 0: ok([]) }))).toThrow(/empty/);
    expect(() => buildReplaceSql(drive(1, { 1: ok([]) }))).toThrow(/empty/);
  });
});

describe("fingerprints", () => {
  const out = (over: Record<string, number> = {}) => [
    ok([{ fine_n: 3, fine_ts: 6, fine_lat: 1.5, fine_lon: -2.5, points_n: 3, points_driven: 9, trail_n: 1, visits_n: 1, ...over }]),
  ];

  it("fails on fine_points or points, only warns on the summaries", () => {
    expect(compareFingerprints(out(), out())).toEqual({ fixes: 3, failed: [], warned: [] });
    expect(compareFingerprints(out(), out({ fine_lat: 1.6, points_driven: 8 })).failed).toEqual(["fine_points", "points"]);
    expect(compareFingerprints(out(), out({ trail_n: 2, visits_n: 0 }))).toEqual({
      fixes: 3, failed: [], warned: ["trail_cells", "region_visits"],
    });
  });

  it("only takes integers into the SQL", () => {
    expect(fingerprintSql(0, 0)).toContain("id <= 0");
    expect(() => fingerprintSql(NaN, 0)).toThrow(/integer/);
  });
});
