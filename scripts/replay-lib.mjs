// Pure helpers for scripts/replay.mjs and test/node/replay.test.ts. No I/O.
// Types are in replay-lib.d.mts so the TypeScript checker sees them.

export const DEFAULT_MOTION = 'driving';
export const MIN_STEP_MS = 1000;
const EARTH_RADIUS_M = 6371008.8;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

export function haversineM(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

// UTC offset in minutes of an ISO 8601 timestamp ("Z", "-05:00" or "-0500").
export function parseOffsetMinutes(iso) {
  if (/Z$/.test(iso)) return 0;
  const m = /([+-])(\d{2}):?(\d{2})$/.exec(iso);
  if (!m) throw new Error(`No UTC offset in timestamp: ${iso}`);
  const mins = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === '-' ? -mins : mins;
}

// Overland's timestamp form, e.g. 2026-12-20T09:00:00-0500, whole seconds.
export function formatOverlandTime(ms, offsetMin) {
  const wall = new Date(Math.round(ms / 1000) * 1000 + offsetMin * 60000).toISOString();
  const abs = Math.abs(offsetMin);
  const sign = offsetMin < 0 ? '-' : '+';
  const hh = String(Math.trunc(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${wall.slice(0, 19)}${sign}${hh}${mm}`;
}

function attr(attrs, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`).exec(attrs);
  return m ? m[1] : null;
}

// Returns [{ late, points: [{ lat, lon, time, motion }] }] in document order.
// time is epoch ms, or null when the trkpt has no <time>.
export function parseGpx(xml) {
  const segments = [];
  const segRe = /<trkseg\b[^>]*>([\s\S]*?)<\/trkseg>/g;
  let seg;
  while ((seg = segRe.exec(xml))) {
    const body = seg[1];
    const late = /<desc>\s*late\s*<\/desc>/.test(body);
    const points = [];
    const ptRe = /<trkpt\b([^>]*?)(?:\/>|>([\s\S]*?)<\/trkpt>)/g;
    let pt;
    while ((pt = ptRe.exec(body))) {
      const lat = attr(pt[1], 'lat');
      const lon = attr(pt[1], 'lon');
      if (lat === null || lon === null) throw new Error('trkpt without lat/lon');
      const inner = pt[2] ?? '';
      const t = /<time>\s*([^<]+?)\s*<\/time>/.exec(inner);
      const mo = /<motion>\s*([^<]+?)\s*<\/motion>/.exec(inner);
      const time = t ? Date.parse(t[1]) : null;
      if (time !== null && Number.isNaN(time)) throw new Error(`Bad <time>: ${t[1]}`);
      points.push({
        lat: Number(lat),
        lon: Number(lon),
        time,
        motion: mo ? mo[1] : DEFAULT_MOTION,
      });
    }
    segments.push({ late, points });
  }
  if (segments.length === 0) throw new Error('No <trkseg> found in GPX');
  return segments;
}

// Flattens the GPX into points with epoch ms, filling missing times.
// Missing times: first point gets `start`; each later one advances by
// haversine distance / speed from the previous point in document order
// (at least MIN_STEP_MS, so timestamps stay strictly increasing).
// Speed (m/s) is derived from neighbouring times, or speedKmh when it can't be.
// Returned in document order; planReplay does the late reordering.
export function buildTrack(xml, { start, speedKmh = 90 }) {
  const speedMps = speedKmh / 3.6;
  const startMs = Date.parse(start);
  if (Number.isNaN(startMs)) throw new Error(`Bad --start: ${start}`);
  const out = [];
  let prev = null;
  for (const seg of parseGpx(xml)) {
    for (const pt of seg.points) {
      let ms;
      let speed;
      const dist = prev ? haversineM(prev, pt) : 0;
      if (pt.time !== null) {
        ms = pt.time;
      } else if (prev === null) {
        ms = startMs;
      } else {
        ms = prev.ms + Math.max(MIN_STEP_MS, (dist / speedMps) * 1000);
      }
      if (pt.motion === 'stationary') {
        speed = 0;
      } else if (prev && ms - prev.ms > 0) {
        speed = dist / ((ms - prev.ms) / 1000);
      } else {
        speed = speedMps;
      }
      const point = {
        ms,
        lat: pt.lat,
        lon: pt.lon,
        motion: pt.motion,
        speed: Math.round(speed * 100) / 100,
        late: seg.late,
      };
      out.push(point);
      prev = point;
    }
  }
  return out;
}

export function toFeature(p, offsetMin) {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
    properties: {
      timestamp: formatOverlandTime(p.ms, offsetMin),
      horizontal_accuracy: 10,
      speed: p.speed,
      motion: [p.motion],
      device_id: 'replay',
    },
  };
}

function chunk(items, size) {
  const groups = [];
  for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size));
  return groups;
}

// Builds POST bodies. Non-late points are batched first, in order; points from
// `<desc>late</desc>` segments go in their own batches after all others.
export function planReplay(xml, { start, speedKmh = 90, batchSize = 50 }) {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`--batch must be a positive integer, got ${batchSize}`);
  }
  const offsetMin = parseOffsetMinutes(start);
  const track = buildTrack(xml, { start, speedKmh });
  const onTime = track.filter((p) => !p.late);
  const late = track.filter((p) => p.late);
  const groups = [...chunk(onTime, batchSize), ...chunk(late, batchSize)];
  const batches = groups.map((g) => ({
    locations: g.map((p) => toFeature(p, offsetMin)),
  }));
  return { offsetMin, pointCount: track.length, batches };
}

// Throws unless the URL is http(s) on localhost or 127.0.0.1, or allowRemote.
export function checkReplayUrl(url, { allowRemote = false } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Not a valid URL: ${url}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Replay URL must be http or https: ${url}`);
  }
  if (!allowRemote && !LOCAL_HOSTS.has(u.hostname)) {
    throw new Error('Remote replays need an approved gate; see CLAUDE.md');
  }
  return u.href;
}
