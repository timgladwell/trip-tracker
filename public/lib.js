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

/** The headline sentence for the status panel. */
export function statusSentence(state, now = Date.now()) {
  if (!hasStarted(state)) return "The trip hasn't started yet";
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
