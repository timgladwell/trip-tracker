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

function gpx(name, segments) {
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
      lines.push(`        <time>${isoLocal(START_MS + p.t * 1000)}</time>`);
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

const FIXTURES = {
  'sample-route.gpx': sampleRoute,
  'double-pass.gpx': doublePass,
  'out-and-back.gpx': outAndBack,
  'coverage-gap.gpx': coverageGap,
  'late-batch.gpx': lateBatch,
};

await mkdir(OUT, { recursive: true });
for (const [file, build] of Object.entries(FIXTURES)) {
  await writeFile(join(OUT, file), build());
  console.log(`wrote test/fixtures/gpx/${file}`);
}
