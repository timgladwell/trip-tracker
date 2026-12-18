// Stage 2 of docs/runbooks/load-trip-data.md: authored files + My Maps KML -> processed/.
//
// KML is read with a small dependency-free scanner rather than an XML library: the one shape
// we need (Folders of Placemarks holding a Point or a LineString) is flat and regular, a
// parser dependency would be one more thing to install for a throwaway repo, and the
// scanner's failure modes are all loud (a missing folder or placemark is an error).
//
// Output is deterministic: stable key order, coordinates rounded to 5 decimals (~1 m),
// two-space layout fixed here, trailing newline. A rerun with unchanged input writes the
// same bytes.
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { importTs } from './ts-bundle.mjs';

/**
 * Default Douglas-Peucker tolerance in metres. Chosen on a synthetic 12,000-point, ~550 km
 * leg (test/node/synthetic-leg.ts): see the numbers in test/node/convert-trip-data.test.ts,
 * which fails if a leg's INSERT approaches D1's 100,000-byte statement limit.
 */
export const DEFAULT_TOLERANCE_M = 100;
export const DEFAULT_SIZE_KM = { stop: 20, place: 30 };
const KM_PER_DEG = 111.195;

const round5 = (x) => Math.round(x * 1e5) / 1e5;

function decode(s) {
  return s
    .replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}
const firstTag = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`));
  return m ? m[1] : null;
};

function parseCoords(text, where) {
  const pts = text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => {
      const [lon, lat] = t.split(',').map(Number);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
        throw new Error(`${where}: bad coordinate "${t}" (expected lon,lat[,alt])`);
      }
      return { lat, lon };
    });
  return pts;
}

/**
 * Parse a My Maps KML export into { regions: Map<name, {lat, lon}>, legs: Map<folder name,
 * LatLon[]> }. Folder `Regions` holds the region points; every other folder holding a
 * LineString placemark is a directions folder keyed by its name.
 */
export function parseKml(xml) {
  const regions = new Map();
  const legs = new Map();
  let sawRegions = false;
  for (const m of xml.matchAll(/<Folder(?:\s[^>]*)?>([\s\S]*?)<\/Folder>/g)) {
    const body = m[1];
    const placemarks = [...body.matchAll(/<Placemark(?:\s[^>]*)?>([\s\S]*?)<\/Placemark>/g)].map(
      (p) => p[1],
    );
    const nameOf = (s) => {
      const t = firstTag(s, 'name');
      return t === null ? null : decode(t);
    };
    // The folder's own name is the first <name> before its first placemark.
    const head = body.split(/<Placemark/)[0];
    const folder = nameOf(head);
    if (folder === null) continue;
    if (folder === 'Regions') {
      sawRegions = true;
      for (const pm of placemarks) {
        const name = nameOf(pm);
        const pt = firstTag(pm, 'Point');
        if (name === null || pt === null) continue;
        if (regions.has(name)) throw new Error(`KML: Regions folder has two points named "${name}"`);
        const [c] = parseCoords(firstTag(pt, 'coordinates') ?? '', `KML region "${name}"`);
        if (!c) throw new Error(`KML: region "${name}" has no coordinates`);
        regions.set(name, c);
      }
    } else {
      for (const pm of placemarks) {
        const ls = firstTag(pm, 'LineString');
        if (ls === null) continue;
        if (legs.has(folder)) throw new Error(`KML: two directions folders named "${folder}"`);
        const coords = parseCoords(firstTag(ls, 'coordinates') ?? '', `KML folder "${folder}"`);
        if (coords.length < 2) throw new Error(`KML: folder "${folder}" has a LineString with under 2 points`);
        legs.set(folder, coords);
      }
    }
  }
  if (!sawRegions) throw new Error('KML: no folder named "Regions"');
  return { regions, legs };
}

const pad2 = (n) => String(n).padStart(2, '0');

const jsonLines = (items) => '[\n' + items.map((i) => '  ' + JSON.stringify(i)).join(',\n') + '\n]\n';

function legFile(coords, from, to) {
  const head = `{"type":"Feature","properties":{"from":${JSON.stringify(from)},"to":${JSON.stringify(to)}},"geometry":{"type":"LineString","coordinates":[\n`;
  return head + coords.map((c) => `[${c[0]},${c[1]}]`).join(',\n') + '\n]}}\n';
}

/** Region box centred on the point, `sizeKm` across, expanded outward to the public grid. */
export function regionBox(region, point, sizeKm, alignToPublicGrid) {
  const half = sizeKm / 2;
  const dLat = half / KM_PER_DEG;
  const dLon = half / (KM_PER_DEG * Math.cos((point.lat * Math.PI) / 180));
  const a = alignToPublicGrid({
    id: region.id,
    name: region.name,
    kind: region.kind,
    south: point.lat - dLat,
    west: point.lon - dLon,
    north: point.lat + dLat,
    east: point.lon + dLon,
  });
  return {
    id: a.id,
    name: a.name,
    kind: a.kind,
    south: round5(a.south),
    west: round5(a.west),
    north: round5(a.north),
    east: round5(a.east),
  };
}

/**
 * Convert <dir>/{kml,route.json,regions.json} into <dir>/processed/. Returns a summary.
 * Throws on any authored-data problem; nothing is written before everything checks out.
 */
export async function convertTripData(dir, { toleranceM = DEFAULT_TOLERANCE_M } = {}) {
  if (!(toleranceM >= 0)) throw new Error('tolerance must be a number of metres >= 0');
  const { simplify } = await importTs('worker/geo.ts');
  const { alignToPublicGrid } = await importTs('worker/route.ts');

  const kmls = (await readdir(join(dir, 'kml')).catch(() => [])).filter((f) => f.endsWith('.kml'));
  if (kmls.length !== 1) {
    throw new Error(`expected exactly one kml/*.kml, found ${kmls.length}`);
  }
  const kml = parseKml(await readFile(join(dir, 'kml', kmls[0]), 'utf8'));

  const readJson = async (f) => {
    try {
      return JSON.parse(await readFile(join(dir, f), 'utf8'));
    } catch (e) {
      throw new Error(`${f}: ${e.message}`);
    }
  };
  const route = await readJson('route.json');
  const regions = await readJson('regions.json');

  if (!Array.isArray(regions)) throw new Error('regions.json must be an array');
  const byId = new Map();
  for (const r of regions) {
    if (typeof r?.id !== 'string' || typeof r.name !== 'string') {
      throw new Error('regions.json: every entry needs a string id and name');
    }
    if (r.kind !== 'stop' && r.kind !== 'place') {
      throw new Error(`regions.json: region ${r.id} kind must be "stop" or "place"`);
    }
    if (r.sizeKm !== undefined && !(typeof r.sizeKm === 'number' && r.sizeKm > 0)) {
      throw new Error(`regions.json: region ${r.id} sizeKm must be a positive number`);
    }
    if (byId.has(r.id)) throw new Error(`regions.json: duplicate id ${r.id}`);
    byId.set(r.id, r);
  }

  if (!Array.isArray(route) || route.length < 2) throw new Error('route.json must be an array of at least 2 entries');
  const stops = route.slice().sort((a, b) => a?.seq - b?.seq);
  stops.forEach((s, i) => {
    if (typeof s?.region !== 'string') throw new Error(`route.json: entry ${i} needs a region id`);
    if (s.seq !== i + 1) {
      throw new Error(`route.json: seq values must be unique and contiguous 1..${stops.length} (expected ${i + 1}, found ${s.seq})`);
    }
    if (!byId.has(s.region)) throw new Error(`route.json: seq ${s.seq} region "${s.region}" is not in regions.json`);
    if (i > 0 && typeof s.leg !== 'string') {
      throw new Error(`route.json: seq ${s.seq} needs a "leg" naming its KML directions folder`);
    }
  });

  const boxes = regions.map((r) => {
    const point = kml.regions.get(r.name);
    if (!point) throw new Error(`regions.json: region ${r.id} name "${r.name}" has no point in the KML Regions folder`);
    return regionBox(r, point, r.sizeKm ?? DEFAULT_SIZE_KM[r.kind], alignToPublicGrid);
  });

  const legs = [];
  for (let i = 1; i < stops.length; i++) {
    const coords = kml.legs.get(stops[i].leg);
    if (!coords) throw new Error(`route.json: seq ${stops[i].seq} leg "${stops[i].leg}" is not a directions folder in the KML`);
    const from = stops[i - 1].region;
    const to = stops[i].region;
    const simplified = simplify(coords, toleranceM).map((c) => [round5(c.lon), round5(c.lat)]);
    legs.push({
      file: `${pad2(i)}-${from}-${to}.geojson`,
      text: legFile(simplified, from, to),
      points: simplified.length,
      inputPoints: coords.length,
    });
  }

  const out = join(dir, 'processed');
  await mkdir(join(out, 'legs'), { recursive: true });
  for (const f of await readdir(join(out, 'legs'))) {
    if (f.endsWith('.geojson')) await rm(join(out, 'legs', f));
  }
  for (const l of legs) await writeFile(join(out, 'legs', l.file), l.text);
  await writeFile(join(out, 'regions.json'), jsonLines(boxes));
  await writeFile(
    join(out, 'route.json'),
    '{\n  "stops": ' +
      jsonLines(stops.map((s) => ({ seq: s.seq, region: s.region }))).replace(/\n$/, '').replace(/\n/g, '\n  ') +
      ',\n  "legs": ' +
      JSON.stringify(legs.map((l) => l.file), null, 2).replace(/\n/g, '\n  ') +
      '\n}\n',
  );
  return { legs: legs.map(({ file, points, inputPoints }) => ({ file, points, inputPoints })), regions: boxes.length };
}
