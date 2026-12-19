// Core of scripts/usage.mjs: the time window, the GraphQL query text and
// variables, and the summaries of Cloudflare's replies (all pure, tested under
// test/node/). The network call is in usage.mjs. Types: usage-lib.d.mts. Design: #73.

export const ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';

// Free plan limits, reset at 00:00 UTC.
//   Workers: 100,000 requests/day, 10 ms CPU per invocation
//     https://developers.cloudflare.com/workers/platform/limits/
//   D1: 5,000,000 rows read/day, 100,000 rows written/day
//     https://developers.cloudflare.com/d1/platform/limits/
export const LIMITS = {
  requestsPerDay: 100_000,
  cpuMsPerRequest: 10,
  rowsReadPerDay: 5_000_000,
  rowsWrittenPerDay: 100_000,
};

// The window runs from the run's start to its last send, plus a margin for
// the Worker's analytics to settle. `lastSentAt` is the last batches.jsonl entry's sentAt.
export const MARGIN_MS = 2 * 60 * 1000;

export function computeWindow({ startedAt, lastSentAt, from, to }) {
  const fromIso = from ?? startedAt;
  if (!fromIso || Number.isNaN(Date.parse(fromIso))) throw new Error('No window start: run.json has no startedAt; pass --from (ISO).');
  let toIso = to;
  if (!toIso) {
    if (!lastSentAt || Number.isNaN(Date.parse(lastSentAt))) {
      throw new Error('No window end: batches.jsonl has no sentAt; pass --to (ISO).');
    }
    toIso = new Date(Date.parse(lastSentAt) + MARGIN_MS).toISOString();
  }
  if (Number.isNaN(Date.parse(toIso))) throw new Error(`--to is not an ISO time: ${toIso}`);
  const f = new Date(Date.parse(fromIso)).toISOString();
  const t = new Date(Date.parse(toIso)).toISOString();
  if (Date.parse(t) <= Date.parse(f)) throw new Error(`Window ends before it starts: ${f} to ${t}`);
  return { from: f, to: t };
}

// Last non-empty line of batches.jsonl, its sentAt (or null).
export function lastSentAtOf(jsonl) {
  const lines = jsonl.split('\n').filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const s = JSON.parse(lines[i]).sentAt;
      if (typeof s === 'string') return s;
    } catch {
      // skip a damaged line
    }
  }
  return null;
}

// UTC date (YYYY-MM-DD) of an ISO time.
export const utcDate = (iso) => new Date(iso).toISOString().slice(0, 10);

// The dev database_id from wrangler.toml: the [[env.dev.d1_databases]] block.
export function readDevDatabaseId(toml) {
  const m = /\[\[env\.dev\.d1_databases\]\][^[]*?database_id\s*=\s*"([^"]+)"/.exec(toml);
  return m ? m[1] : null;
}

const WORKERS_QUERY = `query WorkersUsage($accountTag: string!, $filter: AccountWorkersInvocationsAdaptiveFilter_InputObject) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(limit: 100, filter: $filter) {
        dimensions { status }
        sum { requests errors subrequests }
        quantiles { cpuTimeP50 cpuTimeP99 }
      }
    }
  }
}`;

const D1_QUERY = `query D1Usage($accountTag: string!, $filter: AccountD1AnalyticsAdaptiveGroupsFilter_InputObject) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1AnalyticsAdaptiveGroups(limit: 100, filter: $filter) {
        dimensions { date }
        sum { readQueries writeQueries rowsRead rowsWritten }
      }
    }
  }
}`;

// The four queries: each is { name, query, variables }.
//   workersRun: the script over the window, by status.
//   workersDay: every script on the account over the run's UTC day(s), up to `now`
//     at the latest, so it lines up with the D1 day totals below.
//   d1Run: the database over the run's UTC day(s); whole-day totals.
//   d1Day: every database over the same days.
export function buildQueries({ accountId, script, databaseId, window, now }) {
  const dayStart = `${utcDate(window.from)}T00:00:00.000Z`;
  const endOfDay = `${utcDate(window.to)}T23:59:59.999Z`;
  const dayEnd = now < endOfDay ? now : endOfDay;
  const dates = { date_geq: utcDate(window.from), date_leq: utcDate(window.to) };
  return [
    {
      name: 'workersRun',
      query: WORKERS_QUERY,
      variables: { accountTag: accountId, filter: { scriptName: script, datetime_geq: window.from, datetime_leq: window.to } },
    },
    {
      name: 'workersDay',
      query: WORKERS_QUERY,
      variables: { accountTag: accountId, filter: { datetime_geq: dayStart, datetime_leq: dayEnd } },
    },
    {
      name: 'd1Run',
      query: D1_QUERY,
      variables: { accountTag: accountId, filter: { ...dates, databaseId } },
    },
    {
      name: 'd1Day',
      query: D1_QUERY,
      variables: { accountTag: accountId, filter: dates },
    },
  ];
}

// Throws with the GraphQL errors verbatim if the reply has any, or has no account.
export function groupsOf(response, field, name = field) {
  if (Array.isArray(response?.errors) && response.errors.length > 0) {
    throw new Error(`GraphQL errors in ${name}:\n${JSON.stringify(response.errors, null, 2)}`);
  }
  const acct = response?.data?.viewer?.accounts?.[0];
  if (!acct) {
    throw new Error(`${name}: no account in the reply (wrong CLOUDFLARE_ACCOUNT_ID, or the token cannot read it?):\n${JSON.stringify(response)}`);
  }
  return acct[field] ?? [];
}

const n = (x) => (typeof x === 'number' ? x : 0);

// Worker rows -> { requests, errors, subrequests, cpuP50Us, cpuP99Us, byStatus }.
// cpuTime quantiles are microseconds. Across statuses the quantiles can't be
// merged exactly, so the overall values are the request-weighted p50 and the max p99.
export function summarizeWorkers(response, name = 'workers') {
  const rows = groupsOf(response, 'workersInvocationsAdaptive', name);
  const byStatus = rows.map((r) => ({
    status: r.dimensions?.status ?? 'unknown',
    requests: n(r.sum?.requests),
    errors: n(r.sum?.errors),
    subrequests: n(r.sum?.subrequests),
    cpuP50Us: r.quantiles?.cpuTimeP50 ?? null,
    cpuP99Us: r.quantiles?.cpuTimeP99 ?? null,
  }));
  const requests = byStatus.reduce((a, r) => a + r.requests, 0);
  const weighted = byStatus.reduce((a, r) => a + (r.cpuP50Us ?? 0) * r.requests, 0);
  const p99s = byStatus.map((r) => r.cpuP99Us).filter((x) => x !== null);
  return {
    requests,
    errors: byStatus.reduce((a, r) => a + r.errors, 0),
    subrequests: byStatus.reduce((a, r) => a + r.subrequests, 0),
    cpuP50Us: requests > 0 ? weighted / requests : null,
    cpuP99Us: p99s.length > 0 ? Math.max(...p99s) : null,
    byStatus,
  };
}

// D1 rows (one per date) -> summed { readQueries, writeQueries, rowsRead, rowsWritten, days }.
export function summarizeD1(response, name = 'd1') {
  const rows = groupsOf(response, 'd1AnalyticsAdaptiveGroups', name);
  const t = { readQueries: 0, writeQueries: 0, rowsRead: 0, rowsWritten: 0, days: rows.map((r) => r.dimensions?.date).filter(Boolean) };
  for (const r of rows) {
    t.readQueries += n(r.sum?.readQueries);
    t.writeQueries += n(r.sum?.writeQueries);
    t.rowsRead += n(r.sum?.rowsRead);
    t.rowsWritten += n(r.sum?.rowsWritten);
  }
  return t;
}

// responses: { workersRun, workersDay, d1Run, d1Day } (raw replies).
export function buildUsage({ responses, window, script, databaseId, now }) {
  const run = summarizeWorkers(responses.workersRun, 'workersRun');
  const day = summarizeWorkers(responses.workersDay, 'workersDay');
  const d1Db = summarizeD1(responses.d1Run, 'd1Run');
  const d1All = summarizeD1(responses.d1Day, 'd1Day');
  const pct = (x, limit) => Math.round((x / limit) * 10000) / 100;
  return {
    queriedAt: now,
    window,
    script,
    databaseId,
    workers: {
      run,
      accountRunDays: { requests: day.requests, pctOfLimit: pct(day.requests, LIMITS.requestsPerDay) },
    },
    d1: {
      note: 'whole UTC day(s) totals, not just the run window',
      database: d1Db,
      account: {
        ...d1All,
        pctRowsRead: pct(d1All.rowsRead, LIMITS.rowsReadPerDay),
        pctRowsWritten: pct(d1All.rowsWritten, LIMITS.rowsWrittenPerDay),
      },
    },
    limits: LIMITS,
  };
}

const fmt = (x) => (x === null || x === undefined ? 'n/a' : Number(x).toLocaleString('en-US'));
const ms = (us) => (us === null || us === undefined ? 'n/a' : `${(us / 1000).toFixed(2)} ms`);

export function renderTable(u) {
  const r = u.workers.run;
  const lim = u.limits;
  const lines = [
    `Run window: ${u.window.from} to ${u.window.to}`,
    `Worker ${u.script}`,
    `  requests ${fmt(r.requests)}, errors ${fmt(r.errors)}, subrequests ${fmt(r.subrequests)}`,
    `  CPU p50 ${ms(r.cpuP50Us)} (request-weighted), p99 ${ms(r.cpuP99Us)} (worst status); limit ${lim.cpuMsPerRequest} ms`,
  ];
  for (const s of r.byStatus) {
    lines.push(`  status ${s.status}: ${fmt(s.requests)} requests, ${fmt(s.errors)} errors, p50 ${ms(s.cpuP50Us)}, p99 ${ms(s.cpuP99Us)}`);
  }
  const d = u.d1.database;
  lines.push(
    `D1 ${u.databaseId} (${u.d1.note}; days ${d.days.join(', ') || 'none'})`,
    `  read queries ${fmt(d.readQueries)}, write queries ${fmt(d.writeQueries)}, rows read ${fmt(d.rowsRead)}, rows written ${fmt(d.rowsWritten)}`,
    `Account on the run's UTC day(s) ${d.days.join(', ') || utcDate(u.window.to)}, of the free plan`,
    `  Worker requests ${fmt(u.workers.accountRunDays.requests)} of ${fmt(lim.requestsPerDay)} (${u.workers.accountRunDays.pctOfLimit}%)`,
    `  D1 rows read ${fmt(u.d1.account.rowsRead)} of ${fmt(lim.rowsReadPerDay)} (${u.d1.account.pctRowsRead}%)`,
    `  D1 rows written ${fmt(u.d1.account.rowsWritten)} of ${fmt(lim.rowsWrittenPerDay)} (${u.d1.account.pctRowsWritten}%)`,
  );
  return lines.join('\n');
}
