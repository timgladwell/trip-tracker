import { describe, expect, it } from 'vitest';
import {
  findRegion,
  haversineM,
  nearestOccurrence,
  pointAt,
  prepareRoute,
  routeLength,
  snapForward,
  snapPrivate,
  snapPublic,
  simplify,
  snapToGrid,
  type LatLon,
  type Region,
} from '../worker/geo';

const close = (a: number, b: number, eps = 1e-9) => expect(Math.abs(a - b)).toBeLessThan(eps);

describe('grid snapping', () => {
  it('snaps to public cell centre', () => {
    const s = snapPublic({ lat: 41.0731, lon: -81.5189 });
    close(s.lat, 41.05);
    close(s.lon, -81.575); // cell [-81.64,-81.51) -> -81.575
  });
  it('snaps to private cell centre', () => {
    const s = snapPrivate({ lat: 41.0731, lon: -81.5189 });
    close(s.lat, 41.075);
    close(s.lon, -81.5165);
  });
  it('boundary belongs to the cell above/right', () => {
    close(snapPublic({ lat: 41.1, lon: 0 }).lat, 41.15);
    close(snapPublic({ lat: 40.1, lon: 0 }).lat, 40.15);
    close(snapPublic({ lat: 40.0, lon: 0 }).lat, 40.05);
    close(snapPublic({ lat: 0, lon: 0.13 }).lon, 0.195);
    close(snapPublic({ lat: 0, lon: -0.13 }).lon, -0.065);
  });
  it('handles negative longitudes with floor', () => {
    close(snapPublic({ lat: 45, lon: -75.0 }).lon, snapPublic({ lat: 45, lon: -74.99 }).lon);
    close(snapPublic({ lat: 45, lon: -75.02 }).lon, snapPublic({ lat: 45, lon: -75.12 }).lon);
  });
  it('is stable and idempotent', () => {
    const s = snapPrivate({ lat: 44.123, lon: -79.456 });
    expect(snapPrivate(s)).toEqual(s);
    expect(snapToGrid(s, 0.01, 0.013)).toEqual(s);
  });
  it('has no float noise', () => {
    const s = snapPublic({ lat: 43.37, lon: -80.31 });
    expect(String(s.lat).length).toBeLessThan(10);
    expect(String(s.lon).length).toBeLessThan(10);
  });
});

describe('haversine', () => {
  it('1 degree latitude is about 111.2 km', () => {
    const d = haversineM({ lat: 41, lon: -81 }, { lat: 42, lon: -81 });
    expect(Math.abs(d - 111195) / 111195).toBeLessThan(0.005);
  });
  it('is zero for identical points and symmetric', () => {
    const a = { lat: 41, lon: -81 };
    const b = { lat: 43, lon: -79 };
    expect(haversineM(a, a)).toBe(0);
    close(haversineM(a, b), haversineM(b, a), 1e-6);
  });
});

const line = (n: number, dLat = 0.001): LatLon[] =>
  Array.from({ length: n }, (_, i) => ({ lat: 41 + i * dLat, lon: -81 }));

describe('prepareRoute', () => {
  it('computes cumulative distances', () => {
    const r = prepareRoute(line(4));
    expect(r.cum[0]).toBe(0);
    const seg = haversineM(r.coords[0], r.coords[1]);
    close(r.cum[3], 3 * seg, 1e-6);
    close(routeLength(r), r.cum[3]);
    expect(routeLength(prepareRoute([]))).toBe(0);
  });
});

describe('snapForward', () => {
  const r = prepareRoute(line(101)); // ~11.1 km
  const at = (m: number) => pointAt(r, m);

  it('snaps on a straight line', () => {
    const p = { ...at(5000), lon: -81 + 0.0005 }; // ~40 m east
    const s = snapForward(r, p, 0, 20000, 1000)!;
    expect(Math.abs(s.routeM - 5000)).toBeLessThan(1);
    expect(s.offM).toBeGreaterThan(30);
    expect(s.offM).toBeLessThan(50);
  });

  it('never returns routeM behind the cursor', () => {
    const s = snapForward(r, at(1000), 3000, 5000, 5000)!;
    expect(s.routeM).toBeGreaterThanOrEqual(3000);
  });

  it('snaps on an L-shaped route', () => {
    const L = prepareRoute([
      { lat: 41, lon: -81 },
      { lat: 41.05, lon: -81 },
      { lat: 41.05, lon: -80.9 },
    ]);
    const p = { lat: 41.05, lon: -80.95 };
    const s = snapForward(L, p, 0, 100000, 1000)!;
    close(s.routeM, L.cum[1] + haversineM(L.coords[1], p), 15);
    expect(s.offM).toBeLessThan(5);
  });

  it('picks the occurrence ahead of the cursor on a loop', () => {
    // out along lat then back the same way: passes the same place twice
    const out = line(51);
    const back = [...out].reverse().slice(1);
    const loop = prepareRoute([...out, ...back]);
    const mid = out[25];
    const first = loop.cum[25];
    const second = loop.cum[75];
    const a = snapForward(loop, mid, 0, 200000, 100)!;
    close(a.routeM, first, 1);
    const b = snapForward(loop, mid, first + 500, 200000, 100)!;
    close(b.routeM, second, 1);
    const c = snapForward(loop, mid, second + 500, 200000, 100);
    expect(c).toBeNull(); // only behind us (or farther than maxOff)
  });

  it('excludes points outside the window', () => {
    expect(snapForward(r, at(9000), 0, 2000, 500)).toBeNull();
    expect(snapForward(r, at(1000), 0, 2000, 500)).not.toBeNull();
  });

  it('returns null when off-route', () => {
    const p = { lat: 41.005, lon: -80.9 }; // ~8 km east
    expect(snapForward(r, p, 0, 20000, 5000)).toBeNull();
    expect(snapForward(r, p, 0, 20000, 10000)).not.toBeNull();
  });

  it('handles degenerate routes', () => {
    expect(snapForward(prepareRoute([]), { lat: 41, lon: -81 }, 0, 1000, 1000)).toBeNull();
    expect(snapForward(prepareRoute([{ lat: 41, lon: -81 }]), { lat: 41, lon: -81 }, 0, 1000, 1000)).toBeNull();
  });

  it('is fast on a 20,000-vertex route', () => {
    const big = prepareRoute(
      Array.from({ length: 20000 }, (_, i) => ({ lat: 41 + i * 0.0005, lon: -81 + Math.sin(i / 50) * 0.01 })),
    );
    const len = routeLength(big);
    const cursor = len * 0.6;
    const p = pointAt(big, cursor + 20000);
    snapForward(big, p, cursor, 150000, 25000); // warm up
    const t0 = performance.now();
    let last: ReturnType<typeof snapForward> = null;
    for (let i = 0; i < 100; i++) last = snapForward(big, p, cursor, 150000, 25000);
    const avg = (performance.now() - t0) / 100;
    console.log(`snapForward avg ${avg.toFixed(3)} ms`);
    expect(last).not.toBeNull();
    expect(Math.abs(last!.routeM - (cursor + 20000))).toBeLessThan(5);
    expect(avg).toBeLessThan(5);
  });
});

describe('pointAt', () => {
  const r = prepareRoute(line(11));
  it('interpolates and clamps', () => {
    const half = routeLength(r) / 2;
    close(pointAt(r, half).lat, 41.005, 1e-6);
    expect(pointAt(r, -5)).toEqual(r.coords[0]);
    expect(pointAt(r, 1e9)).toEqual(r.coords[10]);
  });
});

describe('findRegion', () => {
  const stop: Region = { id: 'a', name: 'Stop A', kind: 'stop', south: 41.0, west: -81.64, north: 41.2, east: -81.38 };
  const place: Region = { id: 'b', name: 'Place B', kind: 'place', south: 41.1, west: -81.51, north: 41.2, east: -81.38 };
  it('smallest area wins', () => {
    expect(findRegion([stop, place], { lat: 41.15, lon: -81.45 })?.id).toBe('b');
    expect(findRegion([place, stop], { lat: 41.15, lon: -81.45 })?.id).toBe('b');
    expect(findRegion([stop, place], { lat: 41.05, lon: -81.45 })?.id).toBe('a');
  });
  it('boundaries: inclusive south/west, exclusive north/east', () => {
    expect(findRegion([stop], { lat: 41.0, lon: -81.64 })?.id).toBe('a');
    expect(findRegion([stop], { lat: 41.2, lon: -81.5 })).toBeNull();
    expect(findRegion([stop], { lat: 41.1, lon: -81.38 })).toBeNull();
  });
  it('returns null when none', () => {
    expect(findRegion([stop, place], { lat: 45, lon: -75 })).toBeNull();
    expect(findRegion([], { lat: 45, lon: -75 })).toBeNull();
  });
});

describe('nearestOccurrence', () => {
  it('picks the nearest', () => {
    expect(nearestOccurrence([1000, 9000], 2000)).toBe(1000);
    expect(nearestOccurrence([1000, 9000], 6000)).toBe(9000);
    expect(nearestOccurrence([5000], 0)).toBe(5000);
    expect(nearestOccurrence([], 0)).toBeNull();
  });
});

describe('simplify', () => {
  it('drops near-collinear points, keeps endpoints and real bends', () => {
    // ~0.0001 deg lon is ~8 m at 40N: well inside 100 m.
    const line: LatLon[] = [
      { lat: 40, lon: -81 },
      { lat: 40.1, lon: -81.0001 },
      { lat: 40.2, lon: -81 },
      { lat: 40.3, lon: -80.8 }, // ~17 km bend
      { lat: 40.4, lon: -81 },
    ];
    const out = simplify(line, 100);
    expect(out[0]).toEqual(line[0]);
    expect(out[out.length - 1]).toEqual(line[4]);
    expect(out).toContainEqual(line[3]);
    expect(out).not.toContainEqual(line[1]);
    expect(out.length).toBeLessThan(line.length);
  });
  it('returns short inputs unchanged', () => {
    const two: LatLon[] = [{ lat: 1, lon: 1 }, { lat: 2, lon: 2 }];
    expect(simplify(two, 100)).toEqual(two);
    expect(simplify([], 100)).toEqual([]);
  });
});
