#!/usr/bin/env node
// Regenerates the synthetic GPX fixtures in test/fixtures/gpx/.
// Usage: node scripts/make-fixtures.mjs
//
// Coordinates are invented (start 41.0 N, 81.5 W; all points stay inside
// lat 40-45, lon -84 to -76). Driving is 90 km/h, one point per km, so each
// point is 40 s after the previous. Timestamps are fixed from 2026-12-20T09:00-05:00.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'test/fixtures/gpx');
const START_MS = Date.parse('2026-12-20T09:00:00-05:00');
const DRIVE_STEP_S = 40; // 1 km at 90 km/h
const EARTH_RADIUS_M = 6371008.8;
const BASE = { lat: 41.0, lon: -81.5 };

// Point reached by travelling `km` along `bearing` (degrees) from `p`.
function dest(p, bearing, km) {
  const d = (km * 1000) / EARTH_RADIUS_M;
  const b = (bearing * Math.PI) / 180;
  const la1 = (p.lat * Math.PI) / 180;
  const lo1 = (p.lon * Math.PI) / 180;
  const la2 = Math.asin(Math.sin(la1) * Math.cos(d) + Math.cos(la1) * Math.sin(d) * Math.cos(b));
  const lo2 =
    lo1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la1), Math.cos(d) - Math.sin(la1) * Math.sin(la2));
  return { lat: (la2 * 180) / Math.PI, lon: ((((lo2 * 180) / Math.PI + 540) % 360) + 360) % 360 - 180 };
}

// A track under construction: current position, elapsed seconds, and segments.
function track(start = BASE) {
  const state = { pos: { ...start }, t: 0, segments: [] };
  state.segment = (late = false) => {
    const seg = { late, points: [] };
    state.segments.push(seg);
    state.current = seg;
    return state;
  };
  state.segment();
  return state;
}

function push(state, motion = 'driving') {
  state.current.points.push({ lat: state.pos.lat, lon: state.pos.lon, t: state.t, motion });
}

// Drive `km` along `bearing` in 1 km steps.
function drive(state, bearing, km) {
  for (let i = 0; i < km; i++) {
    state.pos = dest(state.pos, bearing, 1);
    state.t += DRIVE_STEP_S;
    push(state);
  }
  return state;
}

// Cover `km` in one fix, with the clock advancing `gapS` seconds (no points between).
function jump(state, bearing, km, gapS) {
  state.pos = dest(state.pos, bearing, km);
  state.t += gapS;
  push(state);
  return state;
}

// Stay put for `count` fixes, one a minute apart, marked stationary.
function dwell(state, count) {
  for (let i = 0; i < count; i++) {
    state.t += 60;
    push(state, 'stationary');
  }
  return state;
}

function isoLocal(ms) {
  return new Date(ms - 5 * 3600e3).toISOString().slice(0, 19) + '-05:00';
}

function gpx(name, segments, { timed = true } = {}) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="trip-tracker make-fixtures" xmlns="http://www.topografix.com/GPX/1/1">',
    '  <trk>',
    `    <name>${name}</name>`,
  ];
  for (const seg of segments) {
    lines.push('    <trkseg>');
    if (seg.late) lines.push('      <desc>late</desc>');
    for (const p of seg.points) {
      lines.push(`      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}">`);
      if (timed) lines.push(`        <time>${isoLocal(START_MS + p.t * 1000)}</time>`);
      if (p.motion !== 'driving') {
        lines.push(`        <extensions><motion>${p.motion}</motion></extensions>`);
      }
      lines.push('      </trkpt>');
    }
    lines.push('    </trkseg>');
  }
  lines.push('  </trk>', '</gpx>', '');
  return lines.join('\n');
}

// ~150 km: three straight legs (north, then ENE, then SSE), 50 km each.
function sampleRoute() {
  const s = track();
  drive(s, 0, 50);
  drive(s, 70, 50);
  drive(s, 160, 50);
  return gpx('sample-route', s.segments);
}

// ~60 km: east 10 km to junction J, a 10 km square loop back to J, then 10 km east.
function doublePass() {
  const s = track();
  drive(s, 90, 10); // O -> J
  drive(s, 0, 10); // north
  drive(s, 270, 10); // west
  drive(s, 180, 10); // south
  drive(s, 90, 10); // east, back at J
  drive(s, 90, 10); // continue east
  return gpx('double-pass', s.segments);
}

// 25 km out on bearing 60, 20 stationary fixes at the far end, 25 km back.
function outAndBack() {
  const s = track();
  drive(s, 60, 25);
  dwell(s, 20);
  drive(s, 240, 25);
  return gpx('out-and-back', s.segments);
}

// ~60 km route with a 20 km stretch unrecorded: fixes at km 20 and km 40 are
// 30 minutes apart, with no points between them.
function coverageGap() {
  const s = track();
  drive(s, 0, 20);
  jump(s, 0, 20, 30 * 60);
  drive(s, 0, 20);
  return gpx('coverage-gap', s.segments);
}

// ~40 km in three trksegs. The middle one is marked late, so its batches go last.
function lateBatch() {
  const s = track();
  drive(s, 0, 13);
  s.segment(true);
  drive(s, 90, 14);
  s.segment(false);
  drive(s, 180, 13);
  return gpx('late-batch', s.segments);
}

// ---- Alternate-route cases (#38) -------------------------------------------------------
// Planned routes run due east on a flat local grid (x km east, n km north of ALT_ORIGIN, which
// is the centre of a public cell), so "n km away from the plan" is exact. Tracks are resampled
// at 1 km of arc, like fine-grid fixes. The GPX has no <time>: replay.mjs synthesizes 90 km/h
// from --start, so scripts/check-alt-routes.sh can place the trip just before "now".

const ALT_ORIGIN = { lat: 43.05, lon: -81.055 };
const KM_PER_DEG = (EARTH_RADIUS_M * Math.PI) / 180 / 1000;
const altPoint = (x, n) => ({
  lat: ALT_ORIGIN.lat + n / KM_PER_DEG,
  lon: ALT_ORIGIN.lon + x / (KM_PER_DEG * Math.cos((ALT_ORIGIN.lat * Math.PI) / 180)),
});

// Waypoints [x, n] in km -> points every 1 km of arc along the polyline.
function altTrack(waypoints) {
  const pts = [];
  let carry = 0;
  pts.push(altPoint(...waypoints[0]));
  for (let i = 1; i < waypoints.length; i++) {
    const [x0, n0] = waypoints[i - 1];
    const [x1, n1] = waypoints[i];
    const len = Math.hypot(x1 - x0, n1 - n0);
    for (let d = 1 - carry; d <= len + 1e-9; d += 1) {
      pts.push(altPoint(x0 + ((x1 - x0) * d) / len, n0 + ((n1 - n0) * d) / len));
    }
    carry = (carry + len) % 1;
  }
  return gpx('alt', [{ late: false, points: pts.map((p, i) => ({ ...p, t: i * DRIVE_STEP_S, motion: 'driving' })) }], {
    timed: false,
  }).replace('<name>alt</name>', '<name>__NAME__</name>');
}
const altGpx = (name, waypoints) => altTrack(waypoints).replace('__NAME__', name);

const lineJson = (xs, n = 0) =>
  JSON.stringify({
    type: 'Feature',
    properties: {},
    geometry: { type: 'LineString', coordinates: xs.map((x) => { const p = altPoint(x, n); return [+p.lon.toFixed(6), +p.lat.toFixed(6)]; }) },
  });
const lineXY = (waypoints) =>
  JSON.stringify({
    type: 'Feature',
    properties: {},
    geometry: { type: 'LineString', coordinates: waypoints.map(([x, n]) => { const p = altPoint(x, n); return [+p.lon.toFixed(6), +p.lat.toFixed(6)]; }) },
  });
const altBox = (id, name, x, n = 0, kind = 'stop') => {
  const c = altPoint(x, n);
  return { id, name, kind, south: +(c.lat - 0.03).toFixed(4), west: +(c.lon - 0.05).toFixed(4), north: +(c.lat + 0.03).toFixed(4), east: +(c.lon + 0.05).toFixed(4) };
};
const range = (a, b, step) => Array.from({ length: Math.floor((b - a) / step) + 1 }, (_, i) => a + i * step);

// Processed-format sample routes (see worker/route.ts), one per planned-route shape.
async function writeAltRoutes() {
  const routes = {
    // One 150 km highway, west end to east end.
    highway: {
      stops: ['west-end', 'east-end'],
      legs: { '01-west-east.geojson': lineJson(range(0, 150, 10)) },
      regions: [altBox('west-end', 'West End', 0), altBox('east-end', 'East End', 150)],
    },
    // Base -> day trip 40 km out -> back to base -> next stop 100 km on, all along one road.
    'day-trip': {
      stops: ['base', 'day-trip', 'base', 'next-stop'],
      legs: {
        '01-base-day-trip.geojson': lineJson(range(0, 40, 10)),
        '02-day-trip-base.geojson': lineJson(range(40, 0, -10)),
        '03-base-next-stop.geojson': lineJson(range(0, 100, 10)),
      },
      regions: [altBox('base', 'Base', 0), altBox('day-trip', 'Day Trip', 40), altBox('next-stop', 'Next Stop', 100)],
    },
    // #42: A -> B -> C east along n=0, then a loop east and north and back west along n=100
    // (G -> D -> E), so a later highway runs 100 km north of the B -> C leg. Every leg is
    // <= 100 km; D is 400 km of route past B. A place region sits on the n=100 highway.
    weather: {
      stops: ['a', 'b', 'c', 'f', 'g', 'd', 'e'],
      legs: {
        '01-a-b.geojson': lineXY([[0, 0], [100, 0]]),
        '02-b-c.geojson': lineXY([[100, 0], [200, 0]]),
        '03-c-f.geojson': lineXY([[200, 0], [300, 0]]),
        '04-f-g.geojson': lineXY([[300, 0], [300, 100]]),
        '05-g-d.geojson': lineXY([[300, 100], [200, 100]]),
        '06-d-e.geojson': lineXY([[200, 100], [100, 100]]),
      },
      regions: [
        altBox('a', 'A', 0), altBox('b', 'B', 100), altBox('c', 'C', 200), altBox('f', 'F', 300),
        altBox('g', 'G', 300, 100), altBox('d', 'D', 200, 100), altBox('e', 'E', 100, 100),
        altBox('hillton', 'Hillton', 150, 100, 'place'),
      ],
    },
  };
  for (const [dir, r] of Object.entries(routes)) {
    const base = join(ROOT, 'test/fixtures/alt-routes', dir, 'processed');
    await mkdir(join(base, 'legs'), { recursive: true });
    const route = { stops: r.stops.map((region, i) => ({ seq: i + 1, region })), legs: Object.keys(r.legs) };
    await writeFile(join(base, 'route.json'), JSON.stringify(route, null, 2) + '\n');
    await writeFile(join(base, 'regions.json'), JSON.stringify(r.regions, null, 2) + '\n');
    for (const [file, body] of Object.entries(r.legs)) await writeFile(join(base, 'legs', file), body + '\n');
    console.log(`wrote test/fixtures/alt-routes/${dir}/processed`);
  }
}

const FIXTURES = {
  // Case 1: parallel highway 8 km north for ~60 km, diagonal ramps on and off.
  'alt-parallel-8km.gpx': () => altGpx('alt-parallel-8km', [[0, 0], [40, 0], [46, 8], [100, 8], [106, 0], [150, 0]]),
  // Case 2: 15 km north, with a bend out to 20 km.
  'alt-parallel-15km.gpx': () =>
    altGpx('alt-parallel-15km', [[0, 0], [40, 0], [48, 15], [60, 15], [66, 20], [72, 20], [78, 15], [92, 15], [100, 0], [150, 0]]),
  // Case 3: detour 35 km north for ~40 km.
  'alt-detour-35km.gpx': () => altGpx('alt-detour-35km', [[0, 0], [45, 0], [60, 35], [100, 35], [115, 0], [150, 0]]),
  // Case 4 (day-trip route): leave base straight for the next stop, skipping the day trip.
  'alt-skipped-day-trip.gpx': () => altGpx('alt-skipped-day-trip', [[0, 0], [110, 0]]),
  // #42: start in B, leave north for the n=100 highway, drive it east through Hillton and D's
  // region (x=200), then drop south to C.
  'alt-weather-detour.gpx': () => altGpx('alt-weather-detour', [[100, 0], [110, 100], [200, 100], [200, 0]]),
  'sample-route.gpx': sampleRoute,
  'double-pass.gpx': doublePass,
  'out-and-back.gpx': outAndBack,
  'coverage-gap.gpx': coverageGap,
  'late-batch.gpx': lateBatch,
};

await mkdir(OUT, { recursive: true });
await writeAltRoutes();
for (const [file, build] of Object.entries(FIXTURES)) {
  await writeFile(join(OUT, file), build());
  console.log(`wrote test/fixtures/gpx/${file}`);
}
