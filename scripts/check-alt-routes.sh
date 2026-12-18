#!/usr/bin/env bash
# End-to-end check of the alternate-route cases of #38, local only (never contacts Cloudflare).
# Each case: fresh local D1, load the sample route (load-route.mjs + wrangler d1 execute --local),
# `wrangler dev --local`, replay the GPX, read /state, assert.
#
# Usage: scripts/check-alt-routes.sh [screenshot-dir]
#   With a screenshot-dir, phone-width screenshots of the page after cases 1 and 3 are saved
#   there as alt-case1.png and alt-case3.png (needs google-chrome; map tiles will not load
#   offline, which is expected). Port: ALT_PORT (default 8900).
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${ALT_PORT:-8900}"
SHOTS="${1:-}"
if curl -s -o /dev/null "http://localhost:$PORT/"; then echo "port $PORT is already in use; set ALT_PORT" >&2; exit 2; fi
WORK="$(mktemp -d)"
DEV_PID=""
# wrangler dev starts child processes, so stop the whole process group it was started in.
stop_dev() {
  if [ -n "$DEV_PID" ]; then
    kill -TERM -- "-$DEV_PID" 2>/dev/null || true
    wait "$DEV_PID" 2>/dev/null || true
    DEV_PID=""
  fi
}
cleanup() {
  stop_dev
  rm -rf "$WORK"
}
trap cleanup EXIT
export WRANGLER_HIDE_BANNER=true
FAILED=0
START="$(date -u -d '3 hours ago' +%Y-%m-%dT%H:%M:%SZ)"

# run_case <name> <route dir under test/fixtures/alt-routes> <gpx> <max points or 0> <screenshot name or ''>
# Leaves the state JSON in $WORK/<name>.json for the assertions below.
run_case() {
  local name="$1" route="$2" gpx="$3" limit="$4" shot="$5"
  local persist="$WORK/$name-state" track="$WORK/$name.gpx"
  node -e '
    const [src, dst, limit] = process.argv.slice(1);
    const fs = require("fs");
    let xml = fs.readFileSync(src, "utf8");
    if (Number(limit) > 0) {
      const pts = xml.match(/<trkpt[\s\S]*?<\/trkpt>/g).slice(0, Number(limit)).join("\n");
      xml = xml.replace(/<trkseg>[\s\S]*<\/trkseg>/, "<trkseg>\n" + pts + "\n</trkseg>");
    }
    fs.writeFileSync(dst, xml);
  ' "test/fixtures/gpx/$gpx" "$track" "$limit"
  npx wrangler d1 migrations apply DB --local --persist-to "$persist" >/dev/null
  node scripts/load-route.mjs "test/fixtures/alt-routes/$route" --version 1 --out "$WORK/route.sql" >/dev/null
  npx wrangler d1 execute DB --local --persist-to "$persist" --file "$WORK/route.sql" >/dev/null
  setsid npx wrangler dev --local --port "$PORT" --persist-to "$persist" --var INGEST_TOKEN:dev-token >"$WORK/dev.log" 2>&1 &
  DEV_PID=$!
  for _ in $(seq 1 60); do curl -sf "http://localhost:$PORT/" >/dev/null 2>&1 && break; sleep 1; done
  node scripts/replay.mjs "$track" --url "http://localhost:$PORT/ping" --start "$START" >"$WORK/replay.log" 2>&1 \
    || { cat "$WORK/replay.log"; exit 1; }
  curl -sf "http://localhost:$PORT/state" >"$WORK/$name.json"
  if [ -n "$shot" ] && [ -n "$SHOTS" ]; then
    mkdir -p "$SHOTS"
    google-chrome --headless=new --no-sandbox --disable-gpu --hide-scrollbars --window-size=420,1000 \
      --virtual-time-budget=5000 --screenshot="$SHOTS/$shot" "http://localhost:$PORT/" >/dev/null 2>&1 || true
  fi
  stop_dev
}

# expect <name> <jq boolean expression over /state> <description>
expect() {
  local name="$1" expr="$2" what="$3"
  if jq -e "$expr" "$WORK/$name.json" >/dev/null; then
    echo "  ok   $what"
  else
    echo "  FAIL $what"
    FAILED=1
  fi
  return 0
}
show() { jq -c '{remainKm: (.remainM/1000|floor), totalKm: (.totalM/1000|floor), offRoute: .latest.offRoute, region: .latest.region.id, trailCells: (.trail|length)}' "$WORK/$1.json"; }

echo "case 1: parallel highway ~8 km away"
run_case case1 highway alt-parallel-8km.gpx 0 alt-case1.png
show case1
expect case1 '.latest.offRoute == false' "not off-route at the end"
expect case1 '.remainM < 2000' "left to go ~0 at the east end"
expect case1 '.latest.region.id == "east-end"' "arrived in East End"

echo "case 2: parallel highway ~15 km away, bend to ~20 km"
run_case case2 highway alt-parallel-15km.gpx 0 ""
show case2
expect case2 '.latest.offRoute == false' "not off-route at the end"
expect case2 '.remainM < 2000' "left to go ~0 at the east end"

echo "case 3: detour ~35 km away, checked mid-detour (fix 80) and at the end"
run_case case3-mid highway alt-detour-35km.gpx 80 alt-case3.png
show case3-mid
expect case3-mid '.latest.offRoute == true' "off-route while away"
expect case3-mid '.remainM > 90000' "left to go held near where it left the plan"
run_case case3 highway alt-detour-35km.gpx 0 ""
show case3
expect case3 '.latest.offRoute == false' "back on route at the end"
expect case3 '.remainM < 2000' "left to go ~0 at the east end"

echo "case 4: skipped day trip (base -> day trip -> base -> next stop), checked at fix 20, 60, 90 and at the end"
for k in 20 60 90 0; do
  run_case "case4-$k" day-trip alt-skipped-day-trip.gpx "$k" ""
  echo "  fix $k:"; show "case4-$k"
done
# The route is 180 km: 40 out, 40 back, 100 to the next stop. The track is on the way to the next stop.
expect case4-20 '.remainM > 150000' "fix 20: day trip still counted (~80 km behind; known, #38 case 4 measurement)"
expect case4-60 '.remainM < 60000' "fix 60: left to go is right again (about 120 km done after the day trip)"
expect case4-0 '.remainM < 2000' "left to go ~0 at the next stop"
expect case4-0 '.latest.offRoute == false' "not off-route"

[ "$FAILED" = 0 ] && echo "all alt-route checks passed" || { echo "alt-route checks FAILED"; exit 1; }
