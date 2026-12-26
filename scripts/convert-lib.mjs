// Stage 2 of docs/runbooks/load-trip-data.md: the My Maps KML -> processed/. The KML is the
// only authored input; nothing is read from route.json or regions.json.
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
/** Default region box edge in km, for every region; a `box: <km>` description overrides it. */
export const DEFAULT_BOX_KM = 20;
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
  return text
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
}

/**
 * Parse a My Maps KML export (conventions: docs/runbooks/load-trip-data.md stage 1) into
 *   { stops: [{name, lat, lon, boxKm?}], places: [...same], directions: [{name, lines, destinations}] }
 * Layers are `<Folder><name>LAYER</name>...`. `Stops` and `Places` are identified by exact
 * folder name; every other folder holding at least one LineString is a directions layer, in
 * document order. Its `lines` are its LineStrings (each a LatLon[]) and its `destinations` are
 * its Point placemarks, in document order. `boxKm` comes from `box: <km>` (case-insensitive) in
 * a Stops/Places placemark's description, which may be CDATA/HTML.
 */
export function parseKml(xml) {
  const out = { stops: [], places: [], directions: [] };
  let sawStops = false;
  for (const m of xml.matchAll(/<Folder(?:\s[^>]*)?>([\s\S]*?)<\/Folder>/g)) {
    const body = m[1];
    const nameOf = (s) => {
      const t = firstTag(s, 'name');
      return t === null ? null : decode(t);
    };
    // The folder's own name is the first <name> before its first placemark.
    const folder = nameOf(body.split(/<Placemark/)[0]);
    if (folder === null) continue;
    const placemarks = [...body.matchAll(/<Placemark(?:\s[^>]*)?>([\s\S]*?)<\/Placemark>/g)].map((p) => p[1]);
    const points = [];
    const lines = [];
    for (const pm of placemarks) {
      const name = nameOf(pm);
      const pt = firstTag(pm, 'Point');
      const ls = firstTag(pm, 'LineString');
      if (ls !== null) {
        const c = parseCoords(firstTag(ls, 'coordinates') ?? '', `KML folder "${folder}"`);
        if (c.length < 2) throw new Error(`KML: folder "${folder}" has a LineString with under 2 points`);
        lines.push(c);
      } else if (pt !== null && name !== null) {
        const [c] = parseCoords(firstTag(pt, 'coordinates') ?? '', `KML point "${name}"`);
        if (!c) throw new Error(`KML: point "${name}" has no coordinates`);
        const desc = firstTag(pm, 'description');
        const text = desc === null ? '' : decode(decode(desc)).replace(/<[^>]*>/g, ' ');
        const box = text.match(/box:\s*(\d+(?:\.\d+)?)/i);
        points.push({ name, ...c, ...(box ? { boxKm: Number(box[1]) } : {}) });
      }
    }
    if (folder === 'Stops' || folder === 'Places') {
      if (folder === 'Stops') sawStops = true;
      out[folder.toLowerCase()].push(...points);
    } else if (lines.length > 0) {
      out.directions.push({ name: folder, lines, destinations: points });
    }
  }
  if (!sawStops) throw new Error('KML: no folder named "Stops"');
  return out;
}

const regionId = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/**
 * Match a destination to a Stops/Places point: exact after trimming, or, because My Maps
 * names directions endpoints like "Base A, ON", the destination name starting with the point's
 * name followed by ",". Stops are tried before Places; the longest matching name wins.
 */
function matchPoint(dest, points) {
  const d = dest.trim();
  let best = null;
  for (const p of points) {
    const n = p.name.trim();
    if ((d === n || d.startsWith(n + ',')) && (!best || n.length > best.name.trim().length)) best = p;
  }
  return best;
}

const sqDist = (a, b) => {
  const k = Math.cos((a.lat * Math.PI) / 180);
  return ((a.lat - b.lat) ** 2) + ((a.lon - b.lon) * k) ** 2;
};
const same = (a, b) => a.lat === b.lat && a.lon === b.lon;

/** Distance from p to the line on either side of vertex v (My Maps can leave long gaps between vertices). */
function offLineKm(coords, v, p) {
  const k = Math.cos((p.lat * Math.PI) / 180);
  let best = sqDist(p, coords[v]);
  for (const i of [v - 1, v]) {
    const [a, b] = [coords[i], coords[i + 1]];
    if (!a || !b) continue;
    const [dx, dy] = [(b.lon - a.lon) * k, b.lat - a.lat];
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) continue;
    const t = Math.max(0, Math.min(1, ((p.lon - a.lon) * k * dx + (p.lat - a.lat) * dy) / len2));
    best = Math.min(best, sqDist(p, { lat: a.lat + t * (b.lat - a.lat), lon: a.lon + t * (b.lon - a.lon) }));
  }
  return Math.sqrt(best) * KM_PER_DEG;
}

/** A destination farther than this from the line at its split was matched wrongly, or is out of order. */
const MAX_SPLIT_KM = 5;

/**
 * The vertex each destination splits a single line at: in travel order, the first at the line's
 * start and the last at its end, with the smallest total squared distance over all of them.
 * Placed together, not one at a time: where the line passes a town twice, that town's nearest
 * vertex can be on the later pass, which leaves the destinations between the passes nowhere to go.
 * Equal totals take the earlier vertex.
 */
function splitVertices(coords, dests) {
  const n = coords.length;
  // best[v]: smallest total for the destinations so far with the latest at a vertex <= v;
  // from[i][v]: the vertex destination i takes to achieve it.
  let best = new Float64Array(n); // destination 0 is at vertex 0
  const from = [new Int32Array(n)];
  for (let i = 1; i < dests.length - 1; i++) {
    const next = new Float64Array(n);
    const at = new Int32Array(n);
    for (let v = 0; v < n; v++) {
      const cost = best[v] + sqDist(coords[v], dests[i]);
      if (v > 0 && next[v - 1] <= cost) {
        next[v] = next[v - 1];
        at[v] = at[v - 1];
      } else {
        next[v] = cost;
        at[v] = v;
      }
    }
    best = next;
    from.push(at);
  }
  const idx = new Array(dests.length);
  idx[0] = 0;
  idx[dests.length - 1] = n - 1;
  for (let i = dests.length - 2, v = n - 1; i > 0; i--) idx[i] = v = from[i][v];
  return idx;
}

/**
 * One directions layer as a vertex path plus the vertex index of each destination. With one
 * LineString per segment (lines = destinations - 1) the boundaries are the line ends. With a
 * single LineString each intermediate destination splits at a vertex near it (splitVertices).
 */
function layerPath(layer) {
  const { name, lines, destinations: dests } = layer;
  if (dests.length < 2) throw new Error(`KML: directions layer "${name}" needs at least 2 destination points, found ${dests.length}`);
  if (lines.length === dests.length - 1 && lines.length > 1) {
    const coords = [];
    const idx = [0];
    for (const line of lines) {
      coords.push(...(coords.length && same(coords[coords.length - 1], line[0]) ? line.slice(1) : line));
      idx.push(coords.length - 1);
    }
    return { coords, idx };
  }
  if (lines.length !== 1) {
    throw new Error(`KML: directions layer "${name}" has ${lines.length} LineStrings for ${dests.length} destinations (expected 1 or ${dests.length - 1})`);
  }
  const coords = lines[0];
  const idx = splitVertices(coords, dests);
  const far = idx.findIndex((v, i) => offLineKm(coords, v, dests[i]) > MAX_SPLIT_KM);
  if (far !== -1) {
    throw new Error(
      `KML: directions layer "${name}": the line does not pass within ${MAX_SPLIT_KM} km of destination ${far + 1}, "${dests[far].name}", in order (is the destination list in travel order?)`,
    );
  }
  return { coords, idx };
}

/**
 * Work out the trip from a parsed KML: region points, the travel-ordered stops and the
 * vertex slice of each leg between consecutive stops. Directions layers are the trip in
 * document order; consecutive layers must join (last destination of one is the first of the
 * next). Destinations in neither Stops nor Places are waypoints: they split nothing and
 * get no region. A Places match is not a stop and not a waypoint: it is a day-trip destination
 * within a leg, so it splits nothing and is recorded as `via` (region ids, in travel order) on
 * the leg it falls in, which still runs from one Stops destination to the next (#107).
 */
export function planTrip(kml) {
  const ids = new Map();
  const regions = [];
  for (const [kind, pts] of [['stop', kml.stops], ['place', kml.places]]) {
    for (const p of pts) {
      const id = regionId(p.name);
      if (id === '') throw new Error(`KML: ${kind} "${p.name}" has no letters or digits to make a region id from`);
      if (ids.has(id)) throw new Error(`KML: "${p.name}" and "${ids.get(id)}" both make region id "${id}"`);
      ids.set(id, p.name);
      regions.push({ id, name: p.name, kind, lat: p.lat, lon: p.lon, ...(p.boxKm ? { boxKm: p.boxKm } : {}) });
    }
  }
  if (kml.directions.length === 0) throw new Error('KML: no directions layer (a folder holding a LineString)');

  const coords = [];
  const marks = []; // { name, idx, region? } in travel order
  const waypoints = [];
  let prev = null;
  for (const layer of kml.directions) {
    const { coords: c, idx } = layerPath(layer);
    let offset;
    if (prev === null) {
      offset = 0;
      coords.push(...c);
    } else {
      // Same point if both name the same Stops/Places entry ("Base B" vs "Base B, ON"), else same text.
      const key = (n) => (matchPoint(n, kml.stops) ?? matchPoint(n, kml.places))?.name ?? n.trim();
      const a = prev.name.trim();
      const b = layer.destinations[0].name.trim();
      if (key(a) !== key(b)) {
        throw new Error(`KML: directions layers do not join: "${prev.layer}" ends at "${a}" but "${layer.name}" starts at "${b}"`);
      }
      const skip = same(coords[coords.length - 1], c[0]) ? 1 : 0;
      offset = coords.length - skip;
      coords.push(...c.slice(skip));
    }
    layer.destinations.forEach((d, i) => {
      if (prev !== null && i === 0) return; // the join point is already the previous layer's last mark
      const stop = matchPoint(d.name, kml.stops);
      const place = stop ? null : matchPoint(d.name, kml.places);
      if (!stop && !place) waypoints.push(d.name.trim());
      marks.push({
        name: d.name,
        idx: offset + idx[i],
        region: stop ? regionId(stop.name) : null,
        place: place ? regionId(place.name) : null,
      });
    });
    prev = { name: layer.destinations[layer.destinations.length - 1].name, layer: layer.name };
  }

  const stopMarks = marks.filter((m) => m.region !== null);
  const stopMarkPos = marks.map((m, k) => (m.region !== null ? k : -1)).filter((k) => k >= 0);
  if (stopMarks.length < 2) throw new Error('KML: the directions layers visit fewer than 2 destinations that are in the Stops layer');
  const stops = stopMarks.map((m, i) => ({ seq: i + 1, region: m.region }));
  const legs = [];
  for (let i = 1; i < stopMarks.length; i++) {
    const [a, b] = [stopMarks[i - 1], stopMarks[i]];
    if (b.idx <= a.idx) throw new Error(`KML: "${a.name}" and "${b.name}" are consecutive stops but split at the same vertex, so their leg has no length`);
    const via = marks
      .slice(stopMarkPos[i - 1] + 1, stopMarkPos[i])
      .flatMap((m) => (m.place ? [m.place] : []));
    legs.push({ from: a.region, to: b.region, via, coords: coords.slice(a.idx, b.idx + 1) });
  }
  return { regions, stops, legs, waypoints };
}

/** Read <dir>/kml/*.kml (exactly one) and plan the trip from it. */
export async function readTripKml(dir) {
  const kmls = (await readdir(join(dir, 'kml')).catch(() => [])).filter((f) => f.endsWith('.kml'));
  if (kmls.length !== 1) {
    throw new Error(`expected exactly one kml/*.kml, found ${kmls.length}`);
  }
  return planTrip(parseKml(await readFile(join(dir, 'kml', kmls[0]), 'utf8')));
}

const pad2 = (n) => String(n).padStart(2, '0');

const jsonLines = (items) => '[\n' + items.map((i) => '  ' + JSON.stringify(i)).join(',\n') + '\n]\n';

function legFile(coords, from, to, via) {
  const head = `{"type":"Feature","properties":{"from":${JSON.stringify(from)},"to":${JSON.stringify(to)},"via":${JSON.stringify(via)}},"geometry":{"type":"LineString","coordinates":[\n`;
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
 * Convert <dir>/kml/*.kml into <dir>/processed/. Returns a summary.
 * Throws on any authored-data problem; nothing is written before everything checks out.
 */
export async function convertTripData(dir, { toleranceM = DEFAULT_TOLERANCE_M, boxKm = DEFAULT_BOX_KM } = {}) {
  if (!(toleranceM >= 0)) throw new Error('tolerance must be a number of metres >= 0');
  if (!(boxKm > 0)) throw new Error('box size must be a number of km > 0');
  const { simplify } = await importTs('worker/geo.ts');
  const { alignToPublicGrid } = await importTs('worker/route.ts');
  const plan = await readTripKml(dir);

  const boxes = plan.regions.map((r) =>
    regionBox({ id: r.id, name: r.name, kind: r.kind }, r, r.boxKm ?? boxKm, alignToPublicGrid),
  );
  const legs = plan.legs.map((l, i) => {
    const simplified = simplify(l.coords, toleranceM).map((c) => [round5(c.lon), round5(c.lat)]);
    return {
      file: `${pad2(i + 1)}-${l.from}-${l.to}.geojson`,
      text: legFile(simplified, l.from, l.to, l.via),
      via: l.via,
      points: simplified.length,
      inputPoints: l.coords.length,
    };
  });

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
      jsonLines(plan.stops).replace(/\n$/, '').replace(/\n/g, '\n  ') +
      ',\n  "legs": ' +
      '[\n' +
      legs.map((l) => '    ' + JSON.stringify({ file: l.file, via: l.via })).join(',\n') +
      '\n  ]' +
      '\n}\n',
  );
  return {
    legs: legs.map(({ file, points, inputPoints, via }) => ({ file, points, inputPoints, via })),
    regions: boxes.length,
    waypoints: plan.waypoints,
  };
}
