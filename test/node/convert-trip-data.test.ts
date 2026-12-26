import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_TOLERANCE_M, convertTripData, parseKml } from "../../scripts/convert-lib.mjs";
import { D1_STATEMENT_LIMIT, validateTripData } from "../../scripts/validate-trip-data.mjs";
import { syntheticLeg } from "./synthetic-leg";

const SAMPLE = fileURLToPath(new URL("../fixtures/trip-data-sample", import.meta.url));
const BROKEN_JOIN = fileURLToPath(new URL("../fixtures/trip-data-broken-join", import.meta.url));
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
  it("reads Stops, Places and directions layers, decoding names and box: descriptions", () => {
    const kml = `<kml><Document>
      <Folder><name>Stops</name>
        <Placemark><name><![CDATA[Town &amp; Co]]></name><description><![CDATA[<p>BOX: 12.5 km</p>]]></description><Point><coordinates>-80.5,41.5,0</coordinates></Point></Placemark>
        <Placemark><name>Plain</name><description>no override</description><Point><coordinates>-80.6,41.6,0</coordinates></Point></Placemark>
      </Folder>
      <Folder><name>Places</name>
        <Placemark><name>Label</name><Point><coordinates>-80.7,41.7,0</coordinates></Point></Placemark>
      </Folder>
      <Folder><name>Directions from A &amp; B to C</name>
        <Placemark><name>route</name><LineString><coordinates>
          -80.0,41.0,0
          -80.1,41.1,0 </coordinates></LineString></Placemark>
        <Placemark><name>A</name><Point><coordinates>-80,41,0</coordinates></Point></Placemark>
      </Folder></Document></kml>`;
    const k = parseKml(kml);
    expect(k.stops).toEqual([
      { name: "Town & Co", lat: 41.5, lon: -80.5, boxKm: 12.5 },
      { name: "Plain", lat: 41.6, lon: -80.6 },
    ]);
    expect(k.places).toEqual([{ name: "Label", lat: 41.7, lon: -80.7 }]);
    expect(k.directions).toEqual([
      {
        name: "Directions from A & B to C",
        lines: [[{ lat: 41, lon: -80 }, { lat: 41.1, lon: -80.1 }]],
        destinations: [{ name: "A", lat: 41, lon: -80 }],
      },
    ]);
  });
  it("requires a Stops folder", () => {
    expect(() => parseKml("<kml><Document></Document></kml>")).toThrow(/no folder named "Stops"/);
  });
});

describe("convertTripData on the sample", () => {
  it("writes processed route, regions and legs", async () => {
    const d = sample();
    const r = await convertTripData(d);
    expect(r.waypoints).toEqual(["Overlook Pass"]);
    expect(r.legs.map((l) => l.file)).toEqual([
      "01-home-base-a.geojson",
      "02-base-a-base-b.geojson",
      "03-base-b-base-a.geojson",
      "04-base-a-base-a.geojson",
    ]);
    // The day-trip leg runs Base A -> Town C -> Base A: one leg, from and to the same stop, via Town C.
    expect(r.legs.map((l) => l.via)).toEqual([[], [], [], ["town-c"]]);
    expect(readdirSync(join(d, "processed/legs")).sort()).toEqual(r.legs.map((l) => l.file));
    for (const l of r.legs) expect(l.points).toBeLessThan(l.inputPoints);

    const route = JSON.parse(read(d, "processed/route.json"));
    expect(route.stops).toEqual([
      { seq: 1, region: "home" },
      { seq: 2, region: "base-a" },
      { seq: 3, region: "base-b" },
      { seq: 4, region: "base-a" },
      { seq: 5, region: "base-a" },
    ]);
    expect(route.legs).toEqual([
      { file: "01-home-base-a.geojson", via: [] },
      { file: "02-base-a-base-b.geojson", via: [] },
      { file: "03-base-b-base-a.geojson", via: [] },
      { file: "04-base-a-base-a.geojson", via: ["town-c"] },
    ]);
    const dayTrip = JSON.parse(read(d, "processed/legs/04-base-a-base-a.geojson"));
    expect(dayTrip.properties).toEqual({ from: "base-a", to: "base-a", via: ["town-c"] });
    const dc = dayTrip.geometry.coordinates;
    expect(dc[0]).toEqual([-81, 41.5]);
    expect(dc).toContainEqual([-80.6, 41.8]); // the day trip's far end is on the leg
    expect(dc[dc.length - 1]).toEqual([-81, 41.5]);

    const regions = JSON.parse(read(d, "processed/regions.json"));
    // home (41.0, -82.0): 20 km box, expanded outward to 0.1 x 0.13 degree cells
    expect(regions[0]).toEqual({ id: "home", name: "Home", kind: "stop", south: 40.9, west: -82.16, north: 41.1, east: -81.77 });
    const size = (r: { north: number; south: number }) => r.north - r.south;
    // "box: 40" on Base B exceeds the 20 km default every other region gets
    expect(size(regions[2])).toBeGreaterThan(size(regions[1]));
    expect(size(regions[3])).toBeCloseTo(size(regions[1]), 5);
    expect(regions.map((r: { id: string }) => r.id)).toEqual(["home", "base-a", "base-b", "town-c"]);
    expect(regions[3]).toMatchObject({ id: "town-c", kind: "place" });
    // the waypoint gets no region, and "Base A, OH" matched the Base A stop
    expect(regions.some((r: { name: string }) => /Overlook/.test(r.name))).toBe(false);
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
    // leg 3 runs through the waypoint without splitting there, and ends where leg 2 started
    const back = JSON.parse(read(d, "processed/legs/03-base-b-base-a.geojson")).geometry.coordinates;
    expect(back[0]).toEqual([-80, 42.5]);
    expect(back).toContainEqual([-80.5, 42.1]);
    expect(back[back.length - 1]).toEqual([-81, 41.5]);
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

  it("--box-km sizes every region without a box: override", async () => {
    const d = sample();
    await convertTripData(d, { boxKm: 60 });
    const regions = JSON.parse(read(d, "processed/regions.json"));
    const size = (r: { north: number; south: number }) => r.north - r.south;
    expect(size(regions[0])).toBeGreaterThan(0.5);
    expect(size(regions[2])).toBeLessThan(size(regions[0])); // box: 40 still wins over --box-km 60
  });

  it("the CLI converts, accepts --tolerance-m and --box-km, and reports", () => {
    const d = sample();
    const out = execFileSync("node", [join(ROOT, "scripts/convert-trip-data.mjs"), d, "--tolerance-m", "50", "--box-km", "25"], { encoding: "utf8" });
    expect(out).toMatch(/tolerance 50 m, box 25 km/);
    expect(out).toMatch(/waypoints.*Overlook Pass/);
    expect(JSON.parse(read(d, "processed/route.json")).legs).toHaveLength(4);
    expect(out).toMatch(/04-base-a-base-a.geojson: \d+ -> \d+ points, via town-c/);
  });
});

describe("KML layouts", () => {
  const dest = (n: string, lon: number, lat: number) => `<Placemark><name>${n}</name><Point><coordinates>${lon},${lat},0</coordinates></Point></Placemark>`;
  const line = (c: string) => `<Placemark><name>l</name><LineString><coordinates>${c}</coordinates></LineString></Placemark>`;
  const stops = `<Folder><name>Stops</name>${dest("Home", -82, 41)}${dest("Base A", -81, 41.5)}${dest("Base B", -80, 42.5)}</Folder>`;
  const run = async (layers: string) => {
    const d = mkdtempSync(join(tmpdir(), "trip-data-"));
    dirs.push(d);
    mkdirSync(join(d, "kml"));
    writeFileSync(join(d, "kml/t.kml"), `<kml><Document>${stops}${layers}</Document></kml>`);
    return convertTripData(d, { toleranceM: 0 });
  };

  it("splits a single LineString at the vertex nearest each destination, in order", async () => {
    // The route passes Base A's point twice (vertices 1 and 3); splitting forward from Home
    // takes the first, so leg 2 starts there. Base B is the last vertex.
    const r = await run(`<Folder><name>L</name>${line("-82,41,0 -81,41.5,0 -80.5,42,0 -81,41.5,0 -80,42.5,0")}
      ${dest("Home", -82, 41)}${dest("Base A", -81, 41.5)}${dest("Base B", -80, 42.5)}</Folder>`);
    expect(r.legs.map((l) => l.inputPoints)).toEqual([2, 4]);
  });
  // Out from Home to Base, a day trip Base -> Town -> City -> Base, then back past Base to End.
  const twice = (order: string[]) => {
    const at: Record<string, string> = { Home: "-80,40", Base: "-80,41", Town: "-79.5,41.5", City: "-79,41", End: "-81,41" };
    const pt = (n: string) => `<Placemark><name>${n}</name><Point><coordinates>${at[n]},0</coordinates></Point></Placemark>`;
    // The first pass misses Base's point by about 1 km; the later pass goes exactly through it.
    const line = "-80,40 -80,40.5 -80,40.99 -79.7,41.3 -79.5,41.5 -79.2,41.2 -79,41 -79.5,41 -80,41 -80.5,41 -81,41";
    const coords = line.split(" ").map((c) => `${c},0`).join(" ");
    return `<kml><Document><Folder><name>Stops</name>${["Home", "Base", "End"].map(pt).join("")}</Folder>
      <Folder><name>Places</name>${["Town", "City"].map(pt).join("")}</Folder>
      <Folder><name>Directions</name><Placemark><name>r</name><LineString><coordinates>${coords}</coordinates></LineString></Placemark>
      ${order.map(pt).join("")}</Folder></Document></kml>`;
  };

  it("splits in order when the line passes nearer a stop on a later visit", async () => {
    const d = sample();
    writeFileSync(join(d, "kml/sample.kml"), twice(["Home", "Base", "Town", "City", "Base", "End"]));
    const out = await convertTripData(d, { toleranceM: 0 });
    expect(out.legs.map((l) => [l.file, l.inputPoints, l.via])).toEqual([
      ["01-home-base.geojson", 3, []],
      ["02-base-base.geojson", 7, ["town", "city"]],
      ["03-base-end.geojson", 3, []],
    ]);
  });

  it("errors when a destination is out of travel order, instead of placing it far from the line", async () => {
    const d = sample();
    writeFileSync(join(d, "kml/sample.kml"), twice(["Home", "Town", "Base", "City", "Base", "Town", "End"]));
    await expect(convertTripData(d)).rejects.toThrow(/not pass within 5 km of destination \d, "(Town|Base|City)"/);
  });

  it("uses the line ends when there is one LineString per segment", async () => {
    const r = await run(`<Folder><name>L</name>${line("-82,41,0 -81.5,41.2,0 -81,41.5,0")}${line("-81,41.5,0 -80,42.5,0")}
      ${dest("Home", -82, 41)}${dest("Base A", -81, 41.5)}${dest("Base B", -80, 42.5)}</Folder>`);
    expect(r.legs.map((l) => l.inputPoints)).toEqual([3, 2]);
  });
  it("joins consecutive layers, including a name like \"Base A, ON\"", async () => {
    const r = await run(`<Folder><name>L1</name>${line("-82,41,0 -81,41.5,0")}${dest("Home", -82, 41)}${dest("Base A", -81, 41.5)}</Folder>
      <Folder><name>L2</name>${line("-81,41.5,0 -80,42.5,0")}${dest("Base A, ON", -81, 41.5)}${dest("Base B", -80, 42.5)}</Folder>`);
    expect(r.legs).toHaveLength(2);
  });
  it("records Places destinations between two stops as the leg's via, in order, not as stops", async () => {
    const d = mkdtempSync(join(tmpdir(), "trip-data-"));
    dirs.push(d);
    mkdirSync(join(d, "kml"));
    const places = `<Folder><name>Places</name>${dest("Town X", -81.6, 41.2)}${dest("Town Y", -81.3, 41.4)}</Folder>`;
    writeFileSync(
      join(d, "kml/t.kml"),
      `<kml><Document>${stops}${places}<Folder><name>L</name>${line("-82,41,0 -81.6,41.2,0 -81.3,41.4,0 -81,41.5,0 -80,42.5,0")}
        ${dest("Home", -82, 41)}${dest("Town X", -81.6, 41.2)}${dest("Town Y, ON", -81.3, 41.4)}${dest("Base A", -81, 41.5)}${dest("Roadside", -80.5, 42)}${dest("Base B", -80, 42.5)}</Folder></Document></kml>`,
    );
    const r = await convertTripData(d, { toleranceM: 0 });
    expect(r.legs.map((l) => [l.file, l.via])).toEqual([
      ["01-home-base-a.geojson", ["town-x", "town-y"]],
      ["02-base-a-base-b.geojson", []], // a waypoint is not a via
    ]);
    expect(r.waypoints).toEqual(["Roadside"]);
  });
  it("errors when two layers do not join", async () => {
    await expect(
      run(`<Folder><name>L1</name>${line("-82,41,0 -81,41.5,0")}${dest("Home", -82, 41)}${dest("Base A", -81, 41.5)}</Folder>
        <Folder><name>L2</name>${line("-80,42.5,0 -82,41,0")}${dest("Base B", -80, 42.5)}${dest("Home", -82, 41)}</Folder>`),
    ).rejects.toThrow(/do not join: "L1" ends at "Base A" but "L2" starts at "Base B"/);
  });
  it("errors on a LineString count that fits neither layout", async () => {
    await expect(
      run(`<Folder><name>L</name>${line("-82,41,0 -81,41.5,0")}${line("-81,41.5,0 -80,42.5,0")}${line("-80,42.5,0 -80,43,0")}
        ${dest("Home", -82, 41)}${dest("Base A", -81, 41.5)}${dest("Base B", -80, 42.5)}</Folder>`),
    ).rejects.toThrow(/3 LineStrings for 3 destinations/);
  });
  it("errors when fewer than two destinations are stops", async () => {
    await expect(
      run(`<Folder><name>L</name>${line("-82,41,0 -81,41.5,0")}${dest("Home", -82, 41)}${dest("Nowhere", -81, 41.5)}</Folder>`),
    ).rejects.toThrow(/fewer than 2 destinations that are in the Stops layer/);
  });
  it("errors when there is no directions layer", async () => {
    await expect(run("")).rejects.toThrow(/no directions layer/);
  });
  it("errors on two stops that make the same region id", async () => {
    const d = sample();
    edit(d, "kml/sample.kml", (s) => s.replace("<name>Base B</name>\n      <description>", "<name>Base-A</name>\n      <description>"));
    await expect(convertTripData(d)).rejects.toThrow(/both make region id "base-a"/);
  });
});

describe("authoring errors", () => {
  it("names the broken join in the fixture", async () => {
    const d = mkdtempSync(join(tmpdir(), "trip-data-"));
    dirs.push(d);
    cpSync(BROKEN_JOIN, d, { recursive: true });
    await expect(convertTripData(d)).rejects.toThrow(
      /do not join: "Directions from Home to Base A" ends at "Base A" but "Directions from Base B to Home" starts at "Base B"/,
    );
    expect(() => readdirSync(join(d, "processed"))).toThrow();
  });
  it("requires exactly one KML", async () => {
    const d = sample();
    cpSync(join(d, "kml/sample.kml"), join(d, "kml/second.kml"));
    await expect(convertTripData(d)).rejects.toThrow(/exactly one kml\/\*\.kml, found 2/);
    rmSync(join(d, "kml"), { recursive: true });
    await expect(convertTripData(d)).rejects.toThrow(/exactly one kml\/\*\.kml, found 0/);
  });
  it("ignores authored route.json and regions.json", async () => {
    const d = sample();
    writeFileSync(join(d, "route.json"), "not json");
    writeFileSync(join(d, "regions.json"), "not json");
    await expect(convertTripData(d)).resolves.toBeDefined();
  });
  it("rejects a non-positive box size", async () => {
    await expect(convertTripData(sample(), { boxKm: 0 })).rejects.toThrow(/box size/);
  });
});

describe("validateTripData script", () => {
  it("passes on converted output and reports per-leg sizes", async () => {
    const d = sample();
    await convertTripData(d);
    const r = await validateTripData(d);
    expect(r.legs).toHaveLength(4);
    expect(r.tooBig).toEqual([]);
    for (const l of r.legs) expect(l.bytes).toBeGreaterThan(l.points * 10);
    const out = execFileSync("node", [join(ROOT, "scripts/validate-trip-data.mjs"), d], { encoding: "utf8" });
    expect(out).toMatch(/01-home-base-a.geojson: \d+ points, INSERT \d+ bytes/);
    expect(out).toMatch(/waypoints.*Overlook Pass/);
    expect(r.waypoints).toEqual(["Overlook Pass"]);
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
    // Home and Base A sit at the ends of the synthetic leg, so the one LineString is one leg.
    const longKml = (d: string) => {
      const pts = syntheticLeg();
      const coords = pts.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)},0`).join("\n");
      const pt = (n: string, p: { lat: number; lon: number }) =>
        `<Placemark><name>${n}</name><Point><coordinates>${p.lon},${p.lat},0</coordinates></Point></Placemark>`;
      const [a, b] = [pts[0], pts[pts.length - 1]];
      writeFileSync(
        join(d, "kml/sample.kml"),
        `<kml><Document><Folder><name>Stops</name>${pt("Home", a)}${pt("Base A", b)}</Folder>
        <Folder><name>L</name><Placemark><name>l</name><LineString><coordinates>${coords}</coordinates></LineString></Placemark>
        ${pt("Home", a)}${pt("Base A", b)}</Folder></Document></kml>`,
      );
    };

    it("default tolerance stays well under 40 KB", async () => {
      const d = sample();
      longKml(d);
      const r = await convertTripData(d);
      expect(r.legs).toHaveLength(1);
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
    expect(sql.match(/INSERT INTO stops/g)).toHaveLength(5);
    expect(sql.match(/INSERT INTO route_legs/g)).toHaveLength(4);
    // via rides in the leg's row as a JSON array, NULL when the leg has none
    const legRows = sql.split("\n").filter((l) => l.startsWith("INSERT INTO route_legs"));
    expect(legRows.map((l) => l.endsWith(", NULL);"))).toEqual([true, true, true, false]);
    expect(legRows[3]).toMatch(/'04-base-a-base-a.geojson'.*, '\["town-c"\]'\);$/);
  });
});
