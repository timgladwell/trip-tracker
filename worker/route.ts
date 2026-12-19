// Route data model: trip-data format, validation, SQL for a route version, cached loader.
//
// TRIP-DATA FORMAT: the `processed/` directory of the private trip-data repo, written by
// scripts/convert-trip-data.mjs from the My Maps KML (see docs/runbooks/load-trip-data.md
// for the whole pipeline and the authored format).
//
//   processed/route.json
//                  { "stops": [{ "seq": 1, "region": "<regionId>" }, ...], "legs": ["<file>.geojson", ...] }
//                  seq must be exactly 1..n, unique; stops are ordered by seq (array position is
//                  not trusted). legs.length === stops.length - 1; leg i runs from the stop with
//                  seq i+1 to the stop with seq i+2. A region id may appear more than once
//                  (e.g. a base visited twice). A leg entry is a file name, or
//                  { "file", "via": ["<regionId>", ...] }: `via` is the ordered list of
//                  day-trip destinations (regions of kind "place") the leg passes through
//                  between its two stops, so Pickering -> Newmarket -> Pickering is one leg,
//                  not two. Absent means none (every route version loaded before #107).
//   processed/legs/<file>.geojson
//                  A GeoJSON Feature or FeatureCollection containing exactly one LineString,
//                  coordinates in [lon, lat] order. The converter also writes the leg's
//                  from, to and via in the Feature's properties, for people; the loader
//                  reads `via` from route.json only.
//   processed/regions.json
//                  [{ "id", "name", "kind": "stop" | "place", "south", "west", "north", "east" }]
//                  Every region in route.json stops must exist here with kind "stop".
//                  Boxes are expanded outward to public-grid cell edges when loaded.
//
// This file has no Workers runtime imports (D1Database is a type only), so
// scripts/load-route.mjs bundles it with esbuild and shares the exact same logic.

import {
  prepareRoute,
  routeLength,
  snapPublic,
  type LatLon,
  type PreparedRoute,
  type Region,
} from './geo';

export type RouteStop = { seq: number; region: string };
export type RouteLegEntry = string | { file: string; via?: string[] };
export type RouteJson = { stops: RouteStop[]; legs: RouteLegEntry[] };

/** Raw input: parsed route.json, parsed regions.json, and parsed legs keyed by file name. */
export type TripData = {
  route: RouteJson;
  regions: Region[];
  legs: Record<string, unknown>;
};

/** `route.stops` is ordered by seq and `route.legs` by leg position. */
export type ValidTripData = {
  route: { stops: string[]; legs: string[]; via: string[][] };
  regions: Region[];
  legCoords: LatLon[][];
};

export type Statement = { sql: string; params: (string | number | null)[] };

export type StopRow = { seq: number; regionId: string; routeM: number };

/** Leg `seq` runs from stops[seq] to stops[seq + 1]; `via` are region ids of kind "place". */
export type LegRow = { id: string; via: string[] };

export type ActiveRoute = {
  version: number;
  route: PreparedRoute;
  stops: StopRow[];
  legs: LegRow[];
  regions: Region[];
};

const LAT_STEP = 0.1;
const LON_STEP = 0.13;
const EPS = 1e-7;
const round9 = (x: number): number => Math.round(x * 1e9) / 1e9;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function extractLineString(file: string, geo: unknown): [number, number][] {
  const lines: unknown[] = [];
  const visit = (g: unknown): void => {
    if (!isObj(g)) return;
    if (g.type === 'FeatureCollection' && Array.isArray(g.features)) g.features.forEach(visit);
    else if (g.type === 'Feature') visit(g.geometry);
    else if (g.type === 'LineString') lines.push(g.coordinates);
  };
  visit(geo);
  if (lines.length !== 1) {
    throw new Error(`leg ${file}: expected exactly one LineString, found ${lines.length}`);
  }
  const coords = lines[0];
  if (!Array.isArray(coords) || coords.length < 2) {
    throw new Error(`leg ${file}: LineString must have at least 2 coordinates`);
  }
  coords.forEach((c, i) => {
    if (
      !Array.isArray(c) ||
      c.length < 2 ||
      typeof c[0] !== 'number' ||
      typeof c[1] !== 'number' ||
      !Number.isFinite(c[0]) ||
      !Number.isFinite(c[1])
    ) {
      throw new Error(`leg ${file}: coordinate ${i} is not a [lon, lat] number pair`);
    }
    if (Math.abs(c[0]) > 180 || Math.abs(c[1]) > 90) {
      throw new Error(`leg ${file}: coordinate ${i} is out of range (expected [lon, lat])`);
    }
  });
  return (coords as number[][]).map((c) => [c[0], c[1]]);
}

export function validateTripData(input: unknown): ValidTripData {
  if (!isObj(input)) throw new Error('trip data must be an object');
  const { route, regions, legs } = input;

  if (!isObj(route)) throw new Error('route.json must be an object');
  const { stops, legs: legFiles } = route;
  if (
    !Array.isArray(stops) ||
    !stops.every((s) => isObj(s) && typeof s.region === 'string' && typeof s.seq === 'number')
  ) {
    throw new Error('route.json: stops must be an array of { seq, region } objects');
  }
  const ordered = (stops as RouteStop[]).slice().sort((a, b) => a.seq - b.seq);
  ordered.forEach((s, i) => {
    if (s.seq !== i + 1) {
      throw new Error(
        `route.json: stop seq values must be unique and contiguous 1..${ordered.length} (expected ${i + 1}, found ${s.seq})`,
      );
    }
  });
  const stopIds = ordered.map((s) => s.region);
  const legEntry = (e: unknown): { file: string; via: string[] } | null => {
    if (typeof e === 'string') return { file: e, via: [] };
    if (isObj(e) && typeof e.file === 'string') {
      const via = e.via ?? [];
      if (Array.isArray(via) && via.every((v) => typeof v === 'string')) return { file: e.file, via: via as string[] };
    }
    return null;
  };
  const entries = Array.isArray(legFiles) ? legFiles.map(legEntry) : [];
  if (!Array.isArray(legFiles) || entries.some((e) => e === null)) {
    throw new Error('route.json: legs must be an array of file names or { file, via: [region ids] } objects');
  }
  const legNames = (entries as { file: string; via: string[] }[]).map((e) => e.file);
  const legVia = (entries as { file: string; via: string[] }[]).map((e) => e.via);
  if (stops.length < 2) throw new Error('route.json: need at least 2 stops');
  if (legFiles.length !== stops.length - 1) {
    throw new Error(
      `route.json: legs.length (${legFiles.length}) must equal stops.length - 1 (${stops.length - 1})`,
    );
  }

  if (!Array.isArray(regions)) throw new Error('regions.json must be an array');
  const byId = new Map<string, Region>();
  regions.forEach((r, i) => {
    if (!isObj(r)) throw new Error(`regions.json[${i}]: must be an object`);
    if (typeof r.id !== 'string' || r.id === '') throw new Error(`regions.json[${i}]: id is required`);
    if (typeof r.name !== 'string' || r.name === '') {
      throw new Error(`region ${r.id}: name is required`);
    }
    if (r.kind !== 'stop' && r.kind !== 'place') {
      throw new Error(`region ${r.id}: kind must be "stop" or "place"`);
    }
    for (const k of ['south', 'west', 'north', 'east'] as const) {
      if (typeof r[k] !== 'number' || !Number.isFinite(r[k])) {
        throw new Error(`region ${r.id}: ${k} must be a finite number`);
      }
    }
    const b = r as unknown as Region;
    if (b.north <= b.south) throw new Error(`region ${b.id}: north must be greater than south`);
    if (b.east <= b.west) throw new Error(`region ${b.id}: east must be greater than west`);
    if (b.south < -90 || b.north > 90 || b.west < -180 || b.east > 180) {
      throw new Error(`region ${b.id}: bounds out of range`);
    }
    if (byId.has(b.id)) throw new Error(`regions.json: duplicate region id ${b.id}`);
    byId.set(b.id, b);
  });

  for (const id of stopIds) {
    const r = byId.get(id);
    if (!r) throw new Error(`route.json: stop ${id} has no region in regions.json`);
    if (r.kind !== 'stop') {
      throw new Error(`route.json: stop ${id} must have kind "stop" but has kind "${r.kind}"`);
    }
  }

  legVia.forEach((via, i) => {
    for (const id of via) {
      const r = byId.get(id);
      if (!r) throw new Error(`route.json: leg ${legNames[i]} goes via ${id}, which has no region in regions.json`);
      if (r.kind !== 'place') {
        throw new Error(`route.json: leg ${legNames[i]} goes via ${id}, which must have kind "place" but has kind "${r.kind}"`);
      }
    }
  });

  if (!isObj(legs)) throw new Error('legs must be an object keyed by file name');
  const legCoords = legNames.map((file) => {
    if (!(file in legs)) throw new Error(`leg file ${file} listed in route.json is missing`);
    return extractLineString(file, legs[file]).map(([lon, lat]) => ({ lat, lon }));
  });

  return {
    route: { stops: stopIds, legs: legNames, via: legVia },
    regions: regions as Region[],
    legCoords,
  };
}

/** Expand a region outward to public-grid cell edges so a public cell is never split by it. */
export function alignToPublicGrid(r: Region): Region {
  return {
    ...r,
    south: round9(Math.floor(r.south / LAT_STEP + EPS) * LAT_STEP),
    north: round9(Math.ceil(r.north / LAT_STEP - EPS) * LAT_STEP),
    west: round9(Math.floor(r.west / LON_STEP + EPS) * LON_STEP),
    east: round9(Math.ceil(r.east / LON_STEP - EPS) * LON_STEP),
  };
}

/** Join leg coordinates in order, dropping a leg's first point if it repeats the previous end. */
function concatLegs(legCoords: LatLon[][]): { coords: LatLon[]; legEndIdx: number[] } {
  const coords: LatLon[] = [];
  const legEndIdx: number[] = [];
  for (const leg of legCoords) {
    const prev = coords[coords.length - 1];
    const start = prev && prev.lat === leg[0].lat && prev.lon === leg[0].lon ? 1 : 0;
    for (let i = start; i < leg.length; i++) coords.push(leg[i]);
    legEndIdx.push(coords.length - 1);
  }
  return { coords, legEndIdx };
}

export function buildRouteStatements(
  tripData: TripData,
  version: number,
  loadedAt: number,
): Statement[] {
  const v = validateTripData(tripData);
  const out: Statement[] = [];

  out.push({ sql: 'UPDATE route_versions SET active = 0 WHERE active = 1', params: [] });
  out.push({
    sql: 'INSERT INTO route_versions (version, loaded_at, active) VALUES (?, ?, 1)',
    params: [version, loadedAt],
  });

  v.legCoords.forEach((leg, i) => {
    const compact = JSON.stringify(leg.map((p) => [p.lon, p.lat]));
    out.push({
      sql: 'INSERT INTO route_legs (version, seq, leg_id, geojson, length_m, via) VALUES (?, ?, ?, ?, ?, ?)',
      params: [
        version,
        i,
        v.route.legs[i],
        compact,
        routeLength(prepareRoute(leg)),
        // NULL, not "[]", when there is none: the same as a route loaded before the column existed.
        v.route.via[i].length ? JSON.stringify(v.route.via[i]) : null,
      ],
    });
  });

  const { coords, legEndIdx } = concatLegs(v.legCoords);
  const full = prepareRoute(coords);
  v.route.stops.forEach((regionId, k) => {
    const routeM = k === 0 ? 0 : full.cum[legEndIdx[k - 1]];
    out.push({
      sql: 'INSERT INTO stops (version, seq, region_id, route_m) VALUES (?, ?, ?, ?)',
      params: [version, k, regionId, routeM],
    });
  });

  for (const r of v.regions) {
    const a = alignToPublicGrid(r);
    out.push({
      sql: 'INSERT INTO regions (version, id, name, kind, south, west, north, east) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      params: [version, a.id, a.name, a.kind, a.south, a.west, a.north, a.east],
    });
  }
  return out;
}

let cache: ActiveRoute | null = null;

/** Test hook: forget the cached route. */
export function clearRouteCache(): void {
  cache = null;
}

export async function loadActiveRoute(db: D1Database): Promise<ActiveRoute | null> {
  const active = await db
    .prepare('SELECT version FROM route_versions WHERE active = 1 ORDER BY version DESC LIMIT 1')
    .first<{ version: number }>();
  if (!active) {
    cache = null;
    return null;
  }
  if (cache && cache.version === active.version) return cache;

  const version = active.version;
  const [legs, stops, regions] = await db.batch([
    db.prepare('SELECT geojson, leg_id, via FROM route_legs WHERE version = ? ORDER BY seq').bind(version),
    db
      .prepare('SELECT seq, region_id, route_m FROM stops WHERE version = ? ORDER BY seq')
      .bind(version),
    db
      .prepare(
        'SELECT id, name, kind, south, west, north, east FROM regions WHERE version = ? ORDER BY id',
      )
      .bind(version),
  ]);

  const legCoords = (legs.results as { geojson: string }[]).map((row) =>
    (JSON.parse(row.geojson) as [number, number][]).map(([lon, lat]) => ({ lat, lon })),
  );
  const legRows = (legs.results as { leg_id: string; via: string | null }[]).map((row) => ({
    id: row.leg_id,
    via: row.via ? (JSON.parse(row.via) as string[]) : [],
  }));
  const { coords } = concatLegs(legCoords);
  cache = {
    version,
    route: prepareRoute(coords),
    stops: (stops.results as { seq: number; region_id: string; route_m: number }[]).map((s) => ({
      seq: s.seq,
      regionId: s.region_id,
      routeM: s.route_m,
    })),
    legs: legRows,
    regions: regions.results as Region[],
  };
  return cache;
}

// Re-exported so callers needing the public snap alongside the route have one import.
export { snapPublic };
