// Pure geo helpers: grids, route distances, forward-window snap, region lookup.

export type LatLon = { lat: number; lon: number };

export type Region = {
  id: string;
  name: string;
  kind: 'stop' | 'place';
  south: number;
  west: number;
  north: number;
  east: number;
};

export type PreparedRoute = { coords: LatLon[]; cum: number[] };

const R = 6371008.8;
const RAD = Math.PI / 180;
const ROUND = 1e9;
// Guards against float error when a coordinate sits exactly on a cell boundary
// (e.g. 40.1 / 0.1 = 400.99999999999994), so the boundary belongs to the upper cell.
const EPS = 1e-7;

const round9 = (x: number): number => Math.round(x * ROUND) / ROUND;
const cellIndex = (v: number, d: number): number => Math.floor(v / d + EPS);

export function snapToGrid(p: LatLon, dLat: number, dLon: number): LatLon {
  return {
    lat: round9((cellIndex(p.lat, dLat) + 0.5) * dLat),
    lon: round9((cellIndex(p.lon, dLon) + 0.5) * dLon),
  };
}

export const snapPublic = (p: LatLon): LatLon => snapToGrid(p, 0.1, 0.13);
export const snapPrivate = (p: LatLon): LatLon => snapToGrid(p, 0.01, 0.013);

export function haversineM(a: LatLon, b: LatLon): number {
  const dLat = (b.lat - a.lat) * RAD;
  const dLon = (b.lon - a.lon) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function prepareRoute(coords: LatLon[]): PreparedRoute {
  const cum = new Array<number>(coords.length);
  let total = 0;
  for (let i = 0; i < coords.length; i++) {
    if (i > 0) total += haversineM(coords[i - 1], coords[i]);
    cum[i] = total;
  }
  return { coords, cum };
}

export function routeLength(route: PreparedRoute): number {
  return route.cum.length ? route.cum[route.cum.length - 1] : 0;
}

export type SnapResult = { routeM: number; offM: number };

export function snapForward(
  route: PreparedRoute,
  p: LatLon,
  cursorM: number,
  windowM: number,
  maxOffM: number,
): SnapResult | null {
  const { coords, cum } = route;
  const n = coords.length;
  if (n < 2) return null;
  const endM = cursorM + windowM;

  // First segment i (vertices i..i+1) with cum[i+1] >= cursorM.
  let lo = 0;
  let hi = n - 1; // segment indices 0..n-2; hi = n-1 means none
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid + 1] >= cursorM) hi = mid;
    else lo = mid + 1;
  }

  const kLat = R * RAD;
  const kLon = R * RAD * Math.cos(p.lat * RAD);
  let best: SnapResult | null = null;

  for (let i = lo; i < n - 1 && cum[i] <= endM; i++) {
    const ax = (coords[i].lon - p.lon) * kLon;
    const ay = (coords[i].lat - p.lat) * kLat;
    const bx = (coords[i + 1].lon - p.lon) * kLon;
    const by = (coords[i + 1].lat - p.lat) * kLat;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const fx = ax + t * dx;
    const fy = ay + t * dy;
    const off = Math.sqrt(fx * fx + fy * fy);
    if (best === null || off < best.offM) {
      let m = cum[i] + t * (cum[i + 1] - cum[i]);
      if (m < cursorM) m = cursorM;
      best = { routeM: m, offM: off };
    }
  }

  return best && best.offM <= maxOffM ? best : null;
}

export function pointAt(route: PreparedRoute, m: number): LatLon {
  const { coords, cum } = route;
  const n = coords.length;
  if (n === 0) throw new Error('empty route');
  if (n === 1 || m <= 0) return { ...coords[0] };
  if (m >= cum[n - 1]) return { ...coords[n - 1] };
  // First vertex with cum >= m
  let lo = 1;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] >= m) hi = mid;
    else lo = mid + 1;
  }
  const a = coords[lo - 1];
  const b = coords[lo];
  const span = cum[lo] - cum[lo - 1];
  const t = span > 0 ? (m - cum[lo - 1]) / span : 0;
  return { lat: a.lat + t * (b.lat - a.lat), lon: a.lon + t * (b.lon - a.lon) };
}

export function findRegion(regions: Region[], p: LatLon): Region | null {
  let best: Region | null = null;
  let bestArea = Infinity;
  for (const r of regions) {
    if (p.lat >= r.south && p.lat < r.north && p.lon >= r.west && p.lon < r.east) {
      const area = (r.north - r.south) * (r.east - r.west);
      if (area < bestArea) {
        best = r;
        bestArea = area;
      }
    }
  }
  return best;
}

export function nearestOccurrence(stopPositionsM: number[], cursorM: number): number | null {
  let best: number | null = null;
  let bestD = Infinity;
  for (const pos of stopPositionsM) {
    const d = Math.abs(pos - cursorM);
    if (d < bestD) {
      best = pos;
      bestD = d;
    }
  }
  return best;
}

/**
 * Douglas-Peucker simplification with a tolerance in metres. Endpoints are always kept.
 * Works in a local equirectangular projection around the first point, which is accurate
 * enough for tolerances of ~100 m over a road trip. Iterative to avoid deep recursion.
 */
export function simplify(coords: LatLon[], toleranceM: number): LatLon[] {
  const n = coords.length;
  if (n <= 2) return coords.slice();
  const kLat = R * RAD;
  const kLon = R * RAD * Math.cos(coords[0].lat * RAD);
  const xs = coords.map((c) => (c.lon - coords[0].lon) * kLon);
  const ys = coords.map((c) => (c.lat - coords[0].lat) * kLat);
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: [number, number][] = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const dx = xs[b] - xs[a];
    const dy = ys[b] - ys[a];
    const len2 = dx * dx + dy * dy;
    let maxD = -1;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      let t = len2 > 0 ? ((xs[i] - xs[a]) * dx + (ys[i] - ys[a]) * dy) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = Math.hypot(xs[a] + t * dx - xs[i], ys[a] + t * dy - ys[i]);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > toleranceM) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return coords.filter((_, i) => keep[i] === 1);
}
