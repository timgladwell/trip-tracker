import { describe, expect, it } from "vitest";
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
