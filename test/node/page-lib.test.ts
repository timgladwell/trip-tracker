import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
// @ts-expect-error plain JS module served to the browser
import * as lib from "../../public/lib.js";

const line: [number, number][] = [
  [40, -80],
  [40, -79],
  [40, -78],
];
const lenM = lib.haversineM(line[0], line[1]) + lib.haversineM(line[1], line[2]);

describe("units", () => {
  it("defaults by language and honours a stored choice", () => {
    expect(lib.chooseUnit("en-US", null)).toBe("mi");
    expect(lib.chooseUnit("en-CA", null)).toBe("km");
    expect(lib.chooseUnit("en-US", "km")).toBe("km");
    expect(lib.chooseUnit("en-CA", "bogus")).toBe("km");
  });
  it("formats without decimals", () => {
    expect(lib.formatDistance(160934.4, "mi", "en-US")).toBe("100 mi");
    expect(lib.formatDistance(1234567, "km", "en-US")).toBe("1,235 km");
    expect(lib.formatDistance(null, "km", "en-US")).toBe("unknown");
  });
});

describe("splitLine", () => {
  it("splits mid-segment sharing the split point", () => {
    const r = lib.splitLine(line, lenM / 4, lenM);
    expect(r.point[1]).toBeCloseTo(-79.5, 1);
    expect(r.behind.at(-1)).toEqual(r.ahead[0]);
    expect(r.behind).toHaveLength(2);
    expect(r.ahead).toHaveLength(3);
  });
  it("clamps to the ends", () => {
    expect(lib.splitLine(line, -5, lenM).point[1]).toBeCloseTo(-80, 5);
    const end = lib.splitLine(line, lenM * 2, lenM);
    expect(end.ahead.every((p: number[]) => p[1] === -78)).toBe(true);
    expect(end.point[1]).toBeCloseTo(-78, 5);
  });
  it("handles empty lines", () => {
    expect(lib.splitLine([], 0, 0).point).toBeNull();
  });
  it("cursor from state", () => {
    expect(lib.cursorM({ totalM: 1000, remainM: 400 })).toBe(600);
    expect(lib.cursorM({ totalM: null, remainM: null })).toBeNull();
  });
});

describe("statusSentence", () => {
  const now = Date.parse("2026-12-20T15:00:00Z");
  const base = {
    latest: { fixTs: "2026-12-20T13:00:00Z", cell: [1, 2], region: null, offRoute: false },
    between: { behind: "A", ahead: "B" },
  };
  it("not started", () => {
    expect(lib.statusSentence({ latest: null }, now)).toBe("The trip hasn't started yet");
  });
  it("parked at the start names the first stop", () => {
    expect(lib.statusSentence({ latest: null }, now, "Akron")).toBe("Ready to leave Akron");
  });
  it("region", () => {
    const s = { ...base, latest: { ...base.latest, region: { id: "r", name: "Town", kind: "city" } } };
    expect(lib.statusSentence(s, now)).toBe("Last seen near Town, about 2 h ago");
  });
  it("between, with fallbacks", () => {
    expect(lib.statusSentence(base, now)).toBe("Somewhere on the road between A and B");
    expect(lib.statusSentence({ ...base, between: { behind: "A", ahead: null } }, now)).toBe("Somewhere on the road after A");
    expect(lib.statusSentence({ ...base, between: null }, now)).toBe("Somewhere on the road");
  });
  it("off route wins", () => {
    const s = { ...base, latest: { ...base.latest, offRoute: true } };
    expect(lib.statusSentence(s, now)).toBe("Off the planned route");
  });
});

describe("dedupeLine", () => {
  const out: [number, number][] = [[40, -80], [40, -79.9], [40, -79.8], [40, -79.7]];
  it("keeps a line with no overlap as one run", () => {
    expect(lib.dedupeLine(out)).toEqual([out]);
  });
  it("draws an out-and-back stretch once", () => {
    // out along 40N, back along the same road (offset ~50 m), then on north
    const back: [number, number][] = [[40.0004, -79.7], [40.0004, -79.8], [40.0004, -79.9], [40.0004, -80], [40.3, -80]];
    const runs = lib.dedupeLine([...out, ...back]);
    const segs = runs.reduce((n: number, r: unknown[]) => n + r.length - 1, 0);
    // 3 out + the turn-around + 1 northbound; the 3 return segments are dropped
    expect(segs).toBeLessThanOrEqual(5);
    expect(runs.length).toBeGreaterThanOrEqual(2);
  });
  it("copes with short and empty lines", () => {
    expect(lib.dedupeLine([])).toEqual([]);
    expect(lib.dedupeLine([[1, 2]])).toEqual([[[1, 2]]]);
  });
});

describe("collapseStops", () => {
  const stops = [{ name: "Base" }, { name: "Base" }, { name: "Town" }, { name: "Base" }];
  it("merges consecutive duplicates, ticked if either is reached", () => {
    const r = lib.collapseStops(stops, (_s: unknown) => false);
    expect(r.map((x: { name: string }) => x.name)).toEqual(["Base", "Town", "Base"]);
    let n = 0;
    const r2 = lib.collapseStops(stops, () => n++ === 1);
    expect(r2.map((x: { reached: boolean }) => x.reached)).toEqual([true, false, false]);
  });
});

describe("day-trip legs (#107)", () => {
  // Home, Pickering, Pickering (day trip via Newmarket), Pickering, Ottawa
  const stops = ["Home", "Pickering", "Pickering", "Ottawa"].map((name, i) => ({ name, routeM: i * 100 }));
  const legs = [{ seq: 0, via: [] }, { seq: 1, via: [{ id: "newmarket", name: "Newmarket" }] }, { seq: 2, via: [] }];
  const viaReached = (v: { id: string }) => v.id === "newmarket";

  it("legVia names a leg's destinations and ticks each by the callback; none when absent", () => {
    expect(lib.legVia(stops, legs, 1, viaReached)).toEqual([{ name: "Newmarket", reached: true }]);
    expect(lib.legVia(stops, legs, 1, () => false)).toEqual([{ name: "Newmarket", reached: false }]);
    expect(lib.legVia(stops, legs, 0, viaReached)).toEqual([]);
    expect(lib.legVia(stops, undefined, 1, viaReached)).toEqual([]); // route version loaded before #107
    expect(lib.legVia(stops, legs, 9, viaReached)).toEqual([]);
  });
  it("legTitle joins the stops with the destinations between", () => {
    expect(lib.legTitle("Pickering", [{ name: "Newmarket" }], "Pickering")).toBe("Pickering \u2192 Newmarket \u2192 Pickering");
    expect(lib.legTitle("Home", [], "Pickering")).toBe("Home \u2192 Pickering");
  });
  it("collapseStops keeps a same-named pair apart when the leg between has a via, and attaches it", () => {
    const r = lib.collapseStops(stops.slice(0, 3).concat(stops[1]), () => false, legs, viaReached);
    // Home, Pickering, Pickering (via Newmarket), Pickering: the first pair has no via and merges
    expect(r.map((x: { name: string }) => x.name)).toEqual(["Home", "Pickering", "Pickering"]);
    expect(r[1].via).toEqual([{ name: "Newmarket", reached: true }]);
    expect(r[2].via).toEqual([]);
  });
  it("collapseStops still merges with no legs given, as before", () => {
    const r = lib.collapseStops(stops, () => false);
    expect(r.map((x: { name: string }) => x.name)).toEqual(["Home", "Pickering", "Ottawa"]);
    expect(r.every((x: { via: unknown[] }) => x.via.length === 0)).toBe(true);
  });
  it("currentLeg's from/to index into legs, so a day-trip leg is found by `from`", () => {
    const cur = lib.currentLeg(stops, 150, true);
    expect(cur).toMatchObject({ from: 1, to: 2 });
    expect(lib.legVia(stops, legs, cur.from, viaReached)).toHaveLength(1);
  });
});

describe("currentLeg", () => {
  const stops = [0, 100, 100, 300, 500].map((routeM) => ({ routeM }));
  it("shows the first leg before departure, whatever the cursor", () => {
    expect(lib.currentLeg(stops, 250, false)).toEqual({ from: 0, to: 1, phase: "before", lengthM: 100, doneM: 0 });
    expect(lib.currentLeg(stops, null, true)?.phase).toBe("before");
  });
  it("shows the leg behind and ahead mid-trip, with progress", () => {
    expect(lib.currentLeg(stops, 400, true)).toEqual({ from: 3, to: 4, phase: "during", lengthM: 200, doneM: 100 });
    expect(lib.currentLeg(stops, 0, true)).toMatchObject({ from: 0, to: 1, phase: "during", doneM: 0 });
  });
  it("moves on at a stop and skips zero-length legs", () => {
    expect(lib.currentLeg(stops, 100, true)).toMatchObject({ from: 2, to: 3, doneM: 0 });
    expect(lib.currentLeg(stops, 99.5, true)).toMatchObject({ from: 2, to: 3 });
    expect(lib.currentLeg(stops, 300, true)).toMatchObject({ from: 3, to: 4, doneM: 0 });
  });
  it("shows the last leg, complete, after arrival", () => {
    expect(lib.currentLeg(stops, 500, true)).toEqual({ from: 3, to: 4, phase: "after", lengthM: 200, doneM: 200 });
    expect(lib.currentLeg(stops, 9999, true)?.phase).toBe("after");
  });
  it("is null without a leg to show", () => {
    expect(lib.currentLeg([{ routeM: 0 }], 0, true)).toBeNull();
    expect(lib.currentLeg(undefined, 0, true)).toBeNull();
  });
});

describe("map height", () => {
  it("tracks aspect within 45-70% of the viewport", () => {
    expect(lib.mapHeightPx(Infinity, 400, 1000)).toBe(700);
    expect(lib.mapHeightPx(4, 400, 1000)).toBe(450);
    expect(lib.mapHeightPx(0.6, 400, 1000)).toBe(667);
    expect(lib.boundsAspect([40, -80], [41, -79])).toBeCloseTo(Math.cos((40.5 * Math.PI) / 180), 3);
  });
});

describe("heading and sleigh pose", () => {
  it("computes bearings clockwise from north", () => {
    expect(lib.bearingDeg([40, -80], [41, -80])).toBeCloseTo(0, 3);
    expect(lib.bearingDeg([40, -80], [40, -79])).toBeCloseTo(90, 0);
    expect(lib.bearingDeg([40, -80], [39, -80])).toBeCloseTo(180, 3);
    expect(lib.bearingDeg([40, -80], [40, -81])).toBeCloseTo(270, 0);
    expect(lib.bearingDeg([40, -80], [40, -80])).toBeNull();
  });
  it("averages the route over +-5 km, clamped at the ends", () => {
    // East for ~111 km, then north: a point just before the corner sees both.
    const l: [number, number][] = [[40, -80], [40, -78.7], [41, -78.7]];
    const total = lib.haversineM(l[0], l[1]) + lib.haversineM(l[1], l[2]);
    const corner = lib.haversineM(l[0], l[1]);
    expect(lib.routeBearing(l, corner / 2, total)).toBeCloseTo(90, 0);
    const at = lib.routeBearing(l, corner, total);
    expect(at).toBeGreaterThan(30);
    expect(at).toBeLessThan(60);
    expect(lib.routeBearing(l, 0, total)).toBeCloseTo(90, 0);
    expect(lib.routeBearing(l, total * 2, total)).toBeCloseTo(0, 0);
    expect(lib.routeBearing([l[0]], 0, total)).toBeNull();
  });
  it("takes the trail bearing from the last two distinct cells", () => {
    expect(lib.trailBearing([[40, -80], [40, -79], [40, -79]])).toBeCloseTo(90, 0);
    expect(lib.trailBearing([[40, -80], [40, -80]])).toBeNull();
    expect(lib.trailBearing([[40, -80]])).toBeNull();
    expect(lib.trailBearing(undefined)).toBeNull();
  });
  it("picks the heading source", () => {
    const route = { line: [[40, -80], [40, -78]], totalM: lenM };
    const on = { latest: { offRoute: false }, totalM: lenM, remainM: lenM * 0.75, trail: [[41, -80], [40, -80]] };
    expect(lib.headingDeg(on, route)).toBeCloseTo(90, 0);
    const off = { ...on, latest: { offRoute: true } };
    expect(lib.headingDeg(off, route)).toBeCloseTo(180, 0);
    expect(lib.headingDeg(on, null)).toBeCloseTo(180, 0);
    expect(lib.headingDeg({ latest: { offRoute: true }, trail: [[40, -80]] }, route)).toBeNull();
  });
  it("poses the sleigh", () => {
    const p = (b: number | null) => lib.sleighPose(b);
    expect(lib.MAX_TILT_DEG).toBe(45);
    expect(p(0)).toEqual({ west: false, tiltDeg: -45 });
    expect(p(45)).toEqual({ west: false, tiltDeg: -45 }); // north-east: nose up-right
    expect(p(90)).toEqual({ west: false, tiltDeg: 0 });
    expect(p(135)).toEqual({ west: false, tiltDeg: 45 }); // south-east: nose down-right
    expect(p(180)).toEqual({ west: true, tiltDeg: -45 });
    expect(p(225)).toEqual({ west: true, tiltDeg: -45 }); // south-west: nose down-left
    expect(p(270)).toEqual({ west: true, tiltDeg: 0 });
    expect(p(315)).toEqual({ west: true, tiltDeg: 45 }); // north-west: nose up-left
    expect(p(null)).toEqual({ west: false, tiltDeg: 0 });
    expect(p(80).tiltDeg).toBe(-10);
    expect(p(260).tiltDeg).toBe(-10);
  });
  it("anchors each facing at the reindeer's nose", () => {
    const a = JSON.parse(readFileSync(new URL("../../art/marker/anchors.json", import.meta.url), "utf8"));
    expect(lib.MARKER.east.anchor).toEqual(a.east.css);
    expect(lib.MARKER.west.anchor).toEqual(a.west.css);
    expect(lib.MARKER.size[0]).toBeCloseTo(a.size_css[0], 0);
    // West is the east image mirrored: same height, nose at the same distance from the other edge.
    expect(lib.MARKER.east.anchor[1]).toBe(lib.MARKER.west.anchor[1]);
    expect(lib.MARKER.east.anchor[0] + lib.MARKER.west.anchor[0]).toBeCloseTo(lib.MARKER.size[0], 0);
  });
});

describe("formatBuild", () => {
  const sha = "0123456789abcdef".repeat(4);
  it("shortens the sha and formats the deploy time", () => {
    const b = lib.formatBuild({ sha, deployedAt: "2026-12-18T15:30:00Z" }, "en-US");
    expect(b.sha).toBe(sha);
    expect(b.short).toBe("0123456");
    expect(b.deployed).toMatch(/2026/);
  });
  it("tolerates missing, null and malformed fields", () => {
    for (const x of [undefined, null, {}, { sha: null, deployedAt: null }, { sha: "<b>", deployedAt: "nope" }]) {
      expect(lib.formatBuild(x, "en-US")).toEqual({ sha: null, short: null, deployed: null });
    }
  });
});

describe("spherical cow", () => {
  it("works the 100 km rocket by hand", () => {
    const r = lib.rocketHome(100000);
    expect(r.speedMs).toBeCloseTo(990.45, 1); // sqrt(100000 * 9.81)
    expect(r.flightS).toBeCloseTo(142.8, 1); // sqrt(2) * v / g
    expect(r.apexM).toBe(25000);
    expect(r.energyJ).toBeCloseTo(444.8835e6, -3); // 0.5 * 907 * 981000
    expect(r.bigMacs).toBeCloseTo(193.4, 1);
    expect(lib.rocketHome(0)).toBeNull();
    expect(lib.rocketHome(NaN)).toBeNull();
  });
  it("formats launch speed in the chosen unit", () => {
    expect(lib.formatSpeed(990.45, "km", "en-US")).toBe("3,566 km/h (990 m/s)");
    expect(lib.formatSpeed(990.45, "mi", "en-US")).toBe("2,216 mph (990 m/s)");
    expect(lib.formatSpeed(NaN, "km")).toBe("unknown");
  });
  it("formats duration", () => {
    expect(lib.formatDuration(143)).toBe("2 min 23 s");
    expect(lib.formatDuration(3900)).toBe("1 h 5 min");
  });
  it("counts bananas at 7 inches", () => {
    expect(lib.bananasTravelled(0)).toBe(0);
    expect(lib.bananasTravelled(1778)).toBe(10000); // 1.778 km / 0.1778 m
    expect(lib.bananasTravelled(null)).toBeNull();
    expect(lib.bananasTravelled(-1)).toBeNull();
  });
  it("measures Frodo's walk, including past 100%", () => {
    const half = lib.frodoProgress(1431500);
    expect(half.percent).toBeCloseTo(50, 6);
    expect(half.fraction).toBeCloseTo(0.5, 6);
    expect(half.over).toBe(0);
    expect(half.ringPercent).toBeCloseTo(50, 6);
    const over = lib.frodoProgress(2863000 * 1.25);
    expect(over.percent).toBeCloseTo(125, 6);
    expect(over.fraction).toBe(1);
    expect(over.over).toBeCloseTo(25, 6);
    expect(over.ringPercent).toBe(100);
    expect(lib.frodoProgress(NaN)).toBeNull();
  });
  it("needs no trebuchet when home, or under the threshold", () => {
    const home = [43.0, -79.0];
    expect(lib.trebuchetRange(home, home)).toBeNull();
    expect(lib.trebuchetRange([43.005, -79.0], home)).toBeNull(); // ~0.56 km
    expect(lib.trebuchetRange(null, home)).toBeNull(); // no position
    expect(lib.trebuchetRange(home, null)).toBeNull();
    expect(lib.trebuchetRange([43.1, -79.0], home)).toBe(11000);
    expect(lib.bananasTravelled(0)).toBe(0);
    expect(lib.frodoProgress(0)).toMatchObject({ fraction: 0, percent: 0, ringPercent: 0, over: 0 });
  });
  it("lays out the 45 degree parabola", () => {
    const g = lib.parabolaPath(320, 130, { left: 10, right: 10, top: 20, bottom: 30 });
    // Height limit: 4 * (130-20-30) = 320 > width 300, so the width limits: span 300.
    expect(g.span).toBe(300);
    expect(g.rise).toBe(75); // apex is a quarter of the range
    expect(g.start).toEqual({ x: 10, y: 100 });
    expect(g.end).toEqual({ x: 310, y: 100 });
    expect(g.apex).toEqual({ x: 160, y: 25 });
    expect(g.path).toBe("M10 100 Q160 -50 310 100");
    expect(g.spanMarker.x1).toBe(10);
    expect(g.spanMarker.x2).toBe(310);
    expect(g.spanMarker.y).toBeGreaterThan(g.start.y);
    expect(g.heightMarker).toMatchObject({ x: 160, y1: 100, y2: 25 });
    // The Bezier's midpoint is the apex: (P0 + 2 C + P1) / 4.
    expect((100 + 2 * -50 + 100) / 4).toBe(g.apex.y);
  });
  it("keeps 45 degrees when the box is short, and centres", () => {
    const g = lib.parabolaPath(400, 60, { left: 10, right: 10, top: 10, bottom: 10 });
    expect(g.span).toBe(160); // 4 * 40
    expect(g.rise).toBe(40);
    expect(g.start.x).toBe(120);
    expect(lib.parabolaPath(20, 20, { left: 10, right: 10, top: 5, bottom: 5 })).toBeNull();
  });
});

describe("containShift", () => {
  const map = { width: 393, height: 600 };
  it("does nothing when every box is inside with the margin, or there are none", () => {
    expect(lib.containShift(map, [{ left: 30, top: 30, right: 200, bottom: 100 }])).toEqual({ dx: 0, dy: 0 });
    expect(lib.containShift(map, [])).toEqual({ dx: 0, dy: 0 });
  });
  it("moves the content right and down for left and top overflow, plus the margin", () => {
    expect(lib.containShift(map, [{ left: -20, top: -5, right: 80, bottom: 90 }])).toEqual({ dx: 28, dy: 13 });
  });
  it("moves the content left and up for right and bottom overflow", () => {
    expect(lib.containShift(map, [{ left: 300, top: 500, right: 400, bottom: 610 }])).toEqual({ dx: -15, dy: -18 });
  });
  it("treats the boxes as one group", () => {
    const out = lib.containShift(map, [{ left: -5, top: 100, right: 40, bottom: 140 }, { left: 40, top: 100, right: 120, bottom: 140 }]);
    expect(out).toEqual({ dx: 13, dy: 0 });
  });
  it("lets the left edge win when the boxes are wider than the map", () => {
    expect(lib.containShift({ width: 100, height: 100 }, [{ left: -10, top: 20, right: 150, bottom: 40 }]).dx).toBe(18);
  });
});

describe("snapZoom", () => {
  it("snaps down by default and up when asked", () => {
    expect(lib.snapZoom(7.3, 0.5, false)).toBe(7);
    expect(lib.snapZoom(7.3, 0.5, true)).toBe(7.5);
    expect(lib.snapZoom(7.8, 0.5, false)).toBe(7.5);
    expect(lib.snapZoom(7.8, 0.5, true)).toBe(8);
  });
  it("leaves a zoom already on a step, despite float noise", () => {
    expect(lib.snapZoom(7.5, 0.5, true)).toBe(7.5);
    expect(lib.snapZoom(7.5000001, 0.5, true)).toBe(7.5);
    expect(lib.snapZoom(7.4999999, 0.5, false)).toBe(7.5);
  });
  it("caps at the maximum", () => {
    expect(lib.snapZoom(12.2, 0.5, true, 12)).toBe(12);
  });
});

describe("wide and narrow screens", () => {
  it("draws the marker larger on wide screens only", () => {
    expect(lib.isNarrow(393)).toBe(true);
    expect(lib.isNarrow(1280)).toBe(false);
    expect(lib.markerWidthFor(6, 393)).toBe(50);
    expect(lib.markerWidthFor(6, 1280)).toBeCloseTo(50 * lib.WIDE_MARKER_FACTOR);
  });
});

describe("marker size by zoom", () => {
  it("looks up the table, interpolating and clamping", () => {
    expect(lib.markerWidthForZoom(3)).toBe(50);
    expect(lib.markerWidthForZoom(6)).toBe(50);
    expect(lib.markerWidthForZoom(7)).toBe(85);
    expect(lib.markerWidthForZoom(8)).toBe(120);
    expect(lib.markerWidthForZoom(9)).toBe(137.5);
    expect(lib.markerWidthForZoom(10)).toBe(155);
    expect(lib.markerWidthForZoom(11)).toBe(162.5);
    expect(lib.markerWidthForZoom(16)).toBe(170);
    expect(lib.markerWidthForZoom(NaN)).toBe(50);
  });
  it("scales size and nose anchors together", () => {
    const m = lib.markerAtWidth(100);
    expect(m.size[0]).toBe(100);
    expect(m.east.anchor[0]).toBeCloseTo(lib.MARKER.east.anchor[0] * 2, 1);
    expect(m.west.anchor[1]).toBeCloseTo(lib.MARKER.west.anchor[1] * 2, 1);
    expect(lib.markerAtWidth(50)).toEqual(lib.MARKER);
  });
});

describe("parked start", () => {
  const route = {
    line: [[41.08, -81.52], [41.08, -81.42], [41.18, -81.32]] as [number, number][],
    totalM: 25000,
    stops: [{ name: "Akron", routeM: 0 }, { name: "Town", routeM: 25000 }],
  };
  it("sits on the route's start, facing along leg 1, named for the first stop", () => {
    const p = lib.parkedPose(route)!;
    expect(p.cell).toEqual([41.08, -81.52]);
    expect(p.name).toBe("Akron");
    expect(p.heading).toBeGreaterThan(80);
    expect(p.heading).toBeLessThan(100);
    expect(lib.readyToLeave(p.name!)).toBe("Ready to leave Akron");
  });
  it("is null without a line, and nameless without stops", () => {
    expect(lib.parkedPose(null)).toBeNull();
    expect(lib.parkedPose({ line: [] })).toBeNull();
    expect(lib.parkedPose({ line: route.line, totalM: 25000 })!.name).toBeNull();
  });
});

describe("privacyNote", () => {
  it("one hour", () => {
    expect(lib.privacyNote(3600)).toBe("Positions are approximate (about 10 km) and at least an hour old.");
  });
  it("no delay", () => {
    expect(lib.privacyNote(0)).toBe("Positions are approximate (about 10 km), shown as it happens.");
  });
  it("other delays", () => {
    expect(lib.privacyNote(1800)).toBe("Positions are approximate (about 10 km) and at least 30 minutes old.");
    expect(lib.privacyNote(60)).toBe("Positions are approximate (about 10 km) and at least 1 minute old.");
    expect(lib.privacyNote(30)).toBe("Positions are approximate (about 10 km) and at least 30 seconds old.");
    expect(lib.privacyNote(7200)).toBe("Positions are approximate (about 10 km) and at least 2 hours old.");
    expect(lib.privacyNote(5400)).toBe("Positions are approximate (about 10 km) and at least 1.5 hours old.");
  });
  it("unknown", () => {
    expect(lib.privacyNote(undefined)).toBeNull();
    expect(lib.privacyNote(-1)).toBeNull();
  });
});
