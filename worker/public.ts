// Public read endpoints: GET /state and GET /route. See ADR 0001, "Privacy model".
//
// PRIVACY BOUNDARY: /state reads ONLY `points` rows (11 km public cells) with
// fix_ts <= now - DELAY_SECONDS. It must never read `fine_points` or `state`, and
// never serve a row newer than the delay. The summary tables (trail_cells, region_visits)
// are built only from `points`. test/public.test.ts has a canary for this; keep it
// passing when changing the queries.
//
// Caching: both responses carry `Cache-Control: public, max-age=300` and are also stored
// in the Workers Cache API (`caches.default`), keyed by URL without the query string
// (/route also by version, so a new route version is never served stale). Per Cloudflare
// docs, the Cache API only works on custom domains, not `*.workers.dev`, so dev is
// uncached and prod is cached; to verify at Gate 1 (docs wording is indirect).
//
// `build` (footer, #78) rides on /state rather than a new route: no extra request, and no
// new path for #52's allow-list. The cost is that a cached /state can show the previous
// build for up to MAX_AGE after a deploy, which is harmless for a footer.

import { routeLength, simplify } from "./geo";
import type { Env } from "./index";
import { loadActiveRoute } from "./route";

const MAX_AGE = 300;
const CACHE_CONTROL = `public, max-age=${MAX_AGE}`;
const ROUTE_TOLERANCE_M = 100;

type PointRow = {
  fix_ts: number;
  cell_lat: number;
  cell_lon: number;
  driven_m: number | null;
  region: string | null;
  route_m: number | null;
  remain_m: number | null;
};

// Workers types declare `caches.default` only via lib.dom-less globals; cast to reach it.
const defaultCache = (): Cache => (caches as unknown as { default: Cache }).default;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const iso = (s: number): string => new Date(s * 1000).toISOString();

function cacheKey(request: Request, extra = ""): Request {
  const u = new URL(request.url);
  u.search = extra ? `?${extra}` : "";
  return new Request(u.toString(), { method: "GET" });
}

/** `cache` is injectable so tests can bypass `caches.default`. */
export async function handleState(
  request: Request,
  env: Env,
  cache: Cache | null = defaultCache(),
  nowMs: number = Date.now(),
  stats?: { rowsRead: number },
): Promise<Response> {
  const key = cacheKey(request);
  const hit = await cache?.match(key);
  // Cache outcome per request for Workers Logs (#53, #74): whether the Cache
  // API actually serves /state on workers.dev.
  console.log(JSON.stringify({ event: "state", cache: hit ? "hit" : cache ? "miss" : "none" }));
  if (hit) return hit;

  const delay = Number(env.DELAY_SECONDS) || 0;
  const cutoff = Math.floor(nowMs / 1000) - delay;

  // Bounded reads (#31): the latest point is one indexed row; trail and visits come from
  // the summary tables (trail_cells, region_visits), not from every point.
  const [latestRes, trailRes, visitsRes] = await env.DB.batch([
    env.DB.prepare(
      "SELECT fix_ts, cell_lat, cell_lon, driven_m, region, route_m, remain_m FROM points WHERE fix_ts <= ? ORDER BY fix_ts DESC, id DESC LIMIT 1",
    ).bind(cutoff),
    env.DB.prepare("SELECT cell_lat, cell_lon FROM trail_cells WHERE first_ts <= ? ORDER BY first_ts, id").bind(cutoff),
    env.DB.prepare("SELECT region FROM region_visits WHERE first_ts <= ? ORDER BY first_ts, region").bind(cutoff),
  ]);
  if (stats) {
    for (const r of [latestRes, trailRes, visitsRes]) stats.rowsRead += r.meta.rows_read ?? 0;
  }
  const last = latestRes.results[0] as PointRow | undefined;
  const active = await loadActiveRoute(env.DB);

  const regionById = new Map((active?.regions ?? []).map((r) => [r.id, r]));
  const regionOut = (id: string | null) => {
    const r = id ? regionById.get(id) : undefined;
    return r ? { id: r.id, name: r.name, kind: r.kind } : null;
  };

  const trail = (trailRes.results as { cell_lat: number; cell_lon: number }[]).map(
    (r) => [r.cell_lat, r.cell_lon] as [number, number],
  );
  const visitedIds = (visitsRes.results as { region: string }[]).map((r) => r.region);
  const visited = visitedIds.flatMap((id) => {
    const r = regionOut(id);
    return r ? [r] : [];
  });

  const totalM = active ? routeLength(active.route) : null;
  const remainM = active && last ? last.remain_m : null;

  let between: { behind: string | null; ahead: string | null } | null = null;
  if (active && totalM !== null && remainM !== null) {
    const cursor = totalM - remainM;
    const name = (id: string) => regionById.get(id)?.name ?? null;
    let behind: string | null = null;
    let ahead: string | null = null;
    for (const s of active.stops) {
      if (s.routeM <= cursor) behind = name(s.regionId);
      else {
        ahead = name(s.regionId);
        break;
      }
    }
    between = { behind, ahead };
  }

  const meta = env.CF_VERSION_METADATA;
  const body = {
    // Public: the repo is public, so the commit is too. Null fields are unset locally.
    build: {
      sha: env.GIT_SHA || null,
      versionId: meta?.id || null,
      deployedAt: meta?.timestamp || null,
    },
    generatedAt: iso(Math.floor(nowMs / 1000)),
    delaySeconds: delay,
    latest: last
      ? {
          fixTs: iso(last.fix_ts),
          cell: [last.cell_lat, last.cell_lon],
          region: regionOut(last.region),
          offRoute: last.route_m === null,
        }
      : null,
    drivenM: last?.driven_m ?? 0,
    remainM,
    totalM,
    between,
    visited,
    trail,
  };

  const res = json(body, 200, { "cache-control": CACHE_CONTROL });
  if (cache) await cache.put(key, res.clone());
  return res;
}

export async function handleRoute(
  request: Request,
  env: Env,
  cache: Cache | null = defaultCache(),
): Promise<Response> {
  const active = await loadActiveRoute(env.DB);
  if (!active) return json({ error: "no active route" }, 404, { "cache-control": "no-store" });

  const key = cacheKey(request, `v=${active.version}`);
  const hit = await cache?.match(key);
  if (hit) return hit;

  const regionById = new Map(active.regions.map((r) => [r.id, r]));
  const body = {
    version: active.version,
    totalM: routeLength(active.route),
    line: simplify(active.route.coords, ROUTE_TOLERANCE_M).map((c) => [c.lat, c.lon]),
    stops: active.stops.map((s) => ({
      seq: s.seq,
      id: s.regionId,
      name: regionById.get(s.regionId)?.name ?? s.regionId,
      routeM: s.routeM,
    })),
    // Leg `seq` runs from stops[seq] to stops[seq + 1]. `via` are its day-trip destinations in
    // order (#107); empty for a leg without any, and for a route version loaded before they existed.
    legs: active.legs.map((l, seq) => ({
      seq,
      via: l.via.map((id) => ({ id, name: regionById.get(id)?.name ?? id })),
    })),
  };
  const res = json(body, 200, { "cache-control": CACHE_CONTROL, etag: `"${active.version}"` });
  if (cache) await cache.put(key, res.clone());
  return res;
}
