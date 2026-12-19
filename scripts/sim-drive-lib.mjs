// Core of scripts/sim-drive.mjs: the drive plan (pure) and the pacing loop
// (clock, network and logging injected), so both run under test/node/ without
// waiting. Types are in sim-drive-lib.d.mts. Design: #66.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { haversineM, toFeature } from './replay-lib.mjs';

export const DEFAULTS = {
  legN: 1,
  startKm: 0,
  speedKmh: 90,
  fixEverySec: 30,
  sendEverySec: 60,
  offlineAtMin: 15,
  offlineForMin: 12,
  minutes: 45,
  maxBatch: 0,
};

// Coordinates ([lon, lat]) of leg `legN` (1-based, in route.json's order) from a
// trip-data-format directory: processed/route.json and processed/legs/*.geojson.
export async function loadLeg(dir, legN) {
  const processed = join(dir, 'processed');
  const route = JSON.parse(await readFile(join(processed, 'route.json'), 'utf8'));
  const file = route.legs?.[legN - 1];
  if (!file) throw new Error(`--leg ${legN}: route.json has ${route.legs?.length ?? 0} legs`);
  const gj = JSON.parse(await readFile(join(processed, 'legs', file), 'utf8'));
  const geom = gj.type === 'Feature' ? gj.geometry : gj;
  if (geom?.type !== 'LineString') throw new Error(`${file}: not a LineString`);
  return geom.coordinates;
}

// Point `km` along a [lon, lat] line, or null past its end.
function pointAt(coords, cumM, km) {
  const m = km * 1000;
  if (m > cumM[cumM.length - 1]) return null;
  let i = 1;
  while (i < cumM.length - 1 && cumM[i] < m) i++;
  const span = cumM[i] - cumM[i - 1];
  const f = span === 0 ? 0 : (m - cumM[i - 1]) / span;
  const [lon0, lat0] = coords[i - 1];
  const [lon1, lat1] = coords[i];
  return { lon: lon0 + (lon1 - lon0) * f, lat: lat0 + (lat1 - lat0) * f };
}

// Plans a drive along `coords` ([lon, lat] pairs) in real time from startMs.
// Returns { fixes, batches, endReason, durationS, legKm }.
//   fixes:   [{ t, ms, lat, lon, km, speed }]; t is seconds after the start, one
//            every fixEverySec, so fix i has t = i * fixEverySec. speed is m/s.
//   batches: [{ atS, from, to }]; at atS seconds the app sends fixes[from..to).
//            A send inside the offline window is skipped, so the first send
//            after it holds the whole queue. Fixes left when the drive ends go
//            in one last batch at the end. With maxBatch > 0 a send of more
//            fixes goes out as several back-to-back entries of at most
//            maxBatch, sharing one atS, as Overland drains its queue.
//   endReason: 'minutes' or 'leg-end'.
export function planDrive(coords, opts, startMs) {
  const o = { ...DEFAULTS, ...opts };
  for (const k of ['speedKmh', 'fixEverySec', 'sendEverySec', 'minutes']) {
    if (!(o[k] > 0)) throw new Error(`${k} must be positive, got ${o[k]}`);
  }
  if (!(Number.isInteger(o.maxBatch) && o.maxBatch >= 0)) throw new Error(`maxBatch must be a whole number, 0 or more, got ${o.maxBatch}`);
  if (!(o.startKm >= 0)) throw new Error(`startKm must be 0 or more, got ${o.startKm}`);
  if (coords.length < 2) throw new Error('A leg needs at least two points');

  const cumM = [0];
  for (let i = 1; i < coords.length; i++) {
    const a = { lon: coords[i - 1][0], lat: coords[i - 1][1] };
    const b = { lon: coords[i][0], lat: coords[i][1] };
    cumM.push(cumM[i - 1] + haversineM(a, b));
  }
  const legKm = cumM[cumM.length - 1] / 1000;
  if (o.startKm > legKm) throw new Error(`startKm ${o.startKm} is past the leg's end (${legKm.toFixed(1)} km)`);

  const speedMps = o.speedKmh / 3.6;
  const limitS = o.minutes * 60;
  const fixes = [];
  let endReason = 'minutes';
  for (let i = 0; ; i++) {
    const t = i * o.fixEverySec;
    if (t > limitS) break;
    const km = o.startKm + (speedMps * t) / 1000;
    const p = pointAt(coords, cumM, km);
    if (!p) {
      endReason = 'leg-end';
      break;
    }
    fixes.push({ t, ms: startMs + t * 1000, lat: p.lat, lon: p.lon, km, speed: Math.round(speedMps * 100) / 100 });
  }

  const lastT = fixes[fixes.length - 1].t;
  const offFrom = o.offlineAtMin * 60;
  const offTo = offFrom + o.offlineForMin * 60;
  const batches = [];
  let sent = 0;
  const flush = (atS) => {
    let to = sent;
    while (to < fixes.length && fixes[to].t <= atS) to++;
    for (let from = sent; from < to; ) {
      const end = o.maxBatch > 0 ? Math.min(to, from + o.maxBatch) : to;
      batches.push({ atS, from, to: end });
      from = end;
    }
    sent = to;
  };
  for (let s = o.sendEverySec; s <= lastT; s += o.sendEverySec) {
    if (s >= offFrom && s < offTo && o.offlineForMin > 0) continue;
    flush(s);
  }
  flush(Math.max(lastT, 0));
  return { fixes, batches, endReason, durationS: lastT, legKm, maxBatch: o.maxBatch };
}

export function batchBody(fixes) {
  return { locations: fixes.map((f) => toFeature({ ...f, motion: 'driving' }, 0)) };
}

// Runs a plan in real time. A batch that doesn't come back {"result":"ok"} is
// kept and goes out with the next send, as Overland does (in pieces of at most
// plan.maxBatch, each accepted before the next goes, and none sent after a
// failure); the end of the plan
// gets `finalRetries` more tries, `retryGapMs` apart.
//   send(body) -> { status, text }   (throws on a network error)
//   sleep(ms), now() -> ms, log(line), record(entry): injected.
// Returns { attempts, failures, sentFixes, pending } (pending: fixes never accepted).
export async function runDrive(plan, { send, sleep, now, log, record, startMs, finalRetries = 3, retryGapMs = 30000 }) {
  let queue = [];
  const totals = { attempts: 0, failures: 0, sentFixes: 0, pending: 0 };
  const attemptOne = async (label, n) => {
    const chunk = queue.slice(0, n);
    const body = batchBody(chunk);
    let status = 0;
    let text = '';
    try {
      ({ status, text } = await send(body));
    } catch (e) {
      text = `network error: ${e instanceof Error ? e.message : e}`;
    }
    let ok = false;
    try {
      ok = JSON.parse(text).result === 'ok';
    } catch {
      ok = false;
    }
    totals.attempts++;
    await record({ sentAt: new Date(now()).toISOString(), label, fixes: chunk.length, status, reply: text, ok, body });
    if (ok) {
      log(`${label}: ${chunk.length} fixes ok`);
      totals.sentFixes += chunk.length;
      queue = queue.slice(chunk.length);
    } else {
      totals.failures++;
      log(`${label}: ${chunk.length} fixes NOT accepted (HTTP ${status}: ${text}); will retry at the next send`);
    }
    return ok;
  };
  const attempt = async (label) => {
    const cap = plan.maxBatch > 0 ? plan.maxBatch : Infinity;
    let part = 0;
    while (queue.length > 0) {
      part++;
      const tag = queue.length > cap || part > 1 ? `${label} part ${part}` : label;
      if (!(await attemptOne(tag, cap))) return;
    }
  };

  for (let i = 0; i < plan.batches.length; i++) {
    const b = plan.batches[i];
    const wait = startMs + b.atS * 1000 - now();
    if (wait > 0) await sleep(wait);
    queue.push(...plan.fixes.slice(b.from, b.to));
    await attempt(`batch ${i + 1}/${plan.batches.length} (+${b.atS}s)`);
  }
  for (let r = 1; queue.length > 0 && r <= finalRetries; r++) {
    await sleep(retryGapMs);
    await attempt(`final retry ${r}/${finalRetries}`);
  }
  totals.pending = queue.length;
  return totals;
}
