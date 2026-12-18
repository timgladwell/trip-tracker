import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_TOLERANCE_M, convertTripData, parseKml } from "../../scripts/convert-lib.mjs";
import { D1_STATEMENT_LIMIT, validateTripData } from "../../scripts/validate-trip-data.mjs";
import { syntheticLeg } from "./synthetic-leg";

const SAMPLE = fileURLToPath(new URL("../fixtures/trip-data-sample", import.meta.url));
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sample(): string {
  const d = mkdtempSync(join(tmpdir(), "trip-data-"));
  dirs.push(d);
  cpSync(SAMPLE, d, { recursive: true });
  return d;
}
const read = (d: string, p: string) => readFileSync(join(d, p), "utf8");
const edit = (d: string, p: string, f: (s: string) => string) => writeFileSync(join(d, p), f(read(d, p)));
const tree = (d: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of readdirSync(join(d, rel), { withFileTypes: true })) {
      const p = join(rel, e.name);
      if (e.isDirectory()) walk(p);
      else out[p] = read(d, p);
    }
  };
  walk("processed");
  return out;
};

describe("parseKml", () => {
  it("reads Regions points and directions LineStrings, decoding names", () => {
    const kml = `<kml><Document>
      <Folder><name>Regions</name>
        <Placemark><name><![CDATA[Town &amp; Co]]></name><Point><coordinates>-80.5,41.5,0</coordinates></Point></Placemark>
      </Folder>
      <Folder><name>Directions from A &amp; B to C</name>
        <Placemark><name>route</name><LineString><coordinates>
          -80.0,41.0,0
          -80.1,41.1,0 </coordinates></LineString></Placemark>
        <Placemark><name>A</name><Point><coordinates>-80,41,0</coordinates></Point></Placemark>
      </Folder></Document></kml>`;
    const { regions, legs } = parseKml(kml);
    expect(regions.get("Town & Co")).toEqual({ lat: 41.5, lon: -80.5 });
    expect(legs.get("Directions from A & B to C")).toEqual([
      { lat: 41, lon: -80 },
      { lat: 41.1, lon: -80.1 },
    ]);
  });
  it("requires a Regions folder", () => {
    expect(() => parseKml("<kml><Document></Document></kml>")).toThrow(/no folder named "Regions"/);
  });
});

describe("convertTripData on the sample", () => {
  it("writes processed route, regions and legs", async () => {
    const d = sample();
    const r = await convertTripData(d);
    expect(r.legs.map((l) => l.file)).toEqual([
      "01-home-base-a.geojson",
      "02-base-a-base-b.geojson",
      "03-base-b-base-a.geojson",
    ]);
    expect(readdirSync(join(d, "processed/legs")).sort()).toEqual(r.legs.map((l) => l.file));
    for (const l of r.legs) expect(l.points).toBeLessThan(l.inputPoints);

    const route = JSON.parse(read(d, "processed/route.json"));
    expect(route.stops).toEqual([
      { seq: 1, region: "home" },
      { seq: 2, region: "base-a" },
      { seq: 3, region: "base-b" },
      { seq: 4, region: "base-a" },
    ]);
    expect(route.legs).toHaveLength(3);

    const regions = JSON.parse(read(d, "processed/regions.json"));
    // home (41.0, -82.0): 20 km box, expanded outward to 0.1 x 0.13 degree cells
    expect(regions[0]).toEqual({ id: "home", name: "Home", kind: "stop", south: 40.9, west: -82.16, north: 41.1, east: -81.77 });
    const size = (r: { north: number; south: number }) => r.north - r.south;
    // sizeKm 40 on base-b and the 30 km place default both exceed the 20 km stop default
    expect(size(regions[2])).toBeGreaterThan(size(regions[1]));
    expect(regions[3]).toMatchObject({ id: "town-c", kind: "place" });
    // aligned to the public grid
    for (const r of regions) {
      expect(Math.abs(r.south / 0.1 - Math.round(r.south / 0.1))).toBeLessThan(1e-6);
      expect(Math.abs(r.east / 0.13 - Math.round(r.east / 0.13))).toBeLessThan(1e-6);
    }

    const leg = JSON.parse(read(d, "processed/legs/01-home-base-a.geojson"));
    const c = leg.geometry.coordinates;
    expect(leg.geometry.type).toBe("LineString");
    expect(c[0]).toEqual([-82, 41]);
    expect(c[c.length - 1]).toEqual([-81, 41.5]);
    for (const [lon, lat] of c) {
      expect(String(lon).split(".")[1]?.length ?? 0).toBeLessThanOrEqual(5);
      expect(String(lat).split(".")[1]?.length ?? 0).toBeLessThanOrEqual(5);
    }
  });

  it("is deterministic: two runs, byte-identical output", async () => {
    const d = sample();
    await convertTripData(d);
    const first = tree(d);
    await convertTripData(d);
    expect(tree(d)).toEqual(first);
    for (const text of Object.values(first)) expect(text.endsWith("}\n") || text.endsWith("]\n")).toBe(true);
  });

  it("removes stale processed legs", async () => {
    const d = sample();
    await convertTripData(d);
    writeFileSync(join(d, "processed/legs/99-old-leg.geojson"), "{}");
    await convertTripData(d);
    expect(readdirSync(join(d, "processed/legs"))).not.toContain("99-old-leg.geojson");
  });

  it("a larger tolerance keeps fewer points", async () => {
    const d = sample();
    const a = await convertTripData(d, { toleranceM: 1 });
    const b = await convertTripData(d, { toleranceM: 20_000 });
    expect(b.legs[0].points).toBeLessThan(a.legs[0].points);
    expect(b.legs[0].points).toBe(2);
  });

  it("the CLI converts, accepts --tolerance-m and reports", () => {
    const d = sample();
    const out = execFileSync("node", [join(ROOT, "scripts/convert-trip-data.mjs"), d, "--tolerance-m", "50"], { encoding: "utf8" });
    expect(out).toMatch(/tolerance 50 m/);
    expect(JSON.parse(read(d, "processed/route.json")).legs).toHaveLength(3);
  });
});

describe("authoring errors", () => {
  it("names a route leg missing from the KML", async () => {
    const d = sample();
    edit(d, "route.json", (s) => s.replace("Directions from Base A to Base B", "Directions from Base A to Nowhere"));
    await expect(convertTripData(d)).rejects.toThrow(/leg "Directions from Base A to Nowhere" is not a directions folder/);
  });
  it("names a region whose name is not in the Regions folder", async () => {
    const d = sample();
    edit(d, "regions.json", (s) => s.replace('"Town C"', '"Town D"'));
    await expect(convertTripData(d)).rejects.toThrow(/region town-c name "Town D" has no point in the KML Regions folder/);
  });
  it("names a route region missing from regions.json", async () => {
    const d = sample();
    edit(d, "route.json", (s) => s.replace('"region": "base-b"', '"region": "base-z"'));
    await expect(convertTripData(d)).rejects.toThrow(/region "base-z" is not in regions.json/);
  });
  it("rejects a seq gap or duplicate", async () => {
    const d = sample();
    edit(d, "route.json", (s) => s.replace('"seq": 3', '"seq": 4'));
    await expect(convertTripData(d)).rejects.toThrow(/unique and contiguous 1\.\.4 \(expected 3, found 4\)/);
  });
  it("requires a leg on every stop after the first", async () => {
    const d = sample();
    edit(d, "route.json", (s) => s.replace(/, "leg": "Directions from Base B to Base A"/, ""));
    await expect(convertTripData(d)).rejects.toThrow(/seq 4 needs a "leg"/);
  });
  it("requires exactly one KML", async () => {
    const d = sample();
    cpSync(join(d, "kml/sample.kml"), join(d, "kml/second.kml"));
    await expect(convertTripData(d)).rejects.toThrow(/exactly one kml\/\*\.kml, found 2/);
    rmSync(join(d, "kml"), { recursive: true });
    await expect(convertTripData(d)).rejects.toThrow(/exactly one kml\/\*\.kml, found 0/);
  });
  it("writes nothing when the data is bad", async () => {
    const d = sample();
    edit(d, "regions.json", (s) => s.replace('"Town C"', '"Town D"'));
    await expect(convertTripData(d)).rejects.toThrow();
    expect(() => readdirSync(join(d, "processed"))).toThrow();
  });
});

describe("validateTripData script", () => {
  it("passes on converted output and reports per-leg sizes", async () => {
    const d = sample();
    await convertTripData(d);
    const r = await validateTripData(d);
    expect(r.legs).toHaveLength(3);
    expect(r.tooBig).toEqual([]);
    for (const l of r.legs) expect(l.bytes).toBeGreaterThan(l.points * 10);
    const out = execFileSync("node", [join(ROOT, "scripts/validate-trip-data.mjs"), d], { encoding: "utf8" });
    expect(out).toMatch(/01-home-base-a.geojson: \d+ points, INSERT \d+ bytes/);
    expect(out.trim().endsWith("OK")).toBe(true);
  });

  it("fails on invalid processed data (seq gap)", async () => {
    const d = sample();
    await convertTripData(d);
    edit(d, "processed/route.json", (s) => s.replace('"seq":3', '"seq":7'));
    await expect(validateTripData(d)).rejects.toThrow(/contiguous/);
  });

  // A synthetic 12,000-point, ~550 km leg (invented coordinates, see synthetic-leg.ts) sizes the
  // default tolerance: at DEFAULT_TOLERANCE_M it simplifies to a few hundred points and a
  // statement of a few KB, far under D1's limit and the 40 KB target.
  describe("statement size with a 12,000-point leg", () => {
    const longKml = (d: string) => {
      const pts = syntheticLeg();
      const coords = pts.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)},0`).join("\n");
      edit(d, "kml/sample.kml", (s) =>
        s.replace(/(<name>Directions from Home to Base A<\/name>\s*<Placemark>[\s\S]*?<coordinates>)[^<]*/, `$1${coords}`),
      );
    };

    it("default tolerance stays well under 40 KB", async () => {
      const d = sample();
      longKml(d);
      const r = await convertTripData(d);
      expect(r.legs[0].inputPoints).toBe(12_000);
      expect(r.legs[0].points).toBeGreaterThan(50);
      expect(r.legs[0].points).toBeLessThan(1000);
      const v = await validateTripData(d);
      expect(DEFAULT_TOLERANCE_M).toBe(100);
      expect(v.legs[0].bytes).toBeLessThan(40_000);
      expect(v.tooBig).toEqual([]);
    });

    it("unsimplified, the statement exceeds D1's limit and validation fails", async () => {
      const d = sample();
      longKml(d);
      await convertTripData(d, { toleranceM: 0 });
      const v = await validateTripData(d);
      expect(v.legs[0].bytes).toBeGreaterThan(D1_STATEMENT_LIMIT);
      expect(v.tooBig.length).toBe(1);
      expect(() =>
        execFileSync("node", [join(ROOT, "scripts/validate-trip-data.mjs"), d], { stdio: "pipe" }),
      ).toThrow();
    });
  });
});

describe("load-route on processed/", () => {
  it("writes processed/route-v<version>.sql", async () => {
    const d = sample();
    await convertTripData(d);
    execFileSync("node", [join(ROOT, "scripts/load-route.mjs"), d, "--version", "3"], { stdio: "pipe" });
    const sql = read(d, "processed/route-v3.sql");
    expect(sql).toMatch(/^UPDATE route_versions SET active = 0/);
    expect(sql.match(/INSERT INTO stops/g)).toHaveLength(4);
    expect(sql.match(/INSERT INTO route_legs/g)).toHaveLength(3);
  });
});
