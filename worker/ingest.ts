// POST /ping: ingest an Overland batch.
//
// Overland's contract, from https://overland.p3k.app/api :
// - Body: JSON { "locations": [GeoJSON Feature...], "current"?: Feature, "trip"?: {...} }.
//   Feature.geometry = { type: "Point", coordinates: [lon, lat] }; properties include
//   timestamp ("2015-10-01T08:00:00-0700"; we also accept "Z" and "+hh:mm"),
//   horizontal_accuracy (m), speed, motion (["driving","stationary"]), battery_level, device_id.
// - Auth: `Authorization: Bearer <token>`.
// - Success: HTTP 200 with {"result":"ok"}. Only that makes the app delete the batch;
//   anything else and it re-sends later. So we reply ok only after the batch is stored,
//   and a re-sent batch is deduplicated on fix_ts (unique index, migration 0002).
// - `current` is ignored: the same point arrives later in `locations`.
//
// Privacy: raw coordinates exist only inside this request; they are snapped to the
// private and public grids immediately and never stored or logged.

import { haversineM, snapPrivate, snapPublic, type LatLon } from "./geo";
import { step, initialState, type DeriveState } from "./derive";
import type { Env } from "./index";
import { UPSERT_STATE } from "./recompute";
import { loadActiveRoute } from "./route";

const MAX_ACCURACY_M = 500;
const COUNT_STEP_M = 2000;

type Fix = { ts: number; fine: LatLon; cell: LatLon; motion: string | null; stationary: boolean };

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function parseTimestamp(s: unknown): number | null {
  if (typeof s !== "string") return null;
  const norm = s.trim().replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const ms = Date.parse(norm);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function toFix(f: any): Fix | null {
  const c = f?.geometry?.coordinates;
  const props = f?.properties;
  if (f?.geometry?.type !== "Point" || !Array.isArray(c) || !props) return null;
  const lon = c[0];
  const lat = c[1];
  if (typeof lat !== "number" || typeof lon !== "number") return null;
  if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)) return null;
  const ts = parseTimestamp(props.timestamp);
  if (ts === null) return null;
  const acc = props.horizontal_accuracy;
  if (typeof acc === "number" && acc > MAX_ACCURACY_M) return null;
  const raw = { lat, lon };
  const m: string[] = Array.isArray(props.motion)
    ? props.motion.filter((x: unknown) => typeof x === "string")
    : [];
  const stationary = m.includes("stationary") && !m.includes("driving");
  const motion = stationary ? "stationary" : (m[0] ?? null);
  return { ts, fine: snapPrivate(raw), cell: snapPublic(raw), motion, stationary };
}

export function authorized(request: Request, env: Env): boolean {
  const auth = request.headers.get("authorization") ?? "";
  return !!env.INGEST_TOKEN && safeEqual(auth, `Bearer ${env.INGEST_TOKEN}`);
}

export async function handlePing(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  if (!body || !Array.isArray(body.locations)) return json({ error: "missing locations" }, 400);

  const fixes: Fix[] = [];
  for (const f of body.locations) {
    const fix = toFix(f);
    if (fix) fixes.push(fix);
  }
  fixes.sort((a, b) => a.ts - b.ts);

  if (fixes.length > 0) {
    const db = env.DB;
    const lo = fixes[0].ts;
    const hi = fixes[fixes.length - 1].ts;
    const [existing, maxRow, stateRows, lastRun] = await db.batch([
      db.prepare("SELECT fix_ts FROM fine_points WHERE fix_ts BETWEEN ? AND ?").bind(lo, hi),
      db.prepare("SELECT MAX(fix_ts) AS m FROM fine_points"),
      db.prepare("SELECT key, value FROM state WHERE key IN ('odometer_m','last_counted','derive','recompute_needed')"),
      db.prepare("SELECT cell_lat, cell_lon FROM trail_cells ORDER BY id DESC LIMIT 1"),
    ]);
    // Latest trail run, tracked in memory while this batch extends it.
    let run = (lastRun.results[0] as { cell_lat: number; cell_lon: number } | undefined) ?? null;
    const seen = new Set((existing.results as { fix_ts: number }[]).map((r) => r.fix_ts));
    let newest = (maxRow.results[0] as { m: number | null }).m ?? -Infinity;
    const st = new Map((stateRows.results as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    let odometer: number = st.has("odometer_m") ? Number(JSON.parse(st.get("odometer_m")!)) : 0;
    let last: LatLon | null = st.has("last_counted") ? JSON.parse(st.get("last_counted")!) : null;

    // Derived route fields: step from the stored state only if it was computed against the
    // active route version and no recompute is pending; otherwise flag a recompute.
    const route = await loadActiveRoute(db);
    let needRecompute = st.get("recompute_needed") === "true";
    let derive: { version: number; state: DeriveState } | null = null;
    if (route && !needRecompute) {
      if (st.has("derive")) {
        const saved = JSON.parse(st.get("derive")!) as { version: number; state: DeriveState };
        if (saved.version === route.version) derive = saved;
        else needRecompute = true;
      } else if (newest === -Infinity) {
        derive = { version: route.version, state: initialState() };
      } else {
        needRecompute = true;
      }
    }

    const stmts: D1PreparedStatement[] = [];
    for (const fix of fixes) {
      if (seen.has(fix.ts)) continue;
      seen.add(fix.ts);
      const late = fix.ts < newest;
      if (late) needRecompute = true;
      if (!late && !fix.stationary) {
        if (last === null) {
          last = fix.fine;
        } else {
          const d = haversineM(last, fix.fine);
          if (d >= COUNT_STEP_M) {
            odometer += d;
            last = fix.fine;
          }
        }
      }
      if (fix.ts > newest) newest = fix.ts;
      stmts.push(
        db
          .prepare("INSERT OR IGNORE INTO fine_points (fix_ts, fine_lat, fine_lon, motion) VALUES (?, ?, ?, ?)")
          .bind(fix.ts, fix.fine.lat, fix.fine.lon, fix.motion),
        db
          .prepare(
            "INSERT OR IGNORE INTO points (id, fix_ts, cell_lat, cell_lon, driven_m) " +
              "SELECT id, fix_ts, ?, ?, ? FROM fine_points WHERE fix_ts = ?",
          )
          .bind(fix.cell.lat, fix.cell.lon, odometer, fix.ts),
      );
      // Summaries (trail runs, region visits) follow in-order points only; a late point
      // sets recompute_needed, and recompute rebuilds them (rebuildSummaries).
      if (!late) {
        if (run && run.cell_lat === fix.cell.lat && run.cell_lon === fix.cell.lon) {
          stmts.push(
            db.prepare("UPDATE trail_cells SET last_ts = ? WHERE id = (SELECT MAX(id) FROM trail_cells)").bind(fix.ts),
          );
        } else {
          run = { cell_lat: fix.cell.lat, cell_lon: fix.cell.lon };
          stmts.push(
            db
              .prepare("INSERT INTO trail_cells (first_ts, last_ts, cell_lat, cell_lon) VALUES (?, ?, ?, ?)")
              .bind(fix.ts, fix.ts, fix.cell.lat, fix.cell.lon),
          );
        }
      }
      if (!late && derive && route) {
        const res = step(route, derive.state, {
          fixTs: fix.ts,
          fineLat: fix.fine.lat,
          fineLon: fix.fine.lon,
          cellLat: fix.cell.lat,
          cellLon: fix.cell.lon,
        });
        derive = { version: derive.version, state: res.state };
        stmts.push(
          db
            .prepare(
              "UPDATE points SET route_version = ?, region = ?, route_m = ?, remain_m = ? " +
                "WHERE id = (SELECT id FROM fine_points WHERE fix_ts = ?)",
            )
            .bind(route.version, res.out.region, res.out.routeM, res.out.remainM, fix.ts),
        );
        if (res.out.region) {
          stmts.push(
            db
              .prepare("INSERT OR IGNORE INTO region_visits (region, first_ts) VALUES (?, ?)")
              .bind(res.out.region, fix.ts),
          );
        }
      }
    }
    if (stmts.length > 0) {
      const upsert = UPSERT_STATE;
      stmts.push(
        db.prepare(upsert).bind("odometer_m", JSON.stringify(odometer)),
        db.prepare(upsert).bind("last_counted", JSON.stringify(last)),
      );
      if (derive) stmts.push(db.prepare(upsert).bind("derive", JSON.stringify(derive)));
      if (needRecompute) stmts.push(db.prepare(upsert).bind("recompute_needed", "true"));
      await db.batch(stmts);
    }
  }
  // One structured line per batch for Workers Logs (#53): the batch size, so
  // each invocation's cpuTimeMs can be matched to it (#97). Never log the body
  // or any coordinate; the raw fixes are Tim's real-time location.
  console.log(JSON.stringify({ event: "ping", fixes: body.locations.length }));
  return json({ result: "ok" });
}
