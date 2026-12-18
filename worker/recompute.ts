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
    stmts.push(
      db.prepare(UPSERT_STATE).bind('derive', JSON.stringify({ version: route.version, state })),
      db.prepare("DELETE FROM state WHERE key IN ('recompute_progress', 'recompute_needed')"),
    );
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
