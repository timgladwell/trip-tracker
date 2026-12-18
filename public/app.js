import {
  chooseUnit, formatDistance, splitLine, cursorM, statusSentence, hasStarted,
  dedupeLine, collapseStops, currentLeg, boundsAspect, mapHeightPx, headingDeg, sleighPose, MARKER,
} from "./lib.js";

const REFRESH_MS = 5 * 60 * 1000;
const FUZZ_RADIUS_M = 5500;
const $ = (id) => document.getElementById(id);

const map = L.map("map", { zoomControl: true }).setView([42, -80], 5);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 18,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

const layers = L.layerGroup().addTo(map);
let route = null;
let state = null;
let fitted = false;
let unit;
let showAllStops = false;

function storedUnit() {
  try { return localStorage.getItem("unit"); } catch { return null; }
}
unit = chooseUnit(navigator.language, storedUnit());

$("unit").addEventListener("click", () => {
  unit = unit === "mi" ? "km" : "mi";
  try { localStorage.setItem("unit", unit); } catch { /* ignore */ }
  renderPanel();
});

$("stops-toggle").addEventListener("click", () => {
  showAllStops = !showAllStops;
  renderPanel();
});

async function getJson(url) {
  try {
    const res = await fetch(url, { cache: "no-store" });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// A stop occurrence counts as reached once progress is past it, so a stop
// visited twice on the loop is only ticked the second time when we get there.
// Without a progress figure, fall back to "this region has been visited".
function reached(stop, visited) {
  const cur = cursorM(state);
  if (cur == null || !hasStarted(state)) return visited.has(stop.id);
  return stop.routeM <= cur + 1;
}

// Each image is anchored and rotated about the reindeer's nose (see MARKER in
// lib.js). The label is a separate icon and never tilts; it goes on the side
// the reindeer faces, clear of the sleigh trailing behind.
function sleighHtml(heading) {
  const { west, tiltDeg } = sleighPose(heading);
  const s = west ? MARKER.west : MARKER.east;
  const origin = `${s.anchor[0]}px ${s.anchor[1]}px`;
  return {
    west,
    anchor: s.anchor,
    html: `<img src="${s.src}" width="${MARKER.size[0]}" height="${MARKER.size[1]}" alt="" style="transform-origin: ${origin}; transform: rotate(${tiltDeg}deg)">`,
  };
}

function renderMap() {
  layers.clearLayers();
  const visited = new Set((state?.visited ?? []).map((v) => v.id));
  const bounds = [];

  if (route?.line?.length) {
    const cur = cursorM(state);
    const style = { color: "#2563eb", weight: 4 };
    if (cur == null || !hasStarted(state)) {
      L.polyline(dedupeLine(route.line), { ...style, dashArray: "8 8", opacity: 0.7 }).addTo(layers);
    } else {
      const { behind, ahead } = splitLine(route.line, cur, route.totalM);
      if (behind.length > 1) L.polyline(behind, style).addTo(layers);
      // Out-and-back stretches would draw dashes over dashes and read as solid.
      if (ahead.length > 1) L.polyline(dedupeLine(ahead), { ...style, dashArray: "8 8", opacity: 0.7 }).addTo(layers);
    }
    bounds.push(...route.line);
  }

  const trail = state?.trail ?? [];
  if (trail.length > 1) L.polyline(trail, { color: "#c0392b", weight: 2 }).addTo(layers);
  if (!route?.line?.length) bounds.push(...trail);

  // Stop pins: the route's stops carry no coordinates, so place each on the
  // line at its routeM.
  if (route?.line?.length) {
    for (const s of route.stops ?? []) {
      const p = splitLine(route.line, s.routeM, route.totalM).point;
      if (!p) continue;
      const done = reached(s, visited);
      L.circleMarker(p, {
        radius: 7, weight: 2, color: "#1f2937",
        fillColor: "#1f2937", fillOpacity: done ? 1 : 0,
      }).bindTooltip(s.name).addTo(layers);
    }
  }

  if (state?.latest) {
    const c = state.latest.cell;
    L.circle(c, { radius: FUZZ_RADIUS_M, color: "#c0392b", weight: 2, fillOpacity: 0.2 }).addTo(layers);
    // Art is 2.4x the shown size for sharp high-DPI screens. The reindeer's nose
    // marks the centre of the fuzzed cell, not a precise position.
    const sleigh = sleighHtml(headingDeg(state, route));
    L.marker(c, {
      interactive: false,
      icon: L.divIcon({
        className: "",
        html: sleigh.html,
        iconSize: MARKER.size, iconAnchor: sleigh.anchor,
      }),
    }).addTo(layers);
    const text = state.latest.region?.name ?? "About here";
    L.marker(c, {
      interactive: false,
      icon: L.divIcon({
        className: "",
        html: `<span class="here-label${sleigh.west ? " west" : ""}">${escapeHtml(text)}</span>`,
        iconSize: [0, 0], iconAnchor: [sleigh.west ? 12 : -12, 10],
      }),
    }).addTo(layers);
  }

  if (!fitted && bounds.length) {
    const b = L.latLngBounds(bounds);
    const h = mapHeightPx(
      boundsAspect([b.getSouth(), b.getWest()], [b.getNorth(), b.getEast()]),
      window.innerWidth, window.innerHeight,
    );
    $("map").style.height = `${h}px`;
    map.invalidateSize();
    map.fitBounds(b, { padding: [24, 24], maxZoom: 12 });
    fitted = true;
  }
}

function renderPanel() {
  $("status").textContent = statusSentence(state);
  $("driven").textContent = formatDistance(state?.drivenM, unit);
  // Before the trip there is no progress, so the whole route is left to go.
  const left = hasStarted(state) ? state?.remainM : (state?.remainM ?? state?.totalM ?? route?.totalM);
  $("remain").textContent = left == null ? "unknown" : "about " + formatDistance(left, unit);
  $("unit").textContent = unit === "mi" ? "Show km" : "Show miles";
  const visited = new Set((state?.visited ?? []).map((v) => v.id));
  renderStops(visited);
}

// Default: the leg we are on (stop behind, stop ahead, progress between).
// The toggle expands to every stop, collapsed and ticked as before.
function renderStops(visited) {
  const list = $("stops");
  const toggle = $("stops-toggle");
  list.replaceChildren();
  const stops = route?.stops ?? [];
  const leg = showAllStops ? null : currentLeg(stops, cursorM(state), hasStarted(state));
  toggle.hidden = stops.length < 2;
  toggle.setAttribute("aria-expanded", String(showAllStops || !leg));
  toggle.textContent = showAllStops || !leg ? "Show current leg only" : "Show all stops";
  if (!leg) {
    for (const s of collapseStops(stops, (st) => reached(st, visited))) {
      const li = document.createElement("li");
      li.textContent = s.name;
      if (s.reached) li.className = "visited";
      list.append(li);
    }
    return;
  }
  const stopItem = (s) => {
    const li = document.createElement("li");
    li.textContent = s.name;
    if (reached(s, visited)) li.className = "visited";
    return li;
  };
  const bar = document.createElement("li");
  bar.className = "leg-progress";
  const meter = document.createElement("progress");
  meter.max = Math.max(1, leg.lengthM);
  meter.value = leg.doneM;
  const toGo = formatDistance(leg.lengthM - leg.doneM, unit);
  const note = document.createElement("span");
  note.textContent = leg.phase === "after" ? "Arrived" : leg.phase === "before" ? `${formatDistance(leg.lengthM, unit)} to drive` : `${toGo} to go`;
  meter.setAttribute("aria-label", "Progress on this leg");
  bar.append(meter, note);
  list.append(stopItem(stops[leg.from]), bar, stopItem(stops[leg.to]));
}

async function refresh() {
  const next = await getJson("/state");
  if (next) state = next;
  renderMap();
  renderPanel();
}

async function init() {
  route = await getJson("/route");
  await refresh();
  setInterval(refresh, REFRESH_MS);
}
init();
