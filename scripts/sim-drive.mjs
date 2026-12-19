#!/usr/bin/env node
// Drives a simulated car along a route leg in real time, posting Overland
// batches to /ping, to prove an environment end to end (#66, #14). Run it from
// anywhere with the INGEST_TOKEN env var set; see
// docs/runbooks/run-a-simulated-drive.md.
//
// Usage:
//   INGEST_TOKEN=... node scripts/sim-drive.mjs <trip-data-dir> --url https://HOST/ping
//     [--allow-remote] [--reset] [--label TEXT] [--leg 1] [--start-km 0]
//     [--speed-kmh 90] [--fix-every 30] [--send-every 60] [--offline-at 15]
//     [--offline-for 12] [--minutes 45] [--max-batch 0] [--out ../trip-data/test-runs] [--dry-run]
//
// <trip-data-dir> holds processed/route.json and processed/legs/*.geojson. A
// fix is recorded every --fix-every seconds, stamped now; every --send-every
// seconds what has been recorded is sent as one batch shaped like replay.mjs's.
// From --offline-at for --offline-for minutes nothing is sent, and the queue
// goes out in one batch at the end, as Overland does. --reset first calls
// POST /admin/test-run (dev only), wiping the drive data. The token is never
// an argument, so it stays out of shell history. Writes <out>/<run id>/run.json
// and batches.jsonl; nothing it writes belongs in this repo.

import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkReplayUrl } from './replay-lib.mjs';
import { DEFAULTS, loadLeg, planDrive, runDrive } from './sim-drive-lib.mjs';

const USAGE =
  'Usage: INGEST_TOKEN=... node scripts/sim-drive.mjs <trip-data-dir> --url URL [--allow-remote] ' +
  '[--reset] [--label T] [--leg N] [--start-km N] [--speed-kmh N] [--fix-every S] [--send-every S] ' +
  '[--offline-at M] [--offline-for M] [--minutes M] [--max-batch N] [--out DIR] [--dry-run]';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(url, token, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

async function main() {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: 'string', default: 'http://localhost:8787/ping' },
      'allow-remote': { type: 'boolean', default: false },
      reset: { type: 'boolean', default: false },
      label: { type: 'string' },
      leg: { type: 'string', default: String(DEFAULTS.legN) },
      'start-km': { type: 'string', default: String(DEFAULTS.startKm) },
      'speed-kmh': { type: 'string', default: String(DEFAULTS.speedKmh) },
      'fix-every': { type: 'string', default: String(DEFAULTS.fixEverySec) },
      'send-every': { type: 'string', default: String(DEFAULTS.sendEverySec) },
      'offline-at': { type: 'string', default: String(DEFAULTS.offlineAtMin) },
      'offline-for': { type: 'string', default: String(DEFAULTS.offlineForMin) },
      minutes: { type: 'string', default: String(DEFAULTS.minutes) },
      'max-batch': { type: 'string', default: String(DEFAULTS.maxBatch) },
      out: { type: 'string', default: '../trip-data/test-runs' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  const [dir] = positionals;
  if (!dir) {
    console.error(USAGE);
    return 2;
  }
  const token = process.env.INGEST_TOKEN;
  if (!token && !v['dry-run']) {
    console.error('Set INGEST_TOKEN in the environment (not as an argument).\n' + USAGE);
    return 2;
  }

  const pingUrl = checkReplayUrl(v.url, { allowRemote: v['allow-remote'] });
  const opts = {
    legN: Number(v.leg),
    startKm: Number(v['start-km']),
    speedKmh: Number(v['speed-kmh']),
    fixEverySec: Number(v['fix-every']),
    sendEverySec: Number(v['send-every']),
    offlineAtMin: Number(v['offline-at']),
    offlineForMin: Number(v['offline-for']),
    minutes: Number(v.minutes),
    maxBatch: Number(v['max-batch']),
  };
  const coords = await loadLeg(dir, opts.legN);

  if (v['dry-run']) {
    const plan = planDrive(coords, opts, Date.now());
    const big = plan.batches.reduce((a, b) => (b.to - b.from > a.to - a.from ? b : a), plan.batches[0]);
    console.log(
      `leg ${opts.legN}: ${plan.legKm.toFixed(1)} km; drive ends after ${(plan.durationS / 60).toFixed(1)} min (${plan.endReason})\n` +
        `fixes: ${plan.fixes.length}; batches: ${plan.batches.length}; largest: ${big.to - big.from} fixes at +${big.atS}s\n` +
        `offline window: +${opts.offlineAtMin} min for ${opts.offlineForMin} min\n` +
        `distance driven: ${(plan.fixes[plan.fixes.length - 1].km - opts.startKm).toFixed(1)} km`,
    );
    return 0;
  }

  let runRecord = null;
  if (v.reset) {
    const adminUrl = new URL('/admin/test-run', pingUrl).href;
    const r = await post(adminUrl, token, v.label ? { label: v.label } : {});
    if (r.status !== 200) {
      console.error(`--reset failed: HTTP ${r.status}: ${r.text}`);
      return 1;
    }
    runRecord = JSON.parse(r.text);
    console.log(`test run: ${JSON.stringify(runRecord)}`);
  }

  const startMs = Date.now();
  const plan = planDrive(coords, opts, startMs);
  const runId = (runRecord?.id ?? new Date(startMs).toISOString()).replace(/:/g, '-');
  const runDir = resolve(v.out, runId);
  await mkdir(runDir, { recursive: true });
  const batchesFile = join(runDir, 'batches.jsonl');
  await writeFile(batchesFile, '');
  console.log(`run dir: ${runDir}`);
  console.log(`driving ${plan.fixes.length} fixes in ${plan.batches.length} batches over ${(plan.durationS / 60).toFixed(1)} min`);

  const totals = await runDrive(plan, {
    send: (body) => post(pingUrl, token, body),
    sleep,
    now: Date.now,
    log: (l) => console.log(`${new Date().toISOString()} ${l}`),
    record: (e) => appendFile(batchesFile, JSON.stringify(e) + '\n'),
    startMs,
  });

  const summary = {
    args: { url: pingUrl, dir, ...opts, reset: v.reset, label: v.label ?? null },
    run: runRecord,
    startedAt: new Date(startMs).toISOString(),
    endReason: plan.endReason,
    plannedFixes: plan.fixes.length,
    plannedBatches: plan.batches.length,
    distanceKm: plan.fixes[plan.fixes.length - 1].km - opts.startKm,
    totals,
  };
  await writeFile(join(runDir, 'run.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(`done: ${totals.sentFixes}/${plan.fixes.length} fixes accepted, ${totals.failures} failed attempts, ${totals.pending} pending`);
  return totals.pending > 0 ? 1 : 0;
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
