import {
  chooseUnit, formatDistance, splitLine, cursorM, statusSentence, hasStarted,
  dedupeLine, collapseStops, formatBuild, currentLeg, boundsAspect, mapHeightPx, headingDeg, sleighPose, MARKER, markerWidthFor, markerAtWidth, containShift, isNarrow, snapZoom, haversineM, rocketHome, trebuchetRange, formatSpeed, formatDuration, parabolaPath, bananasTravelled, frodoProgress, parkedPose, privacyNote, readyToLeave, legVia, legTitle,
} from "./lib.js";

const REFRESH_MS = 5 * 60 * 1000;
const FUZZ_RADIUS_M = 5500;
const $ = (id) => document.getElementById(id);

const map = L.map("map", { zoomControl: true, zoomSnap: 0.5 }).setView([42, -80], 5);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 18,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

const layers = L.layerGroup().addTo(map);
let route = null;
let state = null;
let fitted = false;
let fitBounds = null; // the route (plus trail) bounds the map is fitted to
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
  const M = markerAtWidth(markerWidthFor(map.getZoom(), window.innerWidth));
  const s = west ? M.west : M.east;
  const origin = `${s.anchor[0]}px ${s.anchor[1]}px`;
  return {
    west,
    anchor: s.anchor,
    size: M.size,
    html: `<img src="${s.src}" width="${M.size[0]}" height="${M.size[1]}" alt="" style="transform-origin: ${origin}; transform: rotate(${tiltDeg}deg)">`,
  };
}

// Frame the route, then keep the marker in view (#94). The story is the route
// and the progress along it, so the view is never centred on the marker.
// 1. Fit the route on the half-step grid (zoomSnap 0.5). Leaflet's
//    getBoundsZoom only snaps down, so read the unsnapped zoom (zoomSnap
//    briefly 0) and snap it ourselves: down on wide screens (the whole route
//    fits), up on phones (a closer view; a far corner may be cut off).
// 2. Measure the marker and label boxes as drawn (rotated) and pan just enough
//    to bring them inside. Query the elements only now: the zoom change
//    redrew the marker (setIcon on zoomend, #88), replacing its <img>.
function fitKeepingMarkerInside(b) {
  const pad = L.point(24, 24);
  const step = 0.5;
  const snap = map.options.zoomSnap;
  map.options.zoomSnap = 0;
  const ideal = map.getBoundsZoom(b, false, pad);
  map.options.zoomSnap = snap;
  const narrow = isNarrow(window.innerWidth);
  let zoom = snapZoom(ideal, step, narrow, 12);
  // Wide screens show the whole route: if panning to keep the marker in view
  // pushes part of the route out, back off half a step and try again. Phones
  // accept a cut-off far corner for the closer view (#94).
  for (let i = 0; i < 4; i++) {
    map.setView(b.getCenter(), zoom, { animate: false });
    panMarkerIntoView();
    if (narrow || map.getBounds().contains(b)) return;
    zoom -= step;
  }
}

// Pan just enough to bring the marker and its label fully inside the map.
// Query the elements now: a zoom change redrew the marker (setIcon on
// zoomend, #88), replacing its <img>.
function panMarkerIntoView() {
  const els = [...document.querySelectorAll("#map img[src^='/img/marker'], #map .here-label")];
  if (!els.length) return;
  const m = $("map").getBoundingClientRect();
  const boxes = els.map((e) => {
    const r = e.getBoundingClientRect();
    return { left: r.left - m.left, top: r.top - m.top, right: r.right - m.left, bottom: r.bottom - m.top };
  });
  const size = map.getSize();
  const { dx, dy } = containShift({ width: size.x, height: size.y }, boxes);
  if (dx || dy) map.panBy([-dx, -dy], { animate: false });
}

function sleighIcon(s) {
  return L.divIcon({ className: "", html: s.html, iconSize: s.size, iconAnchor: s.anchor });
}

// The marker's size follows the zoom (#88). Redrawn in place, no refit; this
// also fires inside fitBounds, so the fit loop measures the size it lands on.
let sleighMarker = null;
let sleighHeading = null;
function resizeSleigh() {
  if (sleighMarker) sleighMarker.setIcon(sleighIcon(sleighHtml(sleighHeading)));
}
map.on("zoomend", resizeSleigh);

function renderMap() {
  sleighMarker = null;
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

  // Position: the fuzzed cell once there is a fix; before it, the reindeer
  // waits at the route's start with no fuzz circle (#105).
  const parked = state?.latest ? null : parkedPose(route);
  if (state?.latest || parked) {
    const c = parked ? parked.cell : state.latest.cell;
    const heading = parked ? parked.heading : headingDeg(state, route);
    if (!parked) L.circle(c, { radius: FUZZ_RADIUS_M, color: "#c0392b", weight: 2, fillOpacity: 0.2 }).addTo(layers);
    // Art is 7.2x the shown size for sharp high-DPI screens. The reindeer's nose
    // marks the centre of the fuzzed cell, not a precise position.
    const sleigh = sleighHtml(heading);
    sleighMarker = L.marker(c, { interactive: false, icon: sleighIcon(sleigh) }).addTo(layers);
    sleighHeading = heading;
    const text = parked ? (parked.name ? readyToLeave(parked.name) : "Ready to leave") : (state.latest.region?.name ?? "About here");
    L.marker(c, {
      interactive: false,
      icon: L.divIcon({
        className: "",
        html: `<span class="here-label${sleigh.west ? " west" : ""}">${escapeHtml(text)}</span>`,
        iconSize: [0, 0], iconAnchor: [sleigh.west ? 12 : -12, 10],
      }),
    }).addTo(layers);
  }

  fitBounds = bounds.length ? L.latLngBounds(bounds) : null;
  if (!fitted && fitBounds) {
    sizeAndFit();
    fitted = true;
  }
}

// Map height follows the viewport and the route's shape; then fit. Runs on
// first render and on resize (#86), never on the 5-minute data refresh, which
// would undo a viewer's pan or zoom.
function sizeAndFit() {
  const b = fitBounds;
  fittedWidth = window.innerWidth;
  const h = mapHeightPx(
    boundsAspect([b.getSouth(), b.getWest()], [b.getNorth(), b.getEast()]),
    window.innerWidth, window.innerHeight,
  );
  $("map").style.height = `${h}px`;
  map.invalidateSize();
  fitKeepingMarkerInside(b);
}

// Width changes only: iOS Safari fires resize whenever its toolbar shows or
// hides on scroll (a height-only change), and refitting then would undo a
// viewer's zoom just for scrolling the page. Rotation changes the width too.
let resizeTimer;
let fittedWidth = window.innerWidth;
function onResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!fitBounds || window.innerWidth === fittedWidth) return;
    fittedWidth = window.innerWidth;
    sizeAndFit();
  }, 200);
}
window.addEventListener("resize", onResize);
window.addEventListener("orientationchange", onResize);

function renderPanel() {
  $("status").textContent = statusSentence(state, Date.now(), parkedPose(route)?.name);
  const note = privacyNote(state?.delaySeconds);
  if (note) $("privacy").textContent = note;
  $("driven").textContent = formatDistance(state?.drivenM, unit);
  // Before the trip there is no progress, so the whole route is left to go.
  const left = hasStarted(state) ? state?.remainM : (state?.remainM ?? state?.totalM ?? route?.totalM);
  $("remain").textContent = left == null ? "unknown" : "about " + formatDistance(left, unit);
  $("unit").textContent = unit === "mi" ? "Show km" : "Show miles";
  const visited = new Set((state?.visited ?? []).map((v) => v.id));
  renderStops(visited);
  renderCow();
}

// "Details" section (issues #71, #95): public numbers only. Range is
// straight-line from the fuzzed cell to the route's last point.
const SVG_NS = "http://www.w3.org/2000/svg";
function svgEl(name, attrs, text) {
  const e = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (text != null) e.textContent = text;
  return e;
}

// The two end points are plain circles with ids so icons can replace them.
function trebuchetSvg(rangeM, apexM) {
  const W = 320, H = 140;
  const g = parabolaPath(W, H);
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "trebuchet", role: "img",
    "aria-label": `A 45 degree flight of ${formatDistance(rangeM, unit)}, apex ${formatDistance(apexM, unit)} up` });
  const line = (c, x1, y1, x2, y2) => svgEl("line", { class: c, x1, y1, x2, y2 });
  svg.append(line("tb-ground", 0, g.start.y, W, g.start.y));
  svg.append(svgEl("path", { class: "tb-arc", d: g.path }));
  const m = g.spanMarker, h = g.heightMarker;
  svg.append(line("tb-dim", m.x1, m.y, m.x2, m.y), line("tb-dim", m.x1, m.y - 4, m.x1, m.y + 4), line("tb-dim", m.x2, m.y - 4, m.x2, m.y + 4));
  svg.append(svgEl("text", { class: "tb-label", x: m.labelX, y: m.labelY + 4, "text-anchor": "middle" }, formatDistance(rangeM, unit)));
  svg.append(line("tb-dim", h.x, h.y1, h.x, h.y2));
  svg.append(svgEl("text", { class: "tb-label", x: h.labelX, y: h.labelY + 4 }, formatDistance(apexM, unit)));
  // Tim's trebuchet stands on the ground at the launch point (public/img/trebuchet.svg,
  // drawn TB_H high, its base centred on the point). Until the file exists the circle stays.
  const TB_H = 40;
  const circle = svgEl("circle", { id: "tb-launch", class: "tb-end", cx: g.start.x, cy: g.start.y, r: 5 });
  svg.append(circle);
  const probe = new Image();
  probe.onload = () => {
    const w = (probe.naturalWidth / probe.naturalHeight) * TB_H || TB_H;
    const img = svgEl("image", { id: "tb-launch-img", href: "/img/trebuchet.svg", x: g.start.x - w / 2, y: g.start.y - TB_H, width: w, height: TB_H, "aria-hidden": "true" });
    circle.replaceWith(img);
  };
  probe.src = "/img/trebuchet.svg";
  svg.append(svgEl("circle", { id: "tb-target", class: "tb-end tb-home", cx: g.end.x, cy: g.end.y, r: 5 }));
  svg.append(svgEl("circle", { class: "tb-apex", cx: g.apex.x, cy: g.apex.y, r: 2.5 }));
  return svg;
}

function renderCow() {
  const body = $("cow-body");
  const started = hasStarted(state);
  const end = route?.line?.length ? route.line[route.line.length - 1] : null;
  // Before departure there is no position: the launch point is the route's start.
  const from = started ? state.latest.cell : route?.line?.[0];
  const range = trebuchetRange(from, end);
  const rocket = rocketHome(range);
  body.replaceChildren();
  const add = (tag, text, cls) => {
    const e = document.createElement(tag);
    e.textContent = text;
    if (cls) e.className = cls;
    body.append(e);
    return e;
  };
  add("p", "Assuming a spherical cow,", "cow-intro");
  if (rocket) {
    add("h3", "Trebuchet home");
    body.append(trebuchetSvg(range, rocket.apexM));
    add("p", `Launch speed ${formatSpeed(rocket.speedMs, unit)}. Flight time ${formatDuration(rocket.flightS)}. Energy: ${Math.round(rocket.bigMacs).toLocaleString()} Big Macs.`);
  } else if (from && end) {
    add("h3", "Trebuchet home");
    add("p", "No siege required: we're already in the castle.");
  }
  const driven = started ? state.drivenM : 0;
  const bananas = bananasTravelled(driven);
  if (bananas != null) add("h3", `${bananas.toLocaleString()} \u{1F34C}`);
  const frodo = frodoProgress(driven);
  if (frodo) {
    add("h3", "Frodo's walk");
    const row = document.createElement("div");
    row.className = "walk";
    const pic = document.createElement("img"); // hidden until public/img/frodo.png loads
    pic.className = "walk-frodo";
    pic.alt = "";
    pic.hidden = true;
    pic.onload = () => { pic.hidden = false; };
    pic.src = "/img/frodo.png";
    const track = document.createElement("div");
    track.className = "walk-track";
    const bar = document.createElement("progress");
    bar.max = 1;
    bar.value = frodo.fraction;
    bar.setAttribute("aria-label", "Share of Frodo's walk from the Shire to Mount Doom");
    const mark = (cls, ch, left) => {
      const e = document.createElement("span");
      e.className = `walk-mark ${cls}`;
      e.setAttribute("aria-hidden", "true");
      e.textContent = ch;
      e.style.left = `${left}%`;
      return e;
    };
    track.append(bar, mark("walk-volcano", "\u{1F30B}", 100), mark("walk-ring", "\u{1F48D}", frodo.ringPercent));
    row.append(pic, track);
    body.append(row);
    const pct = (n) => `${Math.round(n).toLocaleString()}%`;
    add("p", frodo.over > 0
      ? `${pct(frodo.percent)} of the way from the Shire to Mount Doom (${formatDistance(2863000, unit)}): we've out-walked Frodo by ${pct(frodo.over)}.`
      : `${pct(frodo.percent)} of the way from the Shire to Mount Doom (${formatDistance(2863000, unit)}).`);
  }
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
  // A day-trip destination ("via") is ticked once its region has been visited. /state has no
  // visit time per leg, so once progress is known it must also be at or past the leg's start
  // (a later leg's Newmarket isn't ticked by an earlier visit); otherwise visited at all.
  const viaReached = (v, from) => {
    const cur = cursorM(state);
    const started = cur == null || !hasStarted(state) || from.routeM <= cur + 1;
    return started && visited.has(v.id);
  };
  const viaItems = (items) =>
    items.map((v) => {
      const li = document.createElement("li");
      li.textContent = v.name;
      li.className = v.reached ? "via visited" : "via";
      return li;
    });
  if (!leg) {
    for (const s of collapseStops(stops, (st) => reached(st, visited), route?.legs, viaReached)) {
      const li = document.createElement("li");
      li.textContent = s.name;
      if (s.reached) li.className = "visited";
      list.append(li, ...viaItems(s.via));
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
  const via = legVia(stops, route?.legs, leg.from, viaReached);
  if (via.length) {
    const title = document.createElement("li");
    title.className = "leg-title";
    title.textContent = legTitle(stops[leg.from].name, via, stops[leg.to].name);
    list.append(title);
  }
  list.append(stopItem(stops[leg.from]), ...viaItems(via), bar, stopItem(stops[leg.to]));
}

const REPO = "https://github.com/timgladwell/trip-tracker";
// GitHub mark: Octicons "mark-github" 16px path, MIT licence, https://github.com/primer/octicons
const GITHUB_MARK = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"></path></svg>';

// Built from fixed markup plus escaped text; nothing from /state reaches innerHTML unescaped.
function renderBuild() {
  const { sha, short, deployed } = formatBuild(state?.build, navigator.language);
  const version = sha
    ? `<a href="${REPO}/commit/${sha}">v${escapeHtml(short)}</a>`
    : "local build";
  const when = sha && deployed ? ` · deployed ${escapeHtml(deployed)}` : "";
  $("build").innerHTML = `<a href="${REPO}">${GITHUB_MARK}Source</a> · ${version}${when}`;
}

async function refresh() {
  const next = await getJson("/state");
  if (next) state = next;
  renderMap();
  renderPanel();
  renderBuild();
}

async function init() {
  route = await getJson("/route");
  await refresh();
  setInterval(refresh, REFRESH_MS);
}
init();
