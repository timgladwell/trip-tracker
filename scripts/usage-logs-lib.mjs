// Workers Logs half of scripts/usage.mjs (#73): the telemetry query request,
// and the summary of per-invocation CPU and wall time by route. Pure and tested
// under test/node/; the network calls are in usage.mjs. Types: usage-logs-lib.d.mts.
//
// Request and response shapes are from the official `cloudflare` npm package
// v7.5.0, resources/workers/observability/telemetry.d.ts (TelemetryQueryParams,
// TelemetryQueryResponse.Events). Types do not say where the request path and
// our console.log lines sit in an event, so extraction tries the documented
// fields in turn ($workers.event.request.url, $metadata.url; $metadata.message,
// then `source`) and ignores what it cannot find. Rerun usage.mjs with --raw to
// see real replies if a column comes out empty.
//
// PRIVACY: only route path (never the query string or host), status, cpu/wall
// times, `fixes` and `cache` leave this module. Events also carry IPs, headers
// and the `cf` object; nothing here reads, copies or returns them.
// The route names are a closed list so a scanner's odd URL is not stored.

export const ROUTES = ['/ping', '/state', '/route'];
export const PAGE_LIMIT = 1000;
export const MAX_PAGES = 100;
export const SLOWEST = 5;

export const logsUrl = (accountId) =>
  `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/observability/telemetry/query`;

// Body of one POST: all events of the Worker in the window, newest first,
// `offset` being the $metadata.id of the last event of the previous page.
export function buildLogsRequest({ script, window, offset }) {
  return {
    queryId: 'trip-tracker-usage',
    view: 'events',
    dry: true,
    limit: PAGE_LIMIT,
    timeframe: { from: Date.parse(window.from), to: Date.parse(window.to) },
    parameters: {
      datasets: ['cloudflare-workers'],
      filters: [{ key: '$metadata.service', operation: 'eq', type: 'string', value: script }],
      calculations: [],
    },
    ...(offset ? { offset } : {}),
  };
}

// The events array of a reply, whether or not it is wrapped in the REST
// envelope ({ success, errors, result }). Throws on API errors.
export function eventsOf(body, name = 'logs') {
  if (Array.isArray(body?.errors) && body.errors.length > 0) {
    throw new Error(`Errors in ${name}:\n${JSON.stringify(body.errors, null, 2)}`);
  }
  const result = body?.result ?? body;
  const events = result?.events?.events;
  if (events === undefined && result?.events === undefined) {
    throw new Error(`${name}: no "events" in the reply (view or field name rejected?).`);
  }
  return Array.isArray(events) ? events : [];
}

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

export function routeOf(url) {
  if (typeof url !== 'string') return 'unknown';
  let path;
  try {
    path = new URL(url, 'https://x.invalid').pathname;
  } catch {
    return 'unknown';
  }
  const p = path.length > 1 ? path.replace(/\/+$/, '') : path;
  return ROUTES.includes(p) ? p : 'other';
}

// Our console.log JSON from a log event, or null.
function ourLog(e) {
  const candidates = [e?.$metadata?.message, typeof e?.source === 'string' ? e.source : e?.source?.message];
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.startsWith('{')) continue;
    try {
      const j = JSON.parse(c);
      if (j?.event === 'ping') return { fixes: num(j.fixes) };
      if (j?.event === 'state') return { cache: typeof j.cache === 'string' ? j.cache : null };
    } catch {
      // not ours
    }
  }
  return null;
}

// Events -> one record per invocation (by $metadata.requestId):
// { route, status, cpuMs, wallMs, fixes, cache }. Duplicate events (same
// $metadata.id, from overlapping pages) count once.
export function invocationsOf(events) {
  const seen = new Set();
  const byReq = new Map();
  const rec = (id) => {
    if (!byReq.has(id)) byReq.set(id, { route: null, status: null, cpuMs: null, wallMs: null, fixes: null, cache: null });
    return byReq.get(id);
  };
  for (const e of events) {
    const eid = e?.$metadata?.id;
    if (eid) {
      if (seen.has(eid)) continue;
      seen.add(eid);
    }
    const reqId = e?.$metadata?.requestId ?? e?.$workers?.requestId;
    if (!reqId) continue;
    const r = rec(reqId);
    const w = e.$workers;
    if (num(w?.cpuTimeMs) !== null) {
      r.cpuMs = w.cpuTimeMs;
      r.wallMs = num(w.wallTimeMs);
    }
    const url = w?.event?.request?.url ?? e.$metadata?.url;
    if (url && r.route === null) r.route = routeOf(url);
    const status = num(w?.event?.response?.status) ?? num(e.$metadata?.statusCode);
    if (status !== null && r.status === null) r.status = status;
    const l = ourLog(e);
    if (l) {
      if (l.fixes !== undefined && l.fixes !== null) r.fixes = l.fixes;
      if (l.cache) r.cache = l.cache;
    }
  }
  // An invocation without timing is a stray log line from outside the window.
  return [...byReq.values()].filter((r) => r.cpuMs !== null).map((r) => ({ ...r, route: r.route ?? 'unknown' }));
}

// Nearest-rank percentile of a sorted array.
const pct = (sorted, p) => (sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]);

function stats(values) {
  const v = values.filter((x) => x !== null).sort((a, b) => a - b);
  return { n: v.length, p50: pct(v, 50), p95: pct(v, 95), max: v.length ? v[v.length - 1] : null };
}

// Invocation records -> the summary stored under usage.logs.
export function summarizeLogs(invocations) {
  const routes = {};
  for (const route of [...new Set(invocations.map((i) => i.route))].sort()) {
    const mine = invocations.filter((i) => i.route === route);
    routes[route] = { cpuMs: stats(mine.map((i) => i.cpuMs)), wallMs: stats(mine.map((i) => i.wallMs)) };
  }
  const pings = invocations.filter((i) => i.route === '/ping' && i.fixes !== null);
  const byFixes = {};
  for (const f of [...new Set(pings.map((i) => i.fixes))].sort((a, b) => a - b)) {
    byFixes[f] = stats(pings.filter((i) => i.fixes === f).map((i) => i.cpuMs));
  }
  const cache = {};
  for (const i of invocations) if (i.route === '/state' && i.cache) cache[i.cache] = (cache[i.cache] ?? 0) + 1;
  const slowest = [...invocations]
    .filter((i) => i.wallMs !== null)
    .sort((a, b) => b.wallMs - a.wallMs)
    .slice(0, SLOWEST)
    .map(({ route, status, cpuMs, wallMs }) => ({ route, status, cpuMs, wallMs }));
  return { invocations: invocations.length, routes, pingCpuByFixes: byFixes, stateCache: cache, slowestByWall: slowest };
}

const f = (x) => (x === null || x === undefined ? 'n/a' : String(x));
const st = (s) => `n ${s.n}, p50 ${f(s.p50)}, p95 ${f(s.p95)}, max ${f(s.max)}`;

export function renderLogs(l) {
  const lines = [`Workers Logs: ${l.invocations} invocations (ms; cpu is whole ms)`];
  for (const [route, r] of Object.entries(l.routes)) {
    lines.push(`  ${route}  cpu ${st(r.cpuMs)}`, `  ${' '.repeat(route.length)}  wall ${st(r.wallMs)}`);
  }
  const fixes = Object.entries(l.pingCpuByFixes);
  if (fixes.length) {
    lines.push('  /ping CPU by fixes in the batch:');
    for (const [k, s] of fixes) lines.push(`    ${k} fixes: ${st(s)}`);
  }
  const c = Object.entries(l.stateCache);
  if (c.length) lines.push(`  /state cache: ${c.map(([k, v]) => `${k} ${v}`).join(', ')}`);
  if (l.slowestByWall.length) {
    lines.push(`  slowest ${l.slowestByWall.length} by wall time:`);
    for (const s of l.slowestByWall) lines.push(`    ${s.route} status ${f(s.status)} cpu ${f(s.cpuMs)} wall ${f(s.wallMs)}`);
  }
  return lines.join('\n');
}
