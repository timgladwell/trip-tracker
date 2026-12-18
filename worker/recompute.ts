// Recompute derived point fields from the stored cells and the active route version.
// The real derive function (forward snap, stop anchoring, odometer) arrives in issue #7;
// recompute only does the plumbing: load route, iterate in order, write back in batches.

import { loadActiveRoute, type ActiveRoute } from './route';

export type RecomputePoint = {
  id: number;
  fixTs: number;
  cellLat: number;
  cellLon: number;
  fineLat: number;
  fineLon: number;
  motion: string | null;
};

export type Derived = {
  routeM: number | null;
  remainM: number | null;
  drivenM: number | null;
  region: string | null;
};

export type DeriveFn = (
  ctx: ActiveRoute,
  point: RecomputePoint,
  prev: Derived | null,
) => Derived | Promise<Derived>;

const BATCH = 100;

/** Rewrite route_version, region, route_m, remain_m, driven_m for every point. Idempotent. */
export async function recompute(db: D1Database, derive: DeriveFn): Promise<number> {
  const ctx = await loadActiveRoute(db);
  if (!ctx) throw new Error('recompute: no active route version');

  const { results } = await db
    .prepare(
      `SELECT p.id AS id, p.fix_ts AS fixTs, p.cell_lat AS cellLat, p.cell_lon AS cellLon,
              f.fine_lat AS fineLat, f.fine_lon AS fineLon, f.motion AS motion
         FROM points p JOIN fine_points f ON f.id = p.id
        ORDER BY p.fix_ts, p.id`,
    )
    .all<RecomputePoint>();

  const update = db.prepare(
    'UPDATE points SET route_version = ?, region = ?, route_m = ?, remain_m = ?, driven_m = ? WHERE id = ?',
  );
  let prev: Derived | null = null;
  let pending: D1PreparedStatement[] = [];
  for (const p of results) {
    const d = await derive(ctx, p, prev);
    prev = d;
    pending.push(update.bind(ctx.version, d.region, d.routeM, d.remainM, d.drivenM, p.id));
    if (pending.length >= BATCH) {
      await db.batch(pending);
      pending = [];
    }
  }
  if (pending.length) await db.batch(pending);
  return results.length;
}
