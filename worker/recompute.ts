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
    // D1 rejects an empty batch, which is what a database with no points yet gives.
    if (stmts.length) await db.batch(stmts);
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


/**
 * Rebuild trail_cells and region_visits from `points`. A maintenance cost (reads every
 * point, in pages), never paid per page view. Keep the run/visit rules in step with the
 * incremental updates in ingest.ts.
 */
// Rebuilt entirely in SQL (window functions), so the work runs inside D1
// rather than in the Worker: a JS scan of a whole trip's points could exceed
// the free plan's 10 ms CPU per request (#31).
export async function rebuildSummaries(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM trail_cells'),
    db.prepare('DELETE FROM region_visits'),
    db.prepare(
      `INSERT INTO trail_cells (first_ts, last_ts, cell_lat, cell_lon)
       SELECT MIN(fix_ts), MAX(fix_ts), cell_lat, cell_lon FROM (
         SELECT fix_ts, cell_lat, cell_lon, SUM(chg) OVER (ORDER BY fix_ts, id) AS grp FROM (
           SELECT fix_ts, id, cell_lat, cell_lon,
                  CASE WHEN cell_lat = LAG(cell_lat) OVER w AND cell_lon = LAG(cell_lon) OVER w
                       THEN 0 ELSE 1 END AS chg
             FROM points WINDOW w AS (ORDER BY fix_ts, id)))
       GROUP BY grp ORDER BY MIN(fix_ts)`,
    ),
    db.prepare(
      'INSERT INTO region_visits (region, first_ts) SELECT region, MIN(fix_ts) FROM points WHERE region IS NOT NULL GROUP BY region',
    ),
  ]);
}
