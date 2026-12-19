import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PAGE_ASSETS, planViewers, runViewers, summarize } from "../../scripts/sim-viewers-lib.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/sim-viewers.mjs", import.meta.url));
const HOUR = 3600000;
const NONE = { tabs: { count: 0 }, reloaders: { count: 0 }, newcomers: { everyS: 0 }, stress: { count: 0 } };

describe("planViewers", () => {
  it("is deterministic for a seed and differs between seeds", () => {
    expect(planViewers({}, HOUR, 7)).toEqual(planViewers({}, HOUR, 7));
    expect(planViewers({}, HOUR, 7)).not.toEqual(planViewers({}, HOUR, 8));
  });

  it("is sorted by time and stays inside the run", () => {
    const p = planViewers({}, HOUR, 1);
    p.forEach((r, i) => i > 0 && expect(r.atMs).toBeGreaterThanOrEqual(p[i - 1].atMs));
    expect(p[0].atMs).toBeGreaterThanOrEqual(0);
    expect(p[p.length - 1].atMs).toBeLessThan(HOUR + 2000);
  });

  it("puts open tabs on the 5-minute timer from random starts, /state only", () => {
    const p = planViewers({ ...NONE, tabs: { count: 6 } }, HOUR, 3);
    expect(p.every((r) => r.path === "/state" && r.profile === "tabs")).toBe(true);
    for (let n = 1; n <= 6; n++) {
      const mine = p.filter((r) => r.viewer === `tabs-${n}`).map((r) => r.atMs);
      expect(mine).toHaveLength(12);
      expect(mine[0]).toBeLessThan(300000);
      mine.forEach((t, i) => i > 0 && expect(t - mine[i - 1]).toBe(300000));
    }
    const starts = new Set(p.filter((r) => r.atMs < 300000).map((r) => r.atMs));
    expect(starts.size).toBeGreaterThan(1);
  });

  it("makes reloaders do full page loads two to ten minutes apart", () => {
    const p = planViewers({ ...NONE, reloaders: { count: 2 } }, 2 * HOUR, 5);
    const loads = p.filter((r) => r.viewer === "reloaders-1" && r.path === "/");
    expect(loads.length).toBeGreaterThan(2 * 60 / 10 - 1);
    expect(loads.length).toBeLessThan(2 * 60 / 2 + 1);
    loads.forEach((l, i) => i > 0 && expect(l.atMs - loads[i - 1].atMs).toBeGreaterThanOrEqual(120000));
    loads.forEach((l, i) => i > 0 && expect(l.atMs - loads[i - 1].atMs).toBeLessThanOrEqual(600000));
    const one = p.filter((r) => r.viewer === "reloaders-1" && r.atMs >= loads[0].atMs && r.atMs < loads[0].atMs + 2000).map((r) => r.path);
    expect(one.sort()).toEqual(["/", ...PAGE_ASSETS, "/route", "/state"].sort());
  });

  it("brings newcomers about every everyS, each a new viewer loading the page once", () => {
    const p = planViewers({ ...NONE, newcomers: { everyS: 180 } }, 10 * HOUR, 2);
    const ids = new Set(p.map((r) => r.viewer));
    expect(ids.size).toBeGreaterThan(150); // about 200 expected
    expect(ids.size).toBeLessThan(250);
    expect(p.filter((r) => r.viewer === "newcomers-1" && r.path === "/")).toHaveLength(1);
  });

  it("has a stress profile that is off by default", () => {
    expect(planViewers({}, HOUR, 1).some((r) => r.profile === "stress")).toBe(false);
    const p = planViewers({ ...NONE, stress: { count: 2 } }, 10 * 60000, 1);
    expect(p.filter((r) => r.viewer === "stress-1")).toHaveLength(10);
  });

  it("rejects bad options", () => {
    expect(() => planViewers({}, 0, 1)).toThrow(/durationMs/);
    expect(() => planViewers({ tabs: { intervalS: 0 } }, HOUR, 1)).toThrow(/intervalS/);
    expect(() => planViewers({ reloaders: { minS: 50, maxS: 10 } }, HOUR, 1)).toThrow(/maxS/);
  });
});

describe("runViewers", () => {
  const plan = planViewers({ ...NONE, tabs: { count: 3, intervalS: 60 } }, 180000, 1);

  const harness = (fetchOne: (p: string) => Promise<any>, concurrency = 20) => {
    let clock = 0;
    const records: any[] = [];
    return {
      records,
      run: () =>
        runViewers(plan, {
          fetchOne,
          sleep: async (ms: number) => { clock += ms; },
          now: () => clock,
          record: (e) => { records.push(e); },
          startMs: 0,
          concurrency,
        }),
    };
  };

  it("records every request with status, cache headers and timing", async () => {
    const h = harness(async () => ({ status: 200, cfCacheStatus: "HIT", age: 12 }));
    const entries = await h.run();
    expect(entries).toHaveLength(plan.length);
    expect(h.records).toHaveLength(plan.length);
    expect(entries[0]).toMatchObject({ profile: "tabs", path: "/state", status: 200, cfCacheStatus: "HIT", age: 12 });
  });

  it("logs a network error as status 0 and carries on", async () => {
    const h = harness(async () => { throw new Error("down"); });
    const entries = await h.run();
    expect(entries.every((e) => e.status === 0 && e.error === "down")).toBe(true);
  });

  it("never has more than `concurrency` requests in flight", async () => {
    let live = 0;
    let peak = 0;
    const h = harness(async () => {
      peak = Math.max(peak, ++live);
      await new Promise((r) => setTimeout(r, 1));
      live--;
      return { status: 200 };
    }, 2);
    await h.run();
    expect(peak).toBeLessThanOrEqual(2);
  });
});

describe("summarize", () => {
  const e = (o: object) => ({ t: "t", viewer: "tabs-1", profile: "tabs", path: "/state", status: 200, ms: 10, cfCacheStatus: null, age: null, lateMs: 0, ...o });

  it("counts per viewer-hour, the /state hit rate, percentiles and errors", () => {
    const entries = [
      e({ ms: 10, cfCacheStatus: "HIT" }),
      e({ ms: 20, cfCacheStatus: "MISS" }),
      e({ ms: 30, cfCacheStatus: "HIT" }),
      e({ ms: 40, cfCacheStatus: "HIT", viewer: "tabs-2" }),
      e({ profile: "newcomers", viewer: "newcomers-1", path: "/", ms: 5 }),
      e({ profile: "newcomers", viewer: "newcomers-1", path: "/app.js", status: 500, ms: 7 }),
    ];
    const s = summarize(entries, HOUR / 2);
    expect(s.byProfile.tabs).toMatchObject({ viewers: 2, requests: 4, workerRequests: 4, requestsPerViewerHour: 4 });
    expect(s.byProfile.newcomers).toMatchObject({ viewers: 1, requests: 2, workerRequests: 0, requestsPerViewerHour: 4 });
    expect(s.state.hitRate).toBe(0.75);
    expect(s.latencyMs["/state"]).toMatchObject({ n: 4, p50: 20, p95: 40, p99: 40 });
    expect(s.errors.count).toBe(1);
  });

  it("reports no hit rate when no response carries cf-cache-status", () => {
    expect(summarize([e({})], HOUR).state.hitRate).toBeNull();
  });
});

describe("sim-viewers.mjs", () => {
  const run = (...args: string[]) =>
    new Promise<string>((resolve, reject) => execFile("node", [SCRIPT, ...args], (err, so, se) => (err ? reject(new Error(se)) : resolve(so))));

  it("prints the plan on --dry-run and sends nothing", async () => {
    expect(await run("--dry-run", "--minutes", "10")).toMatch(/requests from \d+ viewers over 10 min/);
  });

  it("refuses a remote URL without --allow-remote", async () => {
    await expect(run("--dry-run", "--url", "https://x.workers.dev")).rejects.toThrow(/approved gate/);
  });
});
