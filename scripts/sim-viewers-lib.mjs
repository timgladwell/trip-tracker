// Core of scripts/sim-viewers.mjs: the viewer schedule (pure, seeded), the
// runner (clock, network and logging injected) and the summary, so all three
// run under test/node/ without waiting. Types are in sim-viewers-lib.d.mts.
// Design: #74.

// What one page load fetches from our own host (map tiles come from OSM, not
// us). Keep in sync with public/index.html, the imports of public/app.js and
// the markers it loads; /route and /state follow once app.js has run.
export const PAGE_ASSETS = [
  '/style.css',
  '/vendor/leaflet/leaflet.css',
  '/vendor/leaflet/leaflet.js',
  '/app.js',
  '/lib.js',
  '/img/marker.webp',
  '/favicon.svg',
];
// Keep in sync with REFRESH_MS in public/app.js.
export const PAGE_REFRESH_S = 300;

// Static files are free; only these two reach the Worker (and the Cache API).
export const WORKER_PATHS = ['/state', '/route'];

export const DEFAULT_PROFILES = {
  tabs: { count: 6, intervalS: PAGE_REFRESH_S },
  reloaders: { count: 4, minS: 120, maxS: 600 },
  newcomers: { everyS: 180 },
  stress: { count: 0, intervalS: 60 },
};

// mulberry32: a small seeded generator, so a schedule can be replayed.
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The requests of one full page load starting at atMs: the HTML, then the
// assets, then /route and /state once the script has run.
function pageLoad(atMs, viewer, profile, rand) {
  const out = [{ atMs, viewer, profile, path: '/' }];
  const assetAt = atMs + 40 + Math.floor(rand() * 40);
  for (const path of PAGE_ASSETS) out.push({ atMs: assetAt + Math.floor(rand() * 30), viewer, profile, path });
  const apiAt = assetAt + 150 + Math.floor(rand() * 100);
  out.push({ atMs: apiAt, viewer, profile, path: '/route' }, { atMs: apiAt + Math.floor(rand() * 20), viewer, profile, path: '/state' });
  return out;
}

// Plans every request of a run of durationMs. `profiles` overrides
// DEFAULT_PROFILES per key (shallow merge per profile).
//   tabs:      `count` tabs left open: /state every intervalS from a random start
//              in [0, intervalS), as the page's own timer does.
//   reloaders: `count` people who reload by hand (a full page load) after a
//              random gap in [minS, maxS], from a random first gap.
//   newcomers: one viewer every ~everyS (exponential gaps) doing one page load.
//   stress:    `count` tabs polling /state every intervalS.
// Returns [{ atMs, viewer, profile, path }] sorted by atMs; viewer ids are
// "<profile>-<n>", numbered from 1.
export function planViewers(profiles, durationMs, seed) {
  if (!(durationMs > 0)) throw new Error(`durationMs must be positive, got ${durationMs}`);
  const p = {};
  for (const k of Object.keys(DEFAULT_PROFILES)) p[k] = { ...DEFAULT_PROFILES[k], ...(profiles?.[k] ?? {}) };
  for (const [k, cfg] of Object.entries(p)) {
    for (const [f, val] of Object.entries(cfg)) {
      if (!(val >= 0)) throw new Error(`${k}.${f} must be 0 or more, got ${val}`);
    }
  }
  if (p.tabs.count > 0 && !(p.tabs.intervalS > 0)) throw new Error('tabs.intervalS must be positive');
  if (p.stress.count > 0 && !(p.stress.intervalS > 0)) throw new Error('stress.intervalS must be positive');
  if (p.reloaders.count > 0 && !(p.reloaders.maxS >= p.reloaders.minS && p.reloaders.maxS > 0)) {
    throw new Error('reloaders.maxS must be positive and at least minS');
  }

  const rand = rng(seed);
  const reqs = [];
  const poll = (profile, cfg) => {
    for (let n = 1; n <= cfg.count; n++) {
      const step = cfg.intervalS * 1000;
      for (let t = Math.floor(rand() * step); t < durationMs; t += step) {
        reqs.push({ atMs: t, viewer: `${profile}-${n}`, profile, path: '/state' });
      }
    }
  };
  poll('tabs', p.tabs);
  poll('stress', p.stress);

  for (let n = 1; n <= p.reloaders.count; n++) {
    const gap = () => (p.reloaders.minS + rand() * (p.reloaders.maxS - p.reloaders.minS)) * 1000;
    // The first reload lands part-way through a gap, so viewers are out of step.
    for (let t = rand() * gap(); t < durationMs; t += gap()) reqs.push(...pageLoad(Math.floor(t), `reloaders-${n}`, 'reloaders', rand));
  }

  if (p.newcomers.everyS > 0) {
    let n = 0;
    for (let t = -Math.log(1 - rand()) * p.newcomers.everyS * 1000; t < durationMs; t += -Math.log(1 - rand()) * p.newcomers.everyS * 1000) {
      reqs.push(...pageLoad(Math.floor(t), `newcomers-${++n}`, 'newcomers', rand));
    }
  }
  return reqs.filter((r) => r.atMs < durationMs + 2000).sort((a, b) => a.atMs - b.atMs || (a.viewer < b.viewer ? -1 : 1));
}

// Runs a plan in real time with at most `concurrency` requests in flight; a
// request that has to wait for a slot goes out late (its entry carries `lateMs`).
//   fetchOne(path) -> { status, cfCacheStatus, age }   (throws on a network error)
//   sleep(ms), now() -> ms, record(entry): injected.
// Each entry: { t (ISO), viewer, profile, path, status, ms, cfCacheStatus, age, lateMs, error? }.
// status is 0 for a network error. Returns every entry, in completion order.
export async function runViewers(plan, { fetchOne, sleep, now, record, startMs, concurrency = 20 }) {
  const entries = [];
  let inFlight = 0;
  const waiters = [];
  const acquire = async () => {
    if (inFlight < concurrency) {
      inFlight++;
      return;
    }
    await new Promise((r) => waiters.push(r));
  };
  const release = () => {
    const next = waiters.shift();
    if (next) next();
    else inFlight--;
  };
  const one = async (r) => {
    await acquire();
    const began = now();
    const entry = { t: new Date(began).toISOString(), viewer: r.viewer, profile: r.profile, path: r.path, lateMs: Math.max(0, began - (startMs + r.atMs)) };
    try {
      const res = await fetchOne(r.path);
      Object.assign(entry, { status: res.status, cfCacheStatus: res.cfCacheStatus ?? null, age: res.age ?? null });
    } catch (e) {
      Object.assign(entry, { status: 0, cfCacheStatus: null, age: null, error: e instanceof Error ? e.message : String(e) });
    }
    entry.ms = now() - began;
    release();
    entries.push(entry);
    await record(entry);
  };
  const running = [];
  for (const r of plan) {
    const wait = startMs + r.atMs - now();
    if (wait > 0) await sleep(wait);
    running.push(one(r));
  }
  await Promise.all(running);
  return entries;
}

export function percentile(sorted, q) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}

function latency(entries) {
  const ms = entries.map((e) => e.ms).sort((a, b) => a - b);
  return { n: ms.length, p50: percentile(ms, 0.5), p95: percentile(ms, 0.95), p99: percentile(ms, 0.99) };
}

// Summary of a finished run. `entries` as runViewers returns them.
//   byProfile: viewers (distinct ids), requests, workerRequests (/state + /route),
//              requestsPerViewerHour, workerRequestsPerViewerHour.
//   state:     cache hit rate of /state by cf-cache-status (null when no response
//              carried the header, as locally), and the status mix.
//   latencyMs: p50/p95/p99 for all requests and by path group.
//   errors:    count and a few examples of status 0 or >= 400.
export function summarize(entries, durationMs) {
  const hours = durationMs / 3600000;
  const byProfile = {};
  for (const e of entries) {
    const g = (byProfile[e.profile] ??= { ids: new Set(), requests: 0, workerRequests: 0 });
    g.ids.add(e.viewer);
    g.requests++;
    if (WORKER_PATHS.includes(e.path)) g.workerRequests++;
  }
  const profiles = {};
  for (const [k, g] of Object.entries(byProfile)) {
    const viewers = g.ids.size;
    profiles[k] = {
      viewers,
      requests: g.requests,
      workerRequests: g.workerRequests,
      requestsPerViewerHour: round(g.requests / (viewers * hours)),
      workerRequestsPerViewerHour: round(g.workerRequests / (viewers * hours)),
    };
  }
  const state = entries.filter((e) => e.path === '/state');
  const status = {};
  for (const e of state) {
    const k = e.cfCacheStatus ?? 'none';
    status[k] = (status[k] ?? 0) + 1;
  }
  const withHeader = state.filter((e) => e.cfCacheStatus);
  const hits = withHeader.filter((e) => e.cfCacheStatus.toUpperCase() === 'HIT').length;
  const group = (e) => (e.path === '/state' ? '/state' : e.path === '/route' ? '/route' : 'static');
  const latencyMs = { all: latency(entries) };
  for (const g of ['/state', '/route', 'static']) latencyMs[g] = latency(entries.filter((e) => group(e) === g));
  const bad = entries.filter((e) => e.status === 0 || e.status >= 400);
  return {
    durationMin: round(durationMs / 60000),
    totalRequests: entries.length,
    byProfile: profiles,
    state: { requests: state.length, cfCacheStatus: status, hitRate: withHeader.length ? round(hits / withHeader.length, 3) : null },
    latencyMs,
    maxLateMs: entries.reduce((m, e) => Math.max(m, e.lateMs ?? 0), 0),
    errors: { count: bad.length, examples: bad.slice(0, 5).map((e) => ({ t: e.t, viewer: e.viewer, path: e.path, status: e.status, error: e.error ?? null })) },
  };
}

function round(x, d = 1) {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}

export function renderSummary(s) {
  const lines = [`viewers run: ${s.durationMin} min, ${s.totalRequests} requests, ${s.errors.count} errors, max lateness ${s.maxLateMs} ms`, ''];
  lines.push('profile      viewers  requests  worker  req/viewer-h  worker/viewer-h');
  for (const [k, g] of Object.entries(s.byProfile)) {
    lines.push(`${k.padEnd(12)} ${String(g.viewers).padStart(7)}  ${String(g.requests).padStart(8)}  ${String(g.workerRequests).padStart(6)}  ${String(g.requestsPerViewerHour).padStart(12)}  ${String(g.workerRequestsPerViewerHour).padStart(15)}`);
  }
  const hr = s.state.hitRate === null ? 'n/a (no cf-cache-status header)' : `${(s.state.hitRate * 100).toFixed(1)}%`;
  lines.push('', `/state: ${s.state.requests} requests, cache hit rate ${hr}, cf-cache-status ${JSON.stringify(s.state.cfCacheStatus)}`, '', 'latency ms     n    p50    p95    p99');
  for (const [k, l] of Object.entries(s.latencyMs)) {
    lines.push(`${k.padEnd(10)} ${String(l.n).padStart(5)} ${String(l.p50 ?? '-').padStart(6)} ${String(l.p95 ?? '-').padStart(6)} ${String(l.p99 ?? '-').padStart(6)}`);
  }
  for (const e of s.errors.examples) lines.push(`error: ${e.t} ${e.viewer} ${e.path} ${e.status} ${e.error ?? ''}`);
  return lines.join('\n');
}
