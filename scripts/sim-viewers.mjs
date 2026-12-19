#!/usr/bin/env node
// Simulates people watching the public page while sim-drive.mjs drives (#74):
// open tabs on the page's own 5-minute timer, hand reloaders, newcomers and an
// optional stress profile. Needs no token: it only GETs public paths. Run it
// beside sim-drive for the same duration; see docs/runbooks/run-a-simulated-drive.md.
//
// Usage:
//   node scripts/sim-viewers.mjs --url https://HOST [--allow-remote] [--minutes 45] --out <run dir>
//     [--tabs 6] [--tab-interval 300] [--reloaders 4] [--reload-min 120] [--reload-max 600]
//     [--newcomer-every 180] [--stress 0] [--stress-interval 60] [--seed 1]
//     [--concurrency 20] [--dry-run]
//
// --url is the site origin (a path is ignored). Intervals are in seconds, so a
// smoke test can shorten them. Writes <out>/viewers.jsonl (one line per
// request: t, viewer, profile, path, status, ms, cfCacheStatus, age) and
// <out>/viewers-summary.json, and prints the summary. Nothing it writes belongs
// in this repo.

import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkReplayUrl } from './replay-lib.mjs';
import { DEFAULT_PROFILES as D, planViewers, renderSummary, runViewers, summarize } from './sim-viewers-lib.mjs';

const USAGE =
  'Usage: node scripts/sim-viewers.mjs --url https://HOST [--allow-remote] [--minutes M] --out DIR ' +
  '[--tabs N] [--tab-interval S] [--reloaders N] [--reload-min S] [--reload-max S] [--newcomer-every S] ' +
  '[--stress N] [--stress-interval S] [--seed N] [--concurrency N] [--dry-run]';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { values: v } = parseArgs({
    options: {
      url: { type: 'string', default: 'http://localhost:8787' },
      'allow-remote': { type: 'boolean', default: false },
      minutes: { type: 'string', default: '45' },
      out: { type: 'string' },
      tabs: { type: 'string', default: String(D.tabs.count) },
      'tab-interval': { type: 'string', default: String(D.tabs.intervalS) },
      reloaders: { type: 'string', default: String(D.reloaders.count) },
      'reload-min': { type: 'string', default: String(D.reloaders.minS) },
      'reload-max': { type: 'string', default: String(D.reloaders.maxS) },
      'newcomer-every': { type: 'string', default: String(D.newcomers.everyS) },
      stress: { type: 'string', default: String(D.stress.count) },
      'stress-interval': { type: 'string', default: String(D.stress.intervalS) },
      seed: { type: 'string', default: '1' },
      concurrency: { type: 'string', default: '20' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  if (!v.out && !v['dry-run']) {
    console.error(USAGE);
    return 2;
  }
  const origin = new URL(checkReplayUrl(v.url, { allowRemote: v['allow-remote'] })).origin;
  const profiles = {
    tabs: { count: Number(v.tabs), intervalS: Number(v['tab-interval']) },
    reloaders: { count: Number(v.reloaders), minS: Number(v['reload-min']), maxS: Number(v['reload-max']) },
    newcomers: { everyS: Number(v['newcomer-every']) },
    stress: { count: Number(v.stress), intervalS: Number(v['stress-interval']) },
  };
  const durationMs = Number(v.minutes) * 60000;
  const plan = planViewers(profiles, durationMs, Number(v.seed));
  const viewers = new Set(plan.map((r) => r.viewer)).size;

  if (v['dry-run']) {
    console.log(`${plan.length} requests from ${viewers} viewers over ${v.minutes} min; worker requests: ${plan.filter((r) => r.path === '/state' || r.path === '/route').length}`);
    return 0;
  }

  const outDir = resolve(v.out);
  await mkdir(outDir, { recursive: true });
  const logFile = join(outDir, 'viewers.jsonl');
  await writeFile(logFile, '');
  console.log(`${plan.length} requests from ${viewers} viewers over ${v.minutes} min against ${origin}; writing ${logFile}`);

  const fetchOne = async (path) => {
    const res = await fetch(origin + path, { headers: { 'user-agent': 'trip-tracker-sim-viewers' } });
    await res.arrayBuffer();
    const age = res.headers.get('age');
    return { status: res.status, cfCacheStatus: res.headers.get('cf-cache-status'), age: age === null ? null : Number(age) };
  };
  const startMs = Date.now();
  const entries = await runViewers(plan, {
    fetchOne,
    sleep,
    now: Date.now,
    startMs,
    concurrency: Number(v.concurrency),
    record: (e) => appendFile(logFile, JSON.stringify(e) + '\n'),
  });
  const summary = { args: { url: origin, ...profiles, minutes: Number(v.minutes), seed: Number(v.seed), concurrency: Number(v.concurrency) }, startedAt: new Date(startMs).toISOString(), ...summarize(entries, durationMs) };
  await writeFile(join(outDir, 'viewers-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(renderSummary(summary));
  return summary.errors.count > 0 ? 1 : 0;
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
