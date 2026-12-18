import { chooseUnit, formatDistance, splitLine, cursorM, statusSentence, hasStarted } from "./lib.js";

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

function storedUnit() {
  try { return localStorage.getItem("unit"); } catch { return null; }
}
unit = chooseUnit(navigator.language, storedUnit());

$("unit").addEventListener("click", () => {
  unit = unit === "mi" ? "km" : "mi";
  try { localStorage.setItem("unit", unit); } catch { /* ignore */ }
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

function renderMap() {
  layers.clearLayers();
  const visited = new Set((state?.visited ?? []).map((v) => v.id));
  const bounds = [];

  if (route?.line?.length) {
    const cur = cursorM(state);
    const style = { color: "#2563eb", weight: 4 };
    if (cur == null || !hasStarted(state)) {
      L.polyline(route.line, { ...style, dashArray: "8 8", opacity: 0.7 }).addTo(layers);
    } else {
      const { behind, ahead } = splitLine(route.line, cur, route.totalM);
      if (behind.length > 1) L.polyline(behind, style).addTo(layers);
      if (ahead.length > 1) L.polyline(ahead, { ...style, dashArray: "8 8", opacity: 0.7 }).addTo(layers);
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
    L.circleMarker(c, { radius: 5, color: "#c0392b", fillColor: "#c0392b", fillOpacity: 1 }).addTo(layers);
    const text = state.latest.region?.name ?? "About here";
    L.marker(c, {
      interactive: false,
      icon: L.divIcon({
        className: "",
        html: `<span class="here-label">${escapeHtml(text)}</span>`,
        iconSize: [0, 0], iconAnchor: [-10, 10],
      }),
    }).addTo(layers);
  }

  if (!fitted && bounds.length) {
    map.fitBounds(L.latLngBounds(bounds), { padding: [20, 20] });
    fitted = true;
  }
}

function renderPanel() {
  $("status").textContent = statusSentence(state);
  $("driven").textContent = formatDistance(state?.drivenM, unit);
  $("remain").textContent =
    state?.remainM == null ? "unknown" : "about " + formatDistance(state.remainM, unit);
  $("unit").textContent = unit === "mi" ? "Show km" : "Show miles";
  const visited = new Set((state?.visited ?? []).map((v) => v.id));
  const list = $("stops");
  list.replaceChildren();
  for (const s of route?.stops ?? []) {
    const li = document.createElement("li");
    li.textContent = s.name;
    if (reached(s, visited)) li.className = "visited";
    list.append(li);
  }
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
