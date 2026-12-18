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

export type DeriveState = { cursorM: number; offSince: number | null; visited: string[] };

export type DerivePoint = {
  fixTs: number;
  fineLat: number;
  fineLon: number;
  cellLat: number;
  cellLon: number;
};

export type DeriveOut = { region: string | null; routeM: number | null; remainM: number };

export const initialState = (): DeriveState => ({ cursorM: 0, offSince: null, visited: [] });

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

  let cursorM = s.cursorM;
  let offSince = s.offSince;
  let routeM: number | null = null;

  if (found?.kind === 'stop') {
    const occ = nearestOccurrence(
      route.stops.filter((x) => x.regionId === found.id).map((x) => x.routeM),
      cursorM,
    );
    if (occ !== null) {
      cursorM = occ;
      routeM = occ;
      offSince = null;
    }
  }

  if (routeM === null) {
    let snap = snapForward(route.route, fine, cursorM, LOOKAHEAD_M, MAX_OFF_M);
    if (!snap) {
      offSince = offSince ?? p.fixTs;
      if (p.fixTs - offSince > OFF_ROUTE_WIDEN_S) {
        snap = snapForward(route.route, fine, cursorM, total - cursorM, MAX_OFF_M);
      }
    }
    if (snap) {
      cursorM = snap.routeM;
      routeM = snap.routeM;
      offSince = null;
    }
  }

  return {
    state: { cursorM, offSince, visited },
    out: { region, routeM, remainM: total - cursorM },
  };
}
