// Chunked recompute of derived point fields (route version, region, route_m, remain_m)
// from the stored points and the active route, using derive.step. driven_m is never
// touched: it doesn't depend on the route. Progress lives in state key
// `recompute_progress` so a caller can loop POST /admin/recompute until done.

import { initialState, step, type DeriveState } from './derive';
import { loadActiveRoute } from './route';

export type Progress = { version: number; afterId: number; state: DeriveState };

type Row = {
  id: number;
  fixTs: number;
  cellLat: number;
  cellLon: number;
  fineLat: number;
  fineLon: number;
};

export const UPSERT_STATE =
  'INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value';

export async function recomputeChunk(
  db: D1Database,
  opts: { afterId?: number; limit?: number } = {},
): Promise<{ done: boolean; processed: number }> {
  const route = await loadActiveRoute(db);
  if (!route) throw new Error('recompute: no active route version');
  const limit = opts.limit ?? 500;

  const saved = await db
    .prepare("SELECT value FROM state WHERE key = 'recompute_progress'")
    .first<{ value: string }>();
  let prog: Progress | null = saved ? (JSON.parse(saved.value) as Progress) : null;
  if (!prog || prog.version !== route.version) {
    prog = { version: route.version, afterId: opts.afterId ?? 0, state: initialState() };
  }

  const { results } = await db
    .prepare(
      `SELECT p.id AS id, p.fix_ts AS fixTs, p.cell_lat AS cellLat, p.cell_lon AS cellLon,
              f.fine_lat AS fineLat, f.fine_lon AS fineLon
         FROM points p JOIN fine_points f ON f.id = p.id
        WHERE (p.fix_ts, p.id) > (COALESCE((SELECT fix_ts FROM points WHERE id = ?1), -1), ?1)
        ORDER BY p.fix_ts, p.id LIMIT ?2`,
    )
    .bind(prog.afterId, limit)
    .all<Row>();

  const update = db.prepare(
    'UPDATE points SET route_version = ?, region = ?, route_m = ?, remain_m = ? WHERE id = ?',
  );
  const stmts: D1PreparedStatement[] = [];
  let state = prog.state;
  let afterId = prog.afterId;
  for (const r of results) {
    const res = step(route, state, r);
    state = res.state;
    afterId = r.id;
    stmts.push(update.bind(route.version, res.out.region, res.out.routeM, res.out.remainM, r.id));
  }

  const done = results.length < limit;
  if (done) {
    // Regions changed, so rebuild the summaries after the last update lands and before the
    // pending flags are cleared (a crash in between just repeats the final chunk).
    await db.batch(stmts);
    await rebuildSummaries(db);
    await db.batch([
      db.prepare(UPSERT_STATE).bind('derive', JSON.stringify({ version: route.version, state })),
      db.prepare("DELETE FROM state WHERE key IN ('recompute_progress', 'recompute_needed')"),
    ]);
    return { done, processed: results.length };
  } else {
    stmts.push(
      db
        .prepare(UPSERT_STATE)
        .bind('recompute_progress', JSON.stringify({ version: route.version, afterId, state })),
    );
  }
  await db.batch(stmts);
  return { done, processed: results.length };
}

const PAGE = 1000;

/**
 * Rebuild trail_cells and region_visits from `points`. A maintenance cost (reads every
 * point, in pages), never paid per page view. Keep the run/visit rules in step with the
 * incremental updates in ingest.ts.
 */
export async function rebuildSummaries(db: D1Database): Promise<void> {
  const runs: { first: number; last: number; lat: number; lon: number }[] = [];
  const visits = new Map<string, number>();
  let after = { ts: -1e18, id: -1e18 };
  for (;;) {
    const { results } = await db
      .prepare(
        'SELECT id, fix_ts, cell_lat, cell_lon, region FROM points WHERE (fix_ts, id) > (?, ?) ORDER BY fix_ts, id LIMIT ?',
      )
      .bind(after.ts, after.id, PAGE)
      .all<{ id: number; fix_ts: number; cell_lat: number; cell_lon: number; region: string | null }>();
    for (const r of results) {
      const last = runs[runs.length - 1];
      if (last && last.lat === r.cell_lat && last.lon === r.cell_lon) last.last = r.fix_ts;
      else runs.push({ first: r.fix_ts, last: r.fix_ts, lat: r.cell_lat, lon: r.cell_lon });
      if (r.region && !visits.has(r.region)) visits.set(r.region, r.fix_ts);
    }
    if (results.length < PAGE) break;
    const tail = results[results.length - 1];
    after = { ts: tail.fix_ts, id: tail.id };
  }
  const stmts = [db.prepare('DELETE FROM trail_cells'), db.prepare('DELETE FROM region_visits')];
  for (const r of runs) {
    stmts.push(
      db
        .prepare('INSERT INTO trail_cells (first_ts, last_ts, cell_lat, cell_lon) VALUES (?, ?, ?, ?)')
        .bind(r.first, r.last, r.lat, r.lon),
    );
  }
  for (const [region, ts] of visits) {
    stmts.push(db.prepare('INSERT INTO region_visits (region, first_ts) VALUES (?, ?)').bind(region, ts));
  }
  await db.batch(stmts);
}
