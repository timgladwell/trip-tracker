// Pure, deterministic derivation of route position, region and left-to-go for one point.
// Used by ingest (point by point) and recompute (chunked); both carry a DeriveState.
// See ADR 0001, "Route and progress".

import { findRegion, nearestOccurrence, routeLength, snapForward } from './geo';
import type { ActiveRoute } from './route';

/** Forward snap look-ahead from the cursor. Tune after real driving. */
export const LOOKAHEAD_M = 150_000;
/** A fix farther than this from the route is off-route. Tune after real driving. */
export const MAX_OFF_M = 25_000;
/** After this long off-route (seconds), the search widens to the whole route ahead. */
export const OFF_ROUTE_WIDEN_S = 1800;
export type DeriveState = {
  cursorM: number;
  offSince: number | null;
  visited: string[];
  /** Route position of the last stop anchored to. Absent in state stored before #120. */
  reachedM: number;
};

/**
 * How far ahead of the cursor one update may move it (#42): the position of the second stop
 * occurrence strictly ahead, or the route end if fewer. That allows a detour that bypasses the
 * next stop and arrives at the one after, and nothing further, so a weather detour along a
 * later leg's highway cannot skip "left to go" ahead. Structural, not a distance, because legs
 * run from ~20 km to ~700 km and a fixed number would have to be hand-kept against the route.
 */
export function forwardLimitM(route: ActiveRoute, cursorM: number, total: number): number {
  const ahead = route.stops.map((x) => x.routeM).filter((m) => m > cursorM).sort((a, b) => a - b);
  return ahead.length >= 2 ? ahead[1] : total;
}

export type DerivePoint = {
  fixTs: number;
  fineLat: number;
  fineLon: number;
  cellLat: number;
  cellLon: number;
};

export type DeriveOut = { region: string | null; routeM: number | null; remainM: number };

export const initialState = (): DeriveState => ({ cursorM: 0, offSince: null, visited: [], reachedM: 0 });

export function step(
  route: ActiveRoute,
  s: DeriveState,
  p: DerivePoint,
): { state: DeriveState; out: DeriveOut } {
  const fine = { lat: p.fineLat, lon: p.fineLon };
  const found = findRegion(route.regions, fine);
  const region = found?.id ?? null;
  const visited = found && !s.visited.includes(found.id) ? [...s.visited, found.id] : s.visited;
  const total = routeLength(route.route);
  const limitM = forwardLimitM(route, s.cursorM, total);

  let cursorM = s.cursorM;
  let offSince = s.offSince;
  let reachedM = s.reachedM ?? 0;
  let routeM: number | null = null;

  if (found?.kind === 'stop') {
    // Never anchor behind the last stop reached: passing back through an earlier stop would
    // undo progress, and the forward limit could then keep it stuck there (#120). Returning
    // to that same stop, as on a day trip, still resets to it.
    const occ = nearestOccurrence(
      route.stops
        .filter((x) => x.regionId === found.id && x.routeM >= reachedM && x.routeM <= limitM)
        .map((x) => x.routeM),
      cursorM,
    );
    if (occ !== null) {
      cursorM = occ;
      reachedM = occ;
      routeM = occ;
      offSince = null;
    }
  }

  if (routeM === null) {
    // snapForward searches whole segments that overlap its window, so a long segment can
    // project past the window; `within` drops any snap that lands beyond limitM.
    const within = (x: { routeM: number; offM: number } | null) =>
      x && x.routeM <= limitM ? x : null;
    let snap = within(snapForward(route.route, fine, cursorM, LOOKAHEAD_M, MAX_OFF_M));
    if (!snap) {
      offSince = offSince ?? p.fixTs;
      if (p.fixTs - offSince > OFF_ROUTE_WIDEN_S) {
        snap = within(snapForward(route.route, fine, cursorM, limitM - cursorM, MAX_OFF_M));
      }
    }
    if (snap) {
      cursorM = snap.routeM;
      routeM = snap.routeM;
      offSince = null;
    }
  }

  return {
    state: { cursorM, offSince, visited, reachedM },
    out: { region, routeM, remainM: total - cursorM },
  };
}
