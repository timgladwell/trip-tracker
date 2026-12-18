import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildTrack,
  checkReplayUrl,
  haversineM,
  parseGpx,
  planReplay,
  type OverlandBody,
} from "../../scripts/replay-lib.mjs";

const fixture = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../fixtures/gpx/${name}.gpx`, import.meta.url)), "utf8");

const START = "2026-12-20T09:00:00-05:00";

// Minimal GPX builder. Each point is [lat, lon, extraInnerXml?].
function gpx(segments: { late?: boolean; points: string[] }[]) {
  const body = segments
    .map(
      (s) =>
        `<trkseg>${s.late ? "<desc>late</desc>" : ""}${s.points.join("")}</trkseg>`,
    )
    .join("");
  return `<gpx><trk>${body}</trk></gpx>`;
}
const pt = (lat: number, lon: number, inner = "") =>
  `<trkpt lat="${lat}" lon="${lon}">${inner}</trkpt>`;
const withTime = (time: string) => `<time>${time}</time>`;

// Points roughly 1 km apart due north of 41.0 N.
function flattenFeatures(batches: OverlandBody[]) {
  return batches.flatMap((b) => b.locations);
}

describe("parseGpx", () => {
  it("reads lat, lon, optional time and motion, and flags late segments", () => {
    const segs = parseGpx(
      gpx([
        {
          points: [
            pt(41.1, -81.2, withTime("2026-12-20T09:00:00-05:00")),
            pt(41.2, -81.3, "<extensions><motion>stationary</motion></extensions>"),
          ],
        },
        { late: true, points: [pt(41.3, -81.4)] },
      ]),
    );
    expect(segs.map((s) => s.late)).toEqual([false, true]);
    expect(segs[0].points[0]).toEqual({
      lat: 41.1,
      lon: -81.2,
      time: Date.parse("2026-12-20T09:00:00-05:00"),
      motion: "driving",
    });
    expect(segs[0].points[1].motion).toBe("stationary");
    expect(segs[0].points[1].time).toBeNull();
  });

  it("accepts self-closing trkpt elements", () => {
    const segs = parseGpx(gpx([{ points: ['<trkpt lat="41.0" lon="-81.0"/>'] }]));
    expect(segs[0].points).toEqual([{ lat: 41, lon: -81, time: null, motion: "driving" }]);
  });

  it("reads the sample fixture: 150 points, one segment, not late", () => {
    const segs = parseGpx(fixture("sample-route"));
    expect(segs).toHaveLength(1);
    expect(segs[0].late).toBe(false);
    expect(segs[0].points).toHaveLength(150);
  });
});

describe("synthesized timestamps", () => {
  const untimed = fixture("sample-route").replace(/<time>[^<]*<\/time>/g, "");

  it("start at --start and increase strictly", () => {
    const track = buildTrack(untimed, { start: START, speedKmh: 90 });
    expect(track[0].ms).toBe(Date.parse(START));
    for (let i = 1; i < track.length; i++) {
      expect(track[i].ms).toBeGreaterThan(track[i - 1].ms);
    }
  });

  it("match the requested speed within 1% over the whole track", () => {
    const track = buildTrack(untimed, { start: START, speedKmh: 90 });
    let dist = 0;
    for (let i = 1; i < track.length; i++) dist += haversineM(track[i - 1], track[i]);
    const elapsedS = (track[track.length - 1].ms - track[0].ms) / 1000;
    const speedKmh = (dist / elapsedS) * 3.6;
    expect(Math.abs(speedKmh - 90) / 90).toBeLessThan(0.01);
  });

  it("set each point's speed (m/s) to the requested speed", () => {
    const track = buildTrack(untimed, { start: START, speedKmh: 90 });
    for (const p of track.slice(1)) expect(Math.abs(p.speed - 25) / 25).toBeLessThan(0.01);
  });

  it("keep explicit times as they are", () => {
    const track = buildTrack(
      gpx([{ points: [pt(41, -81, withTime("2026-12-20T10:00:00-05:00")), pt(41.009, -81.5)] }]),
      { start: START },
    );
    expect(track[0].ms).toBe(Date.parse("2026-12-20T10:00:00-05:00"));
    expect(track[1].ms).toBeGreaterThan(track[0].ms);
  });
});

describe("motion extension", () => {
  it("sends stationary points as stationary with speed 0, and defaults to driving", () => {
    const plan = planReplay(
      gpx([
        {
          points: [
            pt(41.0, -81.5, withTime("2026-12-20T09:00:00-05:00")),
            pt(41.0, -81.5, withTime("2026-12-20T09:01:00-05:00") + "<extensions><motion>stationary</motion></extensions>"),
            pt(41.009, -81.5, withTime("2026-12-20T09:02:00-05:00")),
          ],
        },
      ]),
      { start: START },
    );
    const feats = flattenFeatures(plan.batches);
    expect(feats.map((f) => f.properties.motion)).toEqual([["driving"], ["stationary"], ["driving"]]);
    expect(feats[1].properties.speed).toBe(0);
    expect(feats[0].properties.device_id).toBe("replay");
    expect(feats[0].properties.horizontal_accuracy).toBe(10);
    expect(feats[0].geometry).toEqual({ type: "Point", coordinates: [-81.5, 41.0] });
  });
});

describe("late segments", () => {
  it("send a <desc>late</desc> segment after all others, in its own batches", () => {
    const plan = planReplay(
      gpx([
        { late: true, points: [pt(41.10, -81.10), pt(41.11, -81.10)] },
        { points: [pt(41.00, -81.50), pt(41.01, -81.50)] },
        { points: [pt(41.02, -81.50)] },
      ]),
      { start: START, batchSize: 2 },
    );
    expect(plan.batches).toHaveLength(3);
    const lats = plan.batches.map((b) => b.locations.map((f) => f.geometry.coordinates[1]));
    expect(lats).toEqual([[41, 41.01], [41.02], [41.1, 41.11]]);
  });

  it("the late-batch fixture ends with its 14 late points", () => {
    const plan = planReplay(fixture("late-batch"), { start: START, batchSize: 10 });
    expect(plan.batches.map((b) => b.locations.length)).toEqual([10, 10, 6, 10, 4]);
    const last = plan.batches[plan.batches.length - 1].locations;
    expect(last).toHaveLength(4);
  });
});

describe("batching", () => {
  it("chunks the sample route by --batch", () => {
    expect(planReplay(fixture("sample-route"), { start: START, batchSize: 50 }).batches.map((b) => b.locations.length))
      .toEqual([50, 50, 50]);
    expect(planReplay(fixture("sample-route"), { start: START, batchSize: 40 }).batches.map((b) => b.locations.length))
      .toEqual([40, 40, 40, 30]);
  });

  it("rejects a batch size below 1", () => {
    expect(() => planReplay(fixture("sample-route"), { start: START, batchSize: 0 })).toThrow(/--batch/);
  });
});

describe("fixtures", () => {
  it("coverage-gap has a 30-minute gap and no points within it", () => {
    const track = buildTrack(fixture("coverage-gap"), { start: START });
    const gaps = track.slice(1).map((p, i) => p.ms - track[i].ms);
    expect(Math.max(...gaps)).toBe(30 * 60 * 1000);
  });

  it("out-and-back has 20 stationary points at the far end", () => {
    const track = buildTrack(fixture("out-and-back"), { start: START });
    expect(track.filter((p) => p.motion === "stationary")).toHaveLength(20);
  });
});

describe("localhost guard", () => {
  it("allows localhost and 127.0.0.1 over http or https", () => {
    expect(checkReplayUrl("http://localhost:8787/ping")).toBe("http://localhost:8787/ping");
    expect(checkReplayUrl("http://127.0.0.1:8787/ping")).toBe("http://127.0.0.1:8787/ping");
    expect(checkReplayUrl("https://localhost/ping")).toBe("https://localhost/ping");
  });

  it("refuses other hosts unless allowRemote is set", () => {
    expect(() => checkReplayUrl("https://trip.example.com/ping")).toThrow(
      "Remote replays need an approved gate; see CLAUDE.md",
    );
    expect(() => checkReplayUrl("http://localhost.example.com/ping")).toThrow(/approved gate/);
    expect(() => checkReplayUrl("http://192.168.1.10:8787/ping")).toThrow(/approved gate/);
    expect(checkReplayUrl("https://trip.example.com/ping", { allowRemote: true })).toBe(
      "https://trip.example.com/ping",
    );
  });

  it("refuses non-http schemes and malformed URLs", () => {
    expect(() => checkReplayUrl("ftp://localhost/ping")).toThrow(/http or https/);
    expect(() => checkReplayUrl("not a url")).toThrow(/Not a valid URL/);
  });

  it("makes the CLI exit 1 on a remote URL", async () => {
    const script = fileURLToPath(new URL("../../scripts/replay.mjs", import.meta.url));
    const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [script, fileURLToPath(new URL("../fixtures/gpx/sample-route.gpx", import.meta.url)), "--url", "https://example.com/ping"],
        (err, _stdout, stderr) => resolve({ code: err ? (err as { code: number }).code : 0, stderr }),
      );
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Remote replays need an approved gate; see CLAUDE.md");
  });
});
