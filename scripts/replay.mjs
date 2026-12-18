#!/usr/bin/env node
// Replays a GPX track into POST /ping as Overland-style batches, to test the
// Worker locally (wrangler dev --local). Fixtures only: see test/fixtures/gpx/.
//
// Usage:
//   node scripts/replay.mjs <file.gpx> [--url http://localhost:8787/ping]
//     [--token dev-token] [--batch 50] [--start 2026-12-20T09:00:00-05:00]
//     [--speed-kmh 90] [--dry-run] [--allow-remote]
//
// Options:
//   --url          Ping endpoint. Must be localhost or 127.0.0.1 unless --allow-remote.
//   --token        Sent as "Authorization: Bearer <token>".
//   --batch        Points per POST (default 50).
//   --start        Timestamp for the first point when the GPX has no <time>, and the
//                  UTC offset used for every timestamp sent.
//   --speed-kmh    Speed used to synthesize missing times (default 90).
//   --dry-run      Print the first batch as JSON and the batch count; post nothing.
//   --allow-remote Permit a non-local --url. Needs an approved gate; see CLAUDE.md.
//
// GPX conventions read by this script:
//   <trkpt lat lon> with optional <time>. Without <time>, the time is
//     synthesized from the haversine distance to the previous point and --speed-kmh.
//   <extensions><motion>stationary</motion></extensions> per trkpt; default "driving".
//   <desc>late</desc> inside a <trkseg>: that segment's batches are sent after all others.
//
// Each batch is {"locations":[Feature,...]} with Feature.properties.timestamp,
// speed (m/s), motion, horizontal_accuracy and device_id. A reply other than
// {"result":"ok"} stops the replay with exit code 1 and prints the reply.

import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { checkReplayUrl, planReplay } from './replay-lib.mjs';

const USAGE =
  'Usage: node scripts/replay.mjs <file.gpx> [--url URL] [--token T] [--batch N] ' +
  '[--start ISO] [--speed-kmh N] [--dry-run] [--allow-remote]';

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: 'string', default: 'http://localhost:8787/ping' },
      token: { type: 'string', default: 'dev-token' },
      batch: { type: 'string', default: '50' },
      start: { type: 'string', default: '2026-12-20T09:00:00-05:00' },
      'speed-kmh': { type: 'string', default: '90' },
      'dry-run': { type: 'boolean', default: false },
      'allow-remote': { type: 'boolean', default: false },
    },
  });

  const [file] = positionals;
  if (!file) {
    console.error(USAGE);
    return 2;
  }

  const url = checkReplayUrl(values.url, { allowRemote: values['allow-remote'] });
  const plan = planReplay(await readFile(file, 'utf8'), {
    start: values.start,
    speedKmh: Number(values['speed-kmh']),
    batchSize: Number(values.batch),
  });
  const total = plan.batches.length;

  if (values['dry-run']) {
    console.log(JSON.stringify(plan.batches[0], null, 2));
    console.log(`batches: ${total} (points: ${plan.pointCount})`);
    return 0;
  }

  for (let i = 0; i < total; i++) {
    const batch = plan.batches[i];
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${values.token}`,
      },
      body: JSON.stringify(batch),
    });
    const text = await res.text();
    let ok = false;
    try {
      ok = JSON.parse(text).result === 'ok';
    } catch {
      ok = false;
    }
    if (!ok) {
      console.error(`batch ${i + 1}/${total} rejected: HTTP ${res.status}: ${text}`);
      return 1;
    }
    console.log(`batch ${i + 1}/${total}: ${batch.locations.length} points ok`);
  }
  console.log(`done: ${plan.pointCount} points in ${total} batches`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  },
);
