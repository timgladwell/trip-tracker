// Pure helpers for the page (no DOM, no Leaflet), tested in test/node/page-lib.test.ts.

const EARTH_R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;

export function haversineM(a, b) {
  const dLat = rad(b[0] - a[0]);
  const dLon = rad(b[1] - a[1]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Unit from a stored choice ("mi" | "km") or, failing that, the browser language. */
export function chooseUnit(language, stored) {
  if (stored === "mi" || stored === "km") return stored;
  return language === "en-US" ? "mi" : "km";
}

export function formatDistance(meters, unit, locale) {
  if (meters == null || !Number.isFinite(meters)) return "unknown";
  const value = unit === "mi" ? meters / 1609.344 : meters / 1000;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value)} ${unit}`;
}

/**
 * Split `line` at `cursorM` metres along it. Both halves include the split
 * point. If the line's own length differs from totalM, the cursor is scaled.
 */
export function splitLine(line, cursorM, totalM) {
  if (!line || line.length === 0) return { behind: [], ahead: [], point: null };
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + haversineM(line[i - 1], line[i]));
  const len = cum[cum.length - 1];
  let target = Number.isFinite(cursorM) ? cursorM : 0;
  if (totalM && len > 0) target = (target * len) / totalM;
  target = Math.max(0, Math.min(len, target));
  if (line.length === 1 || len === 0) return { behind: [line[0]], ahead: [line[0]], point: line[0] };
  let i = 1;
  while (i < line.length - 1 && cum[i] < target) i++;
  const seg = cum[i] - cum[i - 1];
  const t = seg > 0 ? (target - cum[i - 1]) / seg : 0;
  const a = line[i - 1];
  const b = line[i];
  const point = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  return {
    behind: [...line.slice(0, i), point],
    ahead: [point, ...line.slice(i)],
    point,
  };
}

/** Cursor along the route in metres, or null when unknown. */
export function cursorM(state) {
  if (!state || state.totalM == null || state.remainM == null) return null;
  return Math.max(0, state.totalM - state.remainM);
}

export function formatAge(ms) {
  const mins = Math.max(0, Math.round(ms / 60000));
  if (mins < 60) return `${Math.max(1, mins)} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h >= 24) {
    const d = Math.floor(h / 24);
    return `${d} day${d === 1 ? "" : "s"}`;
  }
  return m >= 30 ? `${h}.5 h` : `${h} h`;
}

export function hasStarted(state) {
  return !!(state && state.latest);
}

/** "Ready to leave Akron": the label and status before any fix (#105). */
export function readyToLeave(name) {
  return `Ready to leave ${name}`;
}

/**
 * Where the reindeer waits before the first fix (#105): the route line's start
 * (the first stop), facing along the opening of leg 1, with the first stop's
 * name. Not a measured position, so the page draws no fuzz circle. Null
 * without a route line. Name is null if the route has no stops.
 */
export function parkedPose(route) {
  if (!route?.line?.length) return null;
  return {
    cell: route.line[0],
    heading: routeBearing(route.line, 0, route.totalM),
    name: route.stops?.[0]?.name ?? null,
  };
}

/**
 * The headline sentence for the status panel. `parkedName` (the first stop's
 * name) turns the not-started sentence into "Ready to leave <name>".
 */
export function statusSentence(state, now = Date.now(), parkedName = null) {
  if (!hasStarted(state)) return parkedName ? readyToLeave(parkedName) : "The trip hasn't started yet";
  const { latest, between } = state;
  if (latest.offRoute) return "Off the planned route";
  if (latest.region && latest.region.name) {
    const age = formatAge(now - Date.parse(latest.fixTs));
    return `Last seen near ${latest.region.name}, about ${age} ago`;
  }
  const behind = between && between.behind;
  const ahead = between && between.ahead;
  if (behind && ahead) return `Somewhere on the road between ${behind} and ${ahead}`;
  if (behind) return `Somewhere on the road after ${behind}`;
  if (ahead) return `Somewhere on the road before ${ahead}`;
  return "Somewhere on the road";
}

/**
 * The footer's promise about the data, from /state's `delaySeconds`: "about
 * 10 km and at least an hour old", "about 10 km, shown as it happens" for 0,
 * "about 10 km and at least 30 minutes old" and so on in between. The 10 km is
 * the public grid (CLAUDE.md). Null if the delay is not known.
 */
export function privacyNote(delaySeconds) {
  if (!Number.isFinite(delaySeconds) || delaySeconds < 0) return null;
  const n = Math.round(delaySeconds);
  const plural = (v, unit) => `${v} ${unit}${v === 1 ? "" : "s"}`;
  let age;
  if (n === 0) return "Positions are approximate (about 10 km), shown as it happens.";
  if (n === 3600) age = "an hour";
  else if (n % 3600 === 0) age = plural(n / 3600, "hour");
  else if (n >= 3600) age = `${Math.round(n / 360) / 10} hours`;
  else if (n >= 60) age = plural(Math.round(n / 60), "minute");
  else age = plural(n, "second");
  return `Positions are approximate (about 10 km) and at least ${age} old.`;
}

/**
 * Drop the segments of `line` whose midpoint lies within `thresholdM` of the
 * midpoint of an earlier kept segment, so a stretch driven twice (out and back)
 * is drawn once. Returns runs of consecutive kept segments, each a polyline
 * (Leaflet accepts the array of runs as one multi-polyline). Midpoints go into
 * a grid hash of `thresholdM` cells, so it is linear in the line's length.
 */
export function dedupeLine(line, thresholdM = 200) {
  if (!line || line.length < 2) return line && line.length ? [line] : [];
  const lat0 = line[0][0];
  const kx = 111320 * Math.cos(rad(lat0));
  const ky = 111320;
  const grid = new Map();
  const runs = [];
  let run = null;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const cx = Math.floor((mid[1] * kx) / thresholdM);
    const cy = Math.floor((mid[0] * ky) / thresholdM);
    let dup = false;
    for (let dx = -1; dx <= 1 && !dup; dx++) {
      for (let dy = -1; dy <= 1 && !dup; dy++) {
        const hits = grid.get(`${cx + dx},${cy + dy}`);
        if (hits && hits.some((m) => haversineM(m, mid) <= thresholdM)) dup = true;
      }
    }
    if (dup) {
      run = null;
      continue;
    }
    const key = `${cx},${cy}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(mid);
    if (!run) {
      run = [a];
      runs.push(run);
    }
    run.push(b);
  }
  return runs;
}

/**
 * Day-trip destinations of the leg leaving stop `from`, from /route's `legs` (each
 * `{ seq, via: [{ id, name }] }`; absent on route versions loaded before #107, so none).
 * `isReached(viaItem, fromStop)` decides per destination. Returns [{ name, reached }].
 */
export function legVia(stops, legs, from, isReached) {
  const via = legs?.[from]?.via ?? [];
  return via.map((v) => ({ name: v.name, reached: !!isReached(v, stops[from]) }));
}

/** "Pickering \u2192 Newmarket \u2192 Pickering": the leg's stops with its day-trip destinations between. */
export function legTitle(fromName, via, toName) {
  return [fromName, ...via.map((v) => v.name), toName].join(" \u2192 ");
}

/**
 * Stop list for display: consecutive entries with the same name become one,
 * ticked if either occurrence is reached. `isReached(stop)` decides per entry.
 * Each entry carries `via`, the day-trip destinations of the leg leaving it (see
 * `legVia`; `legs` and `isViaReached` as there). Two same-named stops are NOT merged
 * when the leg between them has day-trip destinations: Pickering -> Newmarket ->
 * Pickering stays visible as a leg instead of vanishing into one "Pickering".
 */
export function collapseStops(stops, isReached, legs = [], isViaReached = () => false) {
  const out = [];
  (stops ?? []).forEach((s, i) => {
    const done = !!isReached(s);
    const via = legVia(stops, legs, i, isViaReached);
    const last = out[out.length - 1];
    if (last && last.name === s.name && !last.via.length) {
      last.reached = last.reached || done;
      last.via = via;
    } else out.push({ name: s.name, reached: done, via });
  });
  return out;
}

/** Aspect ratio (width / height, on the ground) of a lat/lon box [[s, w], [n, e]]. */
export function boundsAspect(sw, ne) {
  const h = Math.abs(ne[0] - sw[0]);
  const w = Math.abs(ne[1] - sw[1]) * Math.cos(rad((sw[0] + ne[0]) / 2));
  return h > 0 ? w / h : Infinity;
}

/** Map height in px: what the route's aspect wants at this width, within 45-70% of the viewport. */
export function mapHeightPx(aspect, viewportW, viewportH) {
  const want = Number.isFinite(aspect) && aspect > 0 ? viewportW / aspect : Infinity;
  return Math.round(Math.max(0.45 * viewportH, Math.min(0.7 * viewportH, want)));
}

/** Initial bearing from a to b ([lat, lon]), degrees clockwise from north in [0, 360). */
export function bearingDeg(a, b) {
  const rad = Math.PI / 180;
  const dLon = (b[1] - a[1]) * rad;
  const y = Math.sin(dLon) * Math.cos(b[0] * rad);
  const x = Math.cos(a[0] * rad) * Math.sin(b[0] * rad) - Math.sin(a[0] * rad) * Math.cos(b[0] * rad) * Math.cos(dLon);
  if (x === 0 && y === 0) return null;
  return (Math.atan2(y, x) / rad + 360) % 360;
}

/**
 * Bearing of the planned route at `cursorM`, measured between the points
 * `spanM` before and after it along the line (clamped at the ends) so one kink
 * doesn't swing it. Null when the line has no extent.
 */
export function routeBearing(line, cursorM, totalM, spanM = 5000) {
  if (!line || line.length < 2) return null;
  const at = (m) => splitLine(line, m, totalM).point;
  const from = Number.isFinite(cursorM) ? cursorM : 0;
  return bearingDeg(at(from - spanM), at(from + spanM));
}

/**
 * Bearing of the last move between two distinct trail cells ([lat, lon], oldest
 * first). Coarse (11 km grid). Null with fewer than two distinct cells.
 */
export function trailBearing(trail) {
  if (!trail || trail.length < 2) return null;
  const last = trail[trail.length - 1];
  for (let i = trail.length - 2; i >= 0; i--) {
    if (trail[i][0] !== last[0] || trail[i][1] !== last[1]) return bearingDeg(trail[i], last);
  }
  return null;
}

/**
 * Heading for the position image: the route's bearing at the progress point
 * when on-route, else the trail's; null when neither is known.
 */
export function headingDeg(state, route) {
  const cur = cursorM(state);
  if (state?.latest && !state.latest.offRoute && route?.line?.length > 1 && cur != null) {
    return routeBearing(route.line, cur, route.totalM);
  }
  return trailBearing(state?.trail);
}

// Steepest the sleigh tilts, in degrees. A cartoon on a map, not a compass:
// steep enough to read as climbing or descending, never standing on end.
export const MAX_TILT_DEG = 45;

/**
 * Pose for a bearing (degrees clockwise from north). Eastbound [0, 180) uses
 * the east-facing image; westbound [180, 360) uses the west-facing one (a
 * separate image, so the people keep their seats once the real art lands).
 * `tiltDeg` is a screen-space CSS rotate (positive = clockwise), clamped to
 * +-MAX_TILT_DEG: north-east and north-west both point up, south-east and
 * south-west both point down. Null: east-facing, level.
 */
export function sleighPose(bearing) {
  if (bearing == null || !Number.isFinite(bearing)) return { west: false, tiltDeg: 0 };
  const b = ((bearing % 360) + 360) % 360;
  const clamp = (t) => Math.max(-MAX_TILT_DEG, Math.min(MAX_TILT_DEG, t));
  const west = b >= 180;
  return { west, tiltDeg: clamp(west ? b - 270 : b - 90) + 0 };
}

// The position image: a reindeer pulling the sleigh, drawn by scripts/make-marker.py
// at 7.2x the display size (art/marker/anchors.json "scale"). `anchor` is the reindeer's nose in CSS px, copied from
// art/marker/anchors.json (the script measures it); the image is placed and
// tilted about that point, so the nose is the (fuzzed) location. Rerun the
// script and update these numbers together; test/node/page-lib.test.ts checks
// they match anchors.json.
export const MARKER = {
  size: [50, 26],
  east: { src: "/img/marker.webp", anchor: [47.8, 11.7] },
  west: { src: "/img/marker-west.webp", anchor: [2.2, 11.7] },
};

// Display width (CSS px) of the marker by map zoom: small when the whole trip
// is in view (it would cover too much map on a phone), large when zoomed in so
// the faces are recognisable (#88). Interpolated between entries, clamped at
// both ends. Tune the numbers here only.
export const MARKER_WIDTH_BY_ZOOM = [[6, 50], [8, 100], [10, 135], [12, 160]];

// Screens at least this wide (CSS px) are "wide": the whole route is fitted at
// the closest half step that contains it, and the marker is drawn larger. Below
// it (a phone) the fit takes the higher zoom instead (#94). Tune here only.
export const NARROW_BELOW_PX = 600;
// Factor on the table's width on wide screens, so desktop isn't stuck at the phone size.
export const WIDE_MARKER_FACTOR = 1.4;

export function isNarrow(innerWidth) {
  return innerWidth < NARROW_BELOW_PX;
}

/** Marker width for a zoom and screen width: the table, times WIDE_MARKER_FACTOR on wide screens. */
export function markerWidthFor(zoom, innerWidth) {
  return markerWidthForZoom(zoom) * (isNarrow(innerWidth) ? 1 : WIDE_MARKER_FACTOR);
}

/**
 * `ideal` (the unsnapped zoom at which the route just fits) on the `step` grid:
 * down to the step below by default, so the route is contained (wide screens);
 * `higher` takes the step above when it falls between steps, a closer view that
 * cuts off a far corner (phones). Capped at `max`.
 */
export function snapZoom(ideal, step, higher, max = Infinity) {
  const n = ideal / step;
  const k = higher ? Math.ceil(n - 1e-6) : Math.floor(n + 1e-6);
  return Math.min(k * step, max);
}

export function markerWidthForZoom(zoom, table = MARKER_WIDTH_BY_ZOOM) {
  if (!Number.isFinite(zoom) || zoom <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i++) {
    const [z1, w1] = table[i];
    if (zoom <= z1) {
      const [z0, w0] = table[i - 1];
      return w0 + ((w1 - w0) * (zoom - z0)) / (z1 - z0);
    }
  }
  return table[table.length - 1][1];
}

/** MARKER scaled to `width` CSS px wide: size and nose anchors scale together. */
export function markerAtWidth(width) {
  const f = width / MARKER.size[0];
  const sc = (v) => Math.round(v * f * 10) / 10;
  const side = (m) => ({ src: m.src, anchor: [sc(m.anchor[0]), sc(m.anchor[1])] });
  return { size: [sc(MARKER.size[0]), sc(MARKER.size[1])], east: side(MARKER.east), west: side(MARKER.west) };
}

/**
 * The leg to show by default in the stop list: `from` and `to` are indexes
 * into `stops` (ordered, each with routeM), `doneM` of `lengthM` driven.
 * `phase`: "before" (not started: the first leg), "during", or "after"
 * (progress at the last stop: the last leg, fully driven). A stop counts as
 * passed within 1 m, like the page's `reached`. Null with fewer than two stops.
 */
export function currentLeg(stops, cursorM, started) {
  if (!stops || stops.length < 2) return null;
  const last = stops.length - 1;
  const leg = (from, phase, cur) => {
    const lengthM = Math.max(0, stops[from + 1].routeM - stops[from].routeM);
    const doneM = Math.max(0, Math.min(lengthM, cur - stops[from].routeM));
    return { from, to: from + 1, phase, lengthM, doneM };
  };
  if (!started || cursorM == null || !Number.isFinite(cursorM)) return leg(0, "before", stops[0].routeM);
  if (cursorM + 1 >= stops[last].routeM) return leg(last - 1, "after", stops[last].routeM);
  let from = 0;
  for (let i = 0; i < last; i++) if (stops[i].routeM <= cursorM + 1) from = i;
  return leg(from, "during", cursorM);
}

/**
 * Footer facts from /state's `build` ({ sha, versionId, deployedAt }, any of
 * them null or missing, as locally). Returns { sha, short, deployed }: `short`
 * is the 7-character commit, `deployed` a local date and time, each null when
 * unknown or unusable. With no sha the page says "local build".
 */
export function formatBuild(build, locale) {
  const sha = typeof build?.sha === "string" && /^[0-9a-f]{7,64}$/i.test(build.sha) ? build.sha : null;
  const t = build?.deployedAt ? new Date(build.deployedAt) : null;
  const deployed = t && !Number.isNaN(t.getTime())
    ? t.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })
    : null;
  return { sha, short: sha ? sha.slice(0, 7) : null, deployed };
}

// "Details" (spherical cow): silly physics on the public numbers (issues #71, #95).
// Frictionless, flat-Earth projectile maths; nothing here touches precise data.
export const GRAVITY = 9.81; // m/s^2
export const CAR_KG = 907; // a 2,000 lb car
export const BIG_MAC_J = 2.3e6; // about 550 kcal

/**
 * Best-case (45 degree) launch of a projectile to range `rangeM` on level
 * ground with no air: v = sqrt(R g), t = sqrt(2) v / g, apex = R / 4. Energy is
 * 1/2 m v^2 for a car of `massKg`. Null for a range that is not positive.
 */
export function rocketHome(rangeM, massKg = CAR_KG, g = GRAVITY) {
  if (!Number.isFinite(rangeM) || rangeM <= 0) return null;
  const speedMs = Math.sqrt(rangeM * g);
  const flightS = (Math.SQRT2 * speedMs) / g;
  const energyJ = 0.5 * massKg * speedMs * speedMs;
  return { speedMs, flightS, apexM: rangeM / 4, energyJ, bigMacs: energyJ / BIG_MAC_J };
}

export const HOME_THRESHOLD_M = 1000;

/**
 * Trebuchet range from `from` to the route's last point `end`, rounded to the
 * km. Null (no siege needed) when either is missing or the straight line is
 * under HOME_THRESHOLD_M, so a fix in the home cell counts as home (#106).
 */
export function trebuchetRange(from, end) {
  if (!from || !end) return null;
  const d = haversineM(from, end);
  if (!Number.isFinite(d) || d < HOME_THRESHOLD_M) return null;
  return Math.round(d / 1000) * 1000;
}

/** Launch speed as "3,565 km/h (990 m/s)" or "2,215 mph (990 m/s)"; "unknown" if not a speed. */
export function formatSpeed(speedMs, unit, locale) {
  if (!Number.isFinite(speedMs) || speedMs < 0) return "unknown";
  const n = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  const main = unit === "mi" ? `${n.format((speedMs * 3600) / 1609.344)} mph` : `${n.format((speedMs * 3600) / 1000)} km/h`;
  return `${main} (${n.format(speedMs)} m/s)`;
}

/** Seconds as "2 min 23 s" (or "1 h 5 min" from an hour up). */
export function formatDuration(s) {
  if (!Number.isFinite(s) || s < 0) return "unknown";
  const t = Math.round(s);
  if (t >= 3600) return `${Math.floor(t / 3600)} h ${Math.round((t % 3600) / 60)} min`;
  return t >= 60 ? `${Math.floor(t / 60)} min ${t % 60} s` : `${t} s`;
}

export const BANANA_M = 0.1778; // 7 inches
export const FRODO_M = 2863000; // the Shire to Mount Doom

/** Whole bananas, laid end to end, along `drivenM`; null if that is not a distance. */
export function bananasTravelled(drivenM) {
  if (!Number.isFinite(drivenM) || drivenM < 0) return null;
  return Math.round(drivenM / BANANA_M);
}

/** `drivenM` as a share of Frodo's walk: fraction (0..1, for a progress bar), percent, and percent past 100. */
export function frodoProgress(drivenM, walkM = FRODO_M) {
  if (!Number.isFinite(drivenM) || drivenM < 0) return null;
  const percent = (drivenM / walkM) * 100;
  // ringPercent: where the ring sits along the bar, clamped to the volcano at 100.
  return { fraction: Math.min(percent / 100, 1), ringPercent: Math.min(percent, 100), percent, over: Math.max(percent - 100, 0) };
}

/**
 * Geometry for the trebuchet drawing in a `width` x `height` box with
 * `margin` {left,right,top,bottom}. A 45 degree flight is a parabola whose
 * apex is a quarter of its range, so the drawing keeps one scale on both axes
 * and uses the largest range that fits. The parabola is a quadratic Bezier
 * (exact for a parabola) from `start` to `end` on the ground line. The span
 * arrow sits below the ground, the apex marker rises from it. Null if the box
 * is too small.
 */
export function parabolaPath(width, height, margin = { left: 12, right: 12, top: 20, bottom: 36 }) {
  const availW = width - margin.left - margin.right;
  const availH = height - margin.top - margin.bottom;
  if (!(availW > 0) || !(availH > 0)) return null;
  const span = Math.min(availW, 4 * availH);
  const x0 = margin.left + (availW - span) / 2;
  const x1 = x0 + span;
  const ground = height - margin.bottom;
  const rise = span / 4;
  const midX = x0 + span / 2;
  return {
    span,
    rise,
    path: `M${x0} ${ground} Q${midX} ${ground - span / 2} ${x1} ${ground}`,
    start: { x: x0, y: ground },
    end: { x: x1, y: ground },
    apex: { x: midX, y: ground - rise },
    spanMarker: { x1: x0, x2: x1, y: ground + 16, labelX: midX, labelY: ground + 26 },
    heightMarker: { x: midX, y1: ground, y2: ground - rise, labelX: midX + 6, labelY: ground - rise / 2 },
  };
}

/**
 * How far to move the map content so every box is inside the map with
 * `margin` px to spare. `map` is the map's {width, height}; `boxes` are
 * on-screen boxes {left, top, right, bottom} in map-container px (the marker
 * as drawn, rotated, and its label). Returns {dx, dy}: the content moves by
 * that much, so Leaflet's `panBy` takes the negation. All boxes move as one;
 * if together they are wider or taller than the map, the left/top edge wins.
 * No boxes, or all inside: {dx: 0, dy: 0}.
 */
export function containShift(map, boxes, margin = 8) {
  if (!boxes.length) return { dx: 0, dy: 0 };
  const left = Math.min(...boxes.map((b) => b.left));
  const top = Math.min(...boxes.map((b) => b.top));
  const right = Math.max(...boxes.map((b) => b.right));
  const bottom = Math.max(...boxes.map((b) => b.bottom));
  const axis = (lo, hi, size) => {
    if (lo < margin) return margin - lo;
    if (hi > size - margin) return Math.max((size - margin) - hi, margin - lo);
    return 0;
  };
  return { dx: axis(left, right, map.width), dy: axis(top, bottom, map.height) };
}
