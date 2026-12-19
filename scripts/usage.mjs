#!/usr/bin/env node
// Reads a test run's Cloudflare usage and merges it into the run's run.json
// under `usage` (#73). Run it on Tim's Mac, never in the cloud workspace: it
// calls api.cloudflare.com. See docs/runbooks/run-a-simulated-drive.md.
//
// Usage:
//   CLOUDFLARE_ANALYTICS_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/usage.mjs <run-dir>
//     [--script trip-tracker-dev] [--database-id ID] [--from ISO] [--to ISO] [--raw] [--no-write]
//
// The token is Account Analytics: Read only, from the environment, never an
// argument. The window is run.json's startedAt to the last batches.jsonl send
// plus 2 minutes. D1 numbers are whole UTC days. --raw prints each raw reply,
// for when Cloudflare rejects a field name. Raw Workers Logs replies include
// client IPs and headers: --raw output is for the screen only, never to paste or commit.
// Workers Logs (per-request CPU and wall time by route) need Workers Observability: Read
// on the same token; if that query fails the rest is still reported.

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { MAX_PAGES, PAGE_LIMIT, buildLogsRequest, eventsOf, invocationsOf, logsUrl, renderLogs, summarizeLogs } from './usage-logs-lib.mjs';
import { ENDPOINT, buildQueries, buildUsage, computeWindow, lastSentAtOf, readDevDatabaseId, renderTable } from './usage-lib.mjs';

const USAGE =
  'Usage: CLOUDFLARE_ANALYTICS_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/usage.mjs <run-dir> ' +
  '[--script NAME] [--database-id ID] [--from ISO] [--to ISO] [--raw] [--no-write]';

async function main() {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      script: { type: 'string', default: 'trip-tracker-dev' },
      'database-id': { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      raw: { type: 'boolean', default: false },
      'no-write': { type: 'boolean', default: false },
    },
  });
  const [dir] = positionals;
  if (!dir) {
    console.error(USAGE);
    return 2;
  }
  const token = process.env.CLOUDFLARE_ANALYTICS_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !accountId) {
    console.error('Set CLOUDFLARE_ANALYTICS_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment (not as arguments).\n' + USAGE);
    return 2;
  }

  const runDir = resolve(dir);
  let run;
  try {
    run = JSON.parse(await readFile(join(runDir, 'run.json'), 'utf8'));
  } catch (e) {
    console.error(`Cannot read ${join(runDir, 'run.json')}: ${e.message}\nPass the run directory that sim-drive.mjs printed.`);
    return 1;
  }
  const batches = await readFile(join(runDir, 'batches.jsonl'), 'utf8').catch(() => '');
  const window = computeWindow({ startedAt: run.startedAt, lastSentAt: lastSentAtOf(batches), from: v.from, to: v.to });

  let databaseId = v['database-id'];
  if (!databaseId) {
    const toml = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'wrangler.toml'), 'utf8');
    databaseId = readDevDatabaseId(toml);
    if (!databaseId) {
      console.error('No database_id under [[env.dev.d1_databases]] in wrangler.toml; pass --database-id.');
      return 1;
    }
  }

  const now = new Date().toISOString();
  const queries = buildQueries({ accountId, script: v.script, databaseId, window, now });
  const responses = {};
  for (const q of queries) {
    let res;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ query: q.query, variables: q.variables }),
      });
    } catch (e) {
      console.error(`${q.name}: could not reach ${ENDPOINT}: ${e.message}\nCheck the network; this must run on a machine that can reach Cloudflare.`);
      return 1;
    }
    const text = await res.text();
    if (v.raw) console.log(`--- ${q.name} (HTTP ${res.status}) ---\n${text}`);
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? '\nThe token is missing, wrong or lacks Account Analytics: Read.' : '';
      console.error(`${q.name}: HTTP ${res.status}: ${text}${hint}`);
      return 1;
    }
    try {
      responses[q.name] = JSON.parse(text);
    } catch {
      console.error(`${q.name}: reply is not JSON: ${text.slice(0, 500)}`);
      return 1;
    }
  }

  let usage;
  try {
    usage = buildUsage({ responses, window, script: v.script, databaseId, now });
  } catch (e) {
    console.error(`${e.message}\nRe-run with --raw to see every reply.`);
    return 1;
  }
  let logsFailed = false;
  try {
    usage.logs = await fetchLogs({ token, accountId, script: v.script, window, raw: v.raw });
  } catch (e) {
    logsFailed = true;
    console.error(`Workers Logs: ${e.message}\nThe rest of the usage is still reported. Re-run with --raw to see the replies.`);
  }
  console.log(renderTable(usage));
  if (usage.logs) console.log(renderLogs(usage.logs));
  if (!v['no-write']) {
    await writeFile(join(runDir, 'run.json'), JSON.stringify({ ...run, usage }, null, 2) + '\n');
    console.log(`usage written to ${join(runDir, 'run.json')}`);
  }
  return logsFailed ? 1 : 0;
}

// Pages through the events view (cursor: $metadata.id of the last event) and summarises.
async function fetchLogs({ token, accountId, script, window, raw }) {
  const events = [];
  let offset;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetch(logsUrl(accountId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(buildLogsRequest({ script, window, offset })),
    });
    const text = await res.text();
    if (raw) console.log(`--- logs page ${page} (HTTP ${res.status}) --- (contains IPs and headers: local only)\n${text}`);
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? '\nThe token lacks Workers Observability: Read.' : '';
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}${hint}`);
    }
    const got = eventsOf(JSON.parse(text), `logs page ${page}`);
    events.push(...got);
    const last = got.at(-1)?.$metadata?.id;
    if (got.length < PAGE_LIMIT || !last || last === offset) break;
    offset = last;
    if (page === MAX_PAGES) console.error(`Workers Logs: stopped at ${MAX_PAGES} pages; the summary is partial.`);
  }
  return summarizeLogs(invocationsOf(events));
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
