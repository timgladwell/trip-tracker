import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { haversineM } from "../../scripts/replay-lib.mjs";
import { loadLeg, planDrive, runDrive } from "../../scripts/sim-drive-lib.mjs";

const SAMPLE = fileURLToPath(new URL("../fixtures/sample-trip", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../../scripts/sim-drive.mjs", import.meta.url));
const START = Date.parse("2026-12-20T09:00:00Z");

// Straight line due north, 100 km long.
const line: [number, number][] = [[-81, 40], [-81, 40.9]];

describe("planDrive", () => {
  it("spaces fixes by fixEverySec and moves at the given speed", async () => {
    const coords = await loadLeg(SAMPLE, 1);
    const p = planDrive(coords, { speedKmh: 90, fixEverySec: 30, minutes: 5, offlineForMin: 0 }, START);
    expect(p.endReason).toBe("minutes");
    expect(p.fixes).toHaveLength(11); // t = 0..300
    p.fixes.forEach((f, i) => {
      expect(f.t).toBe(i * 30);
      expect(f.ms).toBe(START + i * 30000);
    });
    const d = haversineM(p.fixes[0], p.fixes[1]);
    expect(d).toBeGreaterThan(0.9 * 750); // 90 km/h * 30 s = 750 m (leg bends)
    expect(d).toBeLessThanOrEqual(751);
    expect(p.fixes[0].lon).toBeCloseTo(coords[0][0], 6);
  });

  it("sends every sendEverySec, two fixes per batch after the first", () => {
    const p = planDrive(line, { minutes: 5, offlineForMin: 0 }, START);
    expect(p.batches.map((b) => b.atS)).toEqual([60, 120, 180, 240, 300]);
    expect(p.batches.slice(1).every((b) => b.to - b.from === 2)).toBe(true);
    expect(p.batches[0]).toEqual({ atS: 60, from: 0, to: 3 }); // fix at t=0, 30 and 60
  });

  it("holds the whole queue through the offline window and sends it in one batch", () => {
    const p = planDrive(line, { minutes: 30, offlineAtMin: 10, offlineForMin: 5 }, START);
    const times = p.batches.map((b) => b.atS);
    expect(times.some((t) => t > 600 && t < 900)).toBe(false); // nothing inside [600, 900)
    const big = p.batches.find((b) => b.atS === 900)!;
    expect(big).toBeDefined();
    // fixes t=570..900 are all in it: 570, 600, ..., 900
    expect(p.fixes[big.from].t).toBe(570);
    expect(p.fixes[big.to - 1].t).toBe(900);
    expect(big.to - big.from).toBe(12);
    // every fix is sent exactly once, in order
    expect(p.batches[0].from).toBe(0);
    p.batches.forEach((b, i) => i > 0 && expect(b.from).toBe(p.batches[i - 1].to));
    expect(p.batches[p.batches.length - 1].to).toBe(p.fixes.length);
  });

  it("stops at the end of the leg and flushes what is left", () => {
    // ~100 km at 90 km/h: ends after about 66.7 min; ask for 120.
    const p = planDrive(line, { minutes: 120, offlineForMin: 0 }, START);
    expect(p.endReason).toBe("leg-end");
    expect(p.legKm).toBeGreaterThan(99);
    const last = p.fixes[p.fixes.length - 1];
    expect(last.km).toBeLessThanOrEqual(p.legKm);
    expect(last.km + 0.75).toBeGreaterThan(p.legKm);
    expect(p.batches[p.batches.length - 1].to).toBe(p.fixes.length);
    expect(p.durationS).toBe(last.t);
  });

  it("flushes a trailing fix that falls between sends", () => {
    const p = planDrive(line, { minutes: 1.5, offlineForMin: 0 }, START); // fixes 0..90
    expect(p.batches.map((b) => [b.atS, b.to])).toEqual([[60, 3], [90, 4]]);
  });

  it("splits a send over maxBatch into back-to-back batches of at most maxBatch", () => {
    // fix every 6 s, send every 240 s (40 fixes); offline from 660 s to 1200 s skips two sends,
    // so the send at 1200 s holds 120 fixes: 50 + 50 + 20.
    const p = planDrive(line, { fixEverySec: 6, sendEverySec: 240, maxBatch: 50, minutes: 30, offlineAtMin: 11, offlineForMin: 9 }, START);
    expect(p.batches.every((b) => b.to - b.from <= 50)).toBe(true);
    const at = (s: number) => p.batches.filter((b) => b.atS === s).map((b) => b.to - b.from);
    expect(at(1200)).toEqual([50, 50, 20]);
    p.batches.forEach((b, i) => i > 0 && expect(b.from).toBe(p.batches[i - 1].to));
    expect(p.batches[p.batches.length - 1].to).toBe(p.fixes.length);
    expect(p.maxBatch).toBe(50);
  });

  it("leaves sends whole when maxBatch is 0", () => {
    const p = planDrive(line, { fixEverySec: 6, sendEverySec: 300, minutes: 10, offlineForMin: 0 }, START);
    expect(p.batches.map((b) => b.to - b.from)).toEqual([51, 50, 1].slice(0, p.batches.length));
  });

  it("rejects bad options and a start past the end", () => {
    expect(() => planDrive(line, { speedKmh: 0 }, START)).toThrow(/speedKmh/);
    expect(() => planDrive(line, { maxBatch: -1 }, START)).toThrow(/maxBatch/);
    expect(() => planDrive(line, { startKm: 500 }, START)).toThrow(/past the leg/);
  });
});

describe("loadLeg", () => {
  it("reads leg N of a trip-data-format directory", async () => {
    expect((await loadLeg(SAMPLE, 1))[0]).toEqual([-81.9, 40.6]);
    await expect(loadLeg(SAMPLE, 9)).rejects.toThrow(/3 legs/);
  });
});

describe("runDrive", () => {
  const harness = (replies: ({ status: number; text: string } | Error)[]) => {
    let clock = START;
    const sent: number[] = [];
    const records: any[] = [];
    const logs: string[] = [];
    let i = 0;
    return {
      sent, records, logs,
      deps: {
        startMs: START,
        now: () => clock,
        sleep: async (ms: number) => { clock += ms; },
        log: (l: string) => logs.push(l),
        record: (e: unknown) => { records.push(e); },
        send: async (body: { locations: unknown[] }) => {
          sent.push(body.locations.length);
          const r = replies[Math.min(i++, replies.length - 1)];
          if (r instanceof Error) throw r;
          return r;
        },
        retryGapMs: 1,
      },
    };
  };
  const ok = { status: 200, text: '{"result":"ok"}' };
  const plan = planDrive(line, { minutes: 3, offlineForMin: 0 }, START);

  it("sends each batch at its time and records it", async () => {
    const h = harness([ok]);
    const t = await runDrive(plan, h.deps);
    expect(h.sent).toEqual([3, 2, 2]);
    expect(t).toEqual({ attempts: 3, failures: 0, sentFixes: 7, pending: 0 });
    expect(h.records[0].body.locations[0].properties.timestamp).toBe("2026-12-20T09:00:00+0000");
  });

  it("drains a split queue in pieces, each accepted before the next, and stops at a failure", async () => {
    const split = planDrive(line, { fixEverySec: 6, sendEverySec: 300, maxBatch: 20, minutes: 5, offlineForMin: 0 }, START);
    const h = harness([ok]);
    const t = await runDrive(split, h.deps);
    expect(h.sent.every((n) => n <= 20)).toBe(true);
    expect(t.sentFixes).toBe(split.fixes.length);
    expect(t.pending).toBe(0);
    const f = harness([ok, { status: 500, text: "boom" }, ok]);
    const t2 = await runDrive(split, f.deps);
    expect(f.sent.slice(0, 3)).toEqual([20, 20, 20]); // piece 2 fails, nothing after it in that send
    expect(t2.failures).toBe(1);
    expect(t2.pending).toBe(0);
  });

  it("retries a rejected batch with the next send", async () => {
    const h = harness([{ status: 500, text: "boom" }, ok]);
    const t = await runDrive(plan, h.deps);
    expect(h.sent).toEqual([3, 5, 2]);
    expect(t.failures).toBe(1);
    expect(t.pending).toBe(0);
    expect(h.logs.some((l) => /NOT accepted/.test(l))).toBe(true);
  });

  it("treats a network error as a failed attempt and reports what never got through", async () => {
    const h = harness([new Error("down")]);
    const t = await runDrive(plan, h.deps);
    expect(t.sentFixes).toBe(0);
    expect(t.pending).toBe(7);
    expect(h.records[0].reply).toMatch(/network error: down/);
  });
});

describe("sim-drive.mjs --dry-run", () => {
  it("prints the plan and sends nothing", async () => {
    const out = await new Promise<string>((resolve, reject) =>
      execFile("node", [SCRIPT, SAMPLE, "--dry-run", "--minutes", "5"], (e, stdout) => (e ? reject(e) : resolve(stdout))),
    );
    expect(out).toMatch(/fixes: 11; batches: 5/);
  });

  it("refuses a remote URL without --allow-remote", async () => {
    await expect(
      new Promise((resolve, reject) =>
        execFile("node", [SCRIPT, SAMPLE, "--dry-run", "--url", "https://x.workers.dev/ping"], (e, so, se) => (e ? reject(new Error(se)) : resolve(so))),
      ),
    ).rejects.toThrow(/approved gate/);
  });
});
