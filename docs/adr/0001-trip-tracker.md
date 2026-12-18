# Holiday road trip tracker — solution design

Dec 15, 2026 · @Tim

## Summary

A public page at `trip.zerpzorp.com` shows friends and family roughly where we are on the \~2,000-mile Christmas loop, how far we've driven, and about how far is left. We leave on Sunday, December 20, 2026. The iPhone posts location to a Cloudflare Worker, which snaps each fix to coarse grids the moment it arrives, so no precise coordinates are ever stored. A static Leaflet page draws the planned route and the actual fuzzed trail, using only data at least an hour old. It costs nothing, the homelab isn’t involved, and it gets thrown away after the trip.

**Goals**

- A fun, glanceable map: planned route, where we've been, an approximate current position, and stop names as we reach them.
- "Driven" and "left to go" numbers that stay roughly right when the plan changes.
- No purchases, no new hosting, no public exposure of the homelab.
- Fuzzing and delay as default best practice, applied on the server before anything is readable.

**Non-goals**

- Safety or scheduling. Google Maps location sharing already covers that.
- Exact positions, live real-time tracking, or turn-by-turn accuracy.
- Keeping it running after the trip, or reusing it for other trips.

## Requirements and constraints

The trip is a loop of roughly 2,000 miles from Akron through Ontario and western Quebec, with several overnight stops. The itinerary itself lives in the private trip-data repo, not in this doc. Stops, order and highways can change with weather and who's home, and the plan includes day trips from overnight stops.

| Area | Requirement or constraint |
| --- | --- |
| Deadline | Working before we leave on Sunday, December 20, 2026 |
| Audience | Friends and family, a group wide enough to treat the page as public |
| Position accuracy | About 10 km of fuzz on every published point; nothing finer than about 1 km stored anywhere |
| Freshness | Published points are at least 1 hour old |
| Distances | "Driven" and "left to go" are approximate and stay sensible through side trips and plan changes |
| Units | Miles for `en-US` browsers, km for everyone else, with a toggle |
| Map | Covers Ohio, southern Ontario and western Quebec |
| Route changes | The route can be updated before driving, or afterwards to match what we actually drove |
| Route data | Kept out of the public repo |
| Device | iPhone, plugged in for the whole drive, with a North America data plan |
| Cost | $0: stays within the Cloudflare free plan; no per-ping devices such as the inReach |
| Domain | Served from `trip.zerpzorp.com`. zerpzorp.com is shared with the homelab setup, so changes on Cloudflare are kept to a minimum and need human approval |
| Homelab | Stays unreachable from the internet; this project doesn't touch it |
| Lifetime | Christmas 2026 trip only. Data exported as a keepsake, then everything torn down; it can be redeployed from GitHub |

## Architecture overview

*Diagram: Only fuzzed, hour-old data leaves the Worker (architecture · phone, Worker, D1, page)*

Each fix is snapped to grids inside `POST /ping`, and the raw coordinates are thrown away. Only `GET /state` and `GET /route` serve data, and `/state` only returns cells at least an hour old. The private `state` table and the 1 km history are never served. Code deploys from the public repo; trip data loads from a private one. The homelab isn't involved.

## Location capture

Overland on the iPhone records location in the background and posts batches of GeoJSON points to `POST /ping` on the Worker, at an interval we choose. It keeps collecting points while the phone is offline and sends them later. Each point carries a timestamp, coordinates, speed and a motion state such as driving or stationary ([Overland](https://github.com/aaronpk/Overland-iOS)).

- **Auth:** an access token sent with every request. The Worker rejects anything without it.
- **Motion state:** stationary points don’t add to the distance driven, and the page can show “parked”.
- **Batches:** one request carries many points, and all of them have to be processed within a single request’s CPU budget. Batches are kept modest, with the size tuned in testing.
- **Reply format:** the first step of T4 is to check, against Overland’s API docs, what reply it expects before it clears its queue. A wrong reply means batches get re-sent or lost.
- **Reference:** [chronixd-location](https://github.com/azu/chronixd-location) is an MIT-licensed project that takes Overland data into Workers and D1 using TypeScript. Its payload parsing is worth borrowing.
- **Fallback:** OwnTracks in HTTP mode.
- **Not used:** the Garmin inReach (every ping costs money), iOS Shortcuts automations (they can’t run on a timer), and Home Assistant (too much setup, and it would mean exposing the homelab).

Fixes with poor accuracy, for example worse than 500 m, are dropped.

## Ingest and storage

One Cloudflare Worker, with static assets and a D1 database, does all the server work. Every fix is snapped to two grids the moment it arrives (see Privacy model), and the raw coordinates are thrown away. The 1 km points are kept as private history, so every number, the distance driven included, can be recomputed after the logic is tuned. Each stored point keeps its public cell, its timestamp and the distance driven so far. Everything that depends on the route (region, position along the route, left to go) is **derived** from the stored cells and the active route version. A `recompute` command reruns it after the route changes.

**API**

| Route | Auth | Does |
| --- | --- | --- |
| `POST /ping` | Access token | Takes an Overland batch. Validates each point, snaps it to both grids, stores it, updates the distance driven and the route position, and replies in the form Overland expects |
| `GET /state` | None | The latest point at least 1 hour old, the trail of cells up to it, the regions visited and the distances. Cached at the edge for 5 minutes |
| `GET /route` | None | The active route version’s legs and stops, read from D1. Cached until the route changes |
| `GET /` and assets | None | The static page and its scripts. No trip data is bundled in |

**Schema sketch (D1)**

```sql
-- Private history at the 1 km grid; never served, deleted at teardown
CREATE TABLE fine_points (
  id        INTEGER PRIMARY KEY,
  fix_ts    INTEGER NOT NULL,  -- epoch seconds, from the phone
  fine_lat  REAL    NOT NULL,  -- 1 km grid-cell centre
  fine_lon  REAL    NOT NULL,
  motion    TEXT               -- e.g. 'driving', 'stationary'
);

-- Public once older than the delay; all but the cell are derived
CREATE TABLE points (
  id            INTEGER PRIMARY KEY REFERENCES fine_points(id),
  fix_ts        INTEGER NOT NULL,
  cell_lat      REAL    NOT NULL,  -- 11 km public grid-cell centre
  cell_lon      REAL    NOT NULL,
  driven_m      REAL,              -- derived; rewritten by recompute
  route_version INTEGER,
  region        TEXT,
  route_m       REAL,              -- NULL when off-route
  remain_m      REAL
);
CREATE INDEX points_ts ON points(fix_ts);

-- Trip data, loaded from the private trip-data repo; versioned
CREATE TABLE route_versions (version INTEGER PRIMARY KEY, loaded_at INTEGER, active INTEGER);
CREATE TABLE route_legs (version INTEGER, seq INTEGER, leg_id TEXT, geojson TEXT, length_m REAL);
CREATE TABLE stops   (version INTEGER, seq INTEGER, region_id TEXT, route_m REAL);
CREATE TABLE regions (version INTEGER, id TEXT, name TEXT, kind TEXT,  -- 'stop' | 'place'
                      south REAL, west REAL, north REAL, east REAL);

-- Private running state, never served
CREATE TABLE state (
  key   TEXT PRIMARY KEY,  -- 'odometer_m', 'last_counted', 'route_cursor_m', 'visited'
  value TEXT NOT NULL      -- JSON
);
```

**Late and out-of-order points.** A point older than the latest stored one, for example from a delayed batch, is still stored. Its derived fields come from the next recompute, and the running totals are not replayed on every arrival.

**Free-plan budget.** The Workers free plan allows 100,000 requests a day, 10 ms of CPU per invocation, and 5 million D1 rows read and 100,000 rows written a day; requests for static assets are free and unlimited ([source](https://developers.cloudflare.com/workers/platform/pricing/)). We expect about 1,200 pings on a long driving day. Two things keep us well under the limits:

- **Rows read:** `/state` is cached at the edge, so the trail is read a few hundred times a day instead of once per visitor.
- **CPU time:** cumulative distances along the route are precomputed when a route is loaded, and the snap only searches a window ahead of the current position.

**Backups and tuning.** D1’s Time Travel is always on, and the free plan can restore to any minute in the last 7 days ([source](https://developers.cloudflare.com/d1/reference/time-travel/)). That covers mistakes. For tuning, a scheduled GitHub Action runs `wrangler d1 export` every night and commits the dump to the private `trip-data` repo. The real drive then becomes replay data for local testing, and recompute can be rerun against it whenever the logic changes.

## Privacy model

The privacy here is ordinary good practice, not a response to any specific threat. The rule: precise coordinates are never stored, and nothing real-time is ever public. Four controls do it:

1. **Two grids, applied on arrival.** Each fix is snapped to:
   - a **public grid** of 0.1° latitude by 0.13° longitude, about 11 km × 11 km at our latitudes. This is what’s stored in `points` and shown on the map.
   - a **private grid** of 0.01° × 0.013°, about 1 km. It’s used only for the distance driven and the route snap, and kept as private history so every number can be recomputed after tuning. It’s never served and is deleted at teardown.

   The raw fix exists only for the duration of the request. A fixed grid doesn’t average out the way random noise would, so many points in the same place never narrow it down. Starting from the apartment just shows the Akron cell.
2. **One-hour delay.** `GET /state` only returns points with `fix_ts <= now − 3600`. The distance numbers are read from those same points, so they’re delayed too.
3. **Region labels.** Region boxes are aligned to the public grid, so a cell always falls entirely inside or outside a region. Inside a planned stop’s region, the page shows the stop’s name (“In \[stop name\]”). That reads better, and the homes we stay at overnight never get pinned down more finely than their region.
4. **Trip data out of the public repo.** The route and regions are kept in a private repo and loaded into D1. The live page still sends the route to every visitor, so this only keeps it out of a searchable, permanent git history.

The keepsake export after the trip contains only public cells and distances.

## Route and progress

The page shows two separate lines. The **planned route** follows roads and comes from per-leg GeoJSON. The **actual trail** joins the stored 11 km cells with straight lines and doesn’t follow roads. Progress is measured along the planned route, and **planned stops** (regions) keep that measurement honest through side trips.

**Trip data.** It lives in a private `trip-data` repo, separate from the code:

- `legs/*.geojson`: one LineString per leg. Built from Google My Maps (exported as KML and converted) or from OSRM or GraphHopper.
- `stops.json`: planned stops in order. A stop may appear more than once.
- `regions.json`: a box per region, each sized by hand to fit its place and aligned to the public grid. There are two kinds:
  - **stop**: on the route. Entering one resets the route position to it (see Stop anchoring).
  - **place**: label only, such as a city we visit on a day trip. The page reads “In \<place>” instead of “Off the planned route”, and progress is unaffected.

  Pit stops and errands get no region at all.

A load script turns these files into a new route version in D1 and marks it active. Development starts with a short sample route of a few stops, and the full route is added as bugs are shaken out. Rough data is fine until the final system tests.

**Forward snap.** Snap the 1 km point to the route, searching only from `route_cursor_m` up to 150 km ahead:

- **On the route** (within 25 km): set `route_m` and move the cursor forward.
- **Off the route:** set `route_m = NULL` and leave the cursor where it is. The page says "Off the planned route". If the car stays off the route for more than 30 minutes, widen the search to the whole route ahead of the cursor, so a skipped leg gets picked up again.

**Stop anchoring.** Entering a planned stop’s region sets the cursor to that stop’s position on the route, backward or forward. Where a stop appears twice on the loop, it uses the occurrence nearest the current cursor.

Example: a day trip out and back from a base stop, to somewhere near the next leg out of that base. While we’re there, the forward snap may pull the cursor ahead. Driving back into the base stop’s region resets it. At worst, “left to go” reads low for that afternoon.

**The numbers**

- **Driven:** the running total of straight-line distances between consecutive 1 km points. A point only counts once it’s at least 2 km from the last counted one, which stops jitter from adding up while parked. It includes side trips and reads a few percent low.
- **Left to go:** route length − `route_cursor_m`.

**Changing the route** works the same way before or after driving: edit `trip-data`, load a new version, and run `recompute`. That rewrites the derived fields of every stored point against the new version. The distance driven never depends on the route, so it stays as recorded.

## Presentation

One static page: a Leaflet map on top and a short status panel underneath. It loads `/state` when it opens and again every 5 minutes, with no build step and no framework.

**Map layers, from the bottom up**

- OpenStreetMap tiles, with the attribution their tile policy requires. Fine for family-sized traffic.
- The planned route: solid behind the delayed position and dashed ahead of it. The page splits the line at `route_m`, or at the cursor when off-route.
- The trail: a thin line through the delayed fuzzed cells, deduplicated when consecutive points share a cell. It will look jagged, and that's part of the fun.
- Region boxes are not drawn. A pin marks each stop on the route; visited stops are filled, upcoming ones hollow.
- The current marker: a car icon at the latest delayed cell, or the region name when we're in one.

The opening view fits the whole route, which covers Ohio, southern Ontario and western Quebec.

**Status panel**

- "Last seen near \[stop\], about 1 h ago", or "Somewhere on the road between \[stop\] and \[stop\]", named from the nearest stop pins behind and ahead.
- Driven (example: "742 km"), in miles for en-US browsers and km for everyone else, with a toggle.
- Left to go (example: "about 2,410 km").
- A small stop list with visited ticks.

## Repositories, environments and operations

There are two repos and two Cloudflare environments. Every Cloudflare change is deliberately small, because zerpzorp.com is shared with the homelab setup.

| Repo | Visibility | Holds |
| --- | --- | --- |
| `trip-tracker` | Public, under timgladwell | Worker, page, migrations, scripts, synthetic test fixtures, GitHub Actions |
| `trip-data` | Private | Route legs, stops, regions, real captured payloads and GPX replays |

**Layout of `trip-tracker`**

```
worker/        index.ts (routes), ingest.ts, derive.ts, geo.ts (grids, snap, haversine)
public/        index.html, app.js (no trip data)
migrations/    0001_init.sql
scripts/       kml-to-geojson, load-route, recompute, replay (GPX -> Overland batches), screenshot
test/          unit tests + synthetic fixtures
wrangler.toml  env.dev (workers.dev) and env.prod (trip.zerpzorp.com), each with its own D1
```

| Environment | Address | D1 | Used for |
| --- | --- | --- | --- |
| local | `wrangler dev` on the build machine | Local SQLite | Unit tests, replays, screenshots; no Cloudflare access needed |
| dev | `*.workers.dev` | `trip-dev` | Real-phone tests and errand drives |
| prod | `trip.zerpzorp.com` | `trip-prod` | The trip |

**Limits on what touches Cloudflare**

- The GitHub Actions API token can only edit Workers scripts and D1 on the account. It has no zone or DNS permissions.
- The dev environment uses only a `workers.dev` address, so it never touches the zerpzorp.com zone.
- Attaching `trip.zerpzorp.com` to the prod Worker is the only step that changes the zone. It’s done once, at Gate 2 (see Development process), and only adds the one hostname. No existing DNS records are changed.
- Claude never creates Cloudflare tokens, never changes zone settings, and doesn’t run `wrangler` against Cloudflare outside the steps a gate approved.

**Secrets**

- `INGEST_SECRET` per environment, set with `wrangler secret put`.
- `CLOUDFLARE_API_TOKEN` (scoped as above) and a read-only deploy key for `trip-data`, both stored as GitHub Actions secrets.

**After the trip**

1. Export the keepsake with `wrangler d1 export` from `trip-prod`. It contains public cells and distances only.
2. Delete the prod and dev Workers and both D1 databases, and remove the custom domain.
3. Archive the repos.

A bootstrap workflow (create the D1 database if it’s missing, run the migrations, load the trip data, deploy) can rebuild either environment from GitHub.

## Development process

Claude builds this with minimal supervision, locally first. **Nothing touches Cloudflare until Tim approves it at a gate.** This is throwaway work, so the usual review steps are dropped inside each phase. Commits aren’t signed, and Claude doesn’t wait on reviews of individual changes. The two gates are the only stops.

**Roles**

- **Opus** (this session) writes the work plan and each task’s spec and acceptance test, reviews results, and checks screenshots.
- **Sonnet** does most of the implementation tasks.
- **Haiku** does mechanical tasks: scaffolding, fixture generation, KML-to-GeoJSON conversion.
- **Tim** provides the route data, checks screenshots at milestones, approves each gate, and drives.

The work runs in a Claude Code cloud session on the `trip-tracker` repo. That uses the plan’s normal usage limits, with no separate charge. To stay inside the hourly and weekly limits, each task gets a short spec: the files it touches and a test that must pass. Context stays small, and as much work as possible goes to Sonnet and Haiku.

**Phase 1: local (no Cloudflare)**

- `wrangler dev` runs the Worker, the static assets and a local SQLite D1. Unit tests use Vitest with Cloudflare’s Workers test pool.
- Synthetic GPX fixtures are replayed through `POST /ping`. They cover a short sample route, a stop visited twice on the loop, an out-and-back day trip from a base stop to somewhere near the next leg, a gap in coverage, and late batches from the phone’s queue.
- In local config the delay is 0, so results show up straight away.
- A headless browser takes screenshots of the page after each replay. Claude reviews them, and Tim sees them at milestones.
- Fixtures and trip data are kept separate from code so any run can be replayed: synthetic data in `test/`, real data in `trip-data`.

**Gate 1: approve the dev environment.** Claude stops and presents:

- the Cloudflare resources to be created (the dev Worker name, the `trip-dev` database),
- the exact permissions the API token needs, and the GitHub Actions workflow that will use it,
- confirmation that no zone or DNS change is involved.

Tim creates the token and approves, or changes the plan.

**Phase 2: the dev environment**

- Deploy to `*.workers.dev` with the `trip-dev` database.
- Point Overland at the dev Worker and do errand drives. On one drive, turn the phone’s data off for 10–15 minutes to test queuing.
- Captured payloads go into `trip-data` as replay fixtures. Fix bugs locally, then redeploy dev.

**Gate 2: approve prod and the custom domain.** Claude presents the prod resources, the one hostname to be added to the zone, and the results of a full-route replay on dev. Tim approves and does the custom-domain step himself.

**Phase 3: prod**

- Load the real route and do a final system test: a short drive, then check the page an hour later.
- Share the link.

## Work plan

Four milestones get us to Sunday: build the local core Thursday and Friday, pass Gate 1 and test dev on Saturday, then Gate 2 and prod on Saturday night or Sunday morning. These are the large pieces of work; each task gets broken into Sonnet- or Haiku-sized specs when it starts.

| ID | Task | Done when | Who | Needs |
| --- | --- | --- | --- | --- |
| **M1** | **Local core** (Thu–Fri) |  |  |  |
| T1 | Scaffold repo: TypeScript, `wrangler.toml` with dev and prod envs (not deployed), Vitest Workers pool, migration | `wrangler dev` serves a stub; tests run | Haiku | — |
| T2 | Geo library: both grids, haversine, route cumulative distances, forward-window snap, region lookup | Unit tests pass, including a stop visited twice | Sonnet | T1 |
| T3 | Route model: `trip-data` format, `load-route` script, route versions, `recompute` | A sample route loads; recompute is idempotent | Sonnet | T1, T2 |
| T4 | `POST /ping`: auth, accuracy filter, grid snapping, distance driven with 2 km threshold, late points | Replayed fixtures give the expected rows | Sonnet | T2, T3 |
| T5 | Derive: forward snap, stop anchoring, left to go | Side-trip and double-pass fixtures give the expected numbers | Sonnet | T4 |
| T6 | `GET /state` with delay and 5-minute cache; `GET /route` | Contract tests pass; delay of 0 in local config | Sonnet | T5 |
| **M2** | **Fixtures and page** (Fri) |  |  |  |
| T7 | Synthetic GPX fixtures and the `replay` script (GPX → Overland batches) | Each scenario in Phase 1 replays end to end | Haiku | T4 |
| T8 | Sample route: home to the first base stop, with 2–3 stops, in `trip-data` format | Loads and draws | Haiku, rough data | T3 |
| T9 | Leaflet page: planned route solid and dashed, trail, marker or region label, status panel, locale units | Screenshots after replay look right | Sonnet | T6, T8 |
| T10 | Screenshot script and review | Opus signs off, then Tim checks the milestone screenshots | Haiku, Opus, Tim | T9 |
| **M3** | **Gate 1 and dev** (Sat) |  |  |  |
| T11 | Gate 1 packet: resources, token permissions, Actions workflow | Tim approves and creates the token | Opus, Tim | M2 |
| T12 | Deploy dev; Overland to dev; errand drive with the data-off test | Real payloads captured into `trip-data`; bugs fixed | Tim, Sonnet | T11 |
| **M4** | **Gate 2 and prod** (Sat night–Sun) |  |  |  |
| T13 | Real route data for every planned stop, loaded and replayed on dev | Full-route replay looks right | Tim, Haiku | T12 |
| T14 | Gate 2 packet; prod deploy; Tim attaches `trip.zerpzorp.com` | Prod answers on the domain | Opus, Tim | T13 |
| T15 | Final system test and share the link | Page correct one hour after a test drive | Tim | T14 |
| **After** |  |  |  |  |
| T16 | Keepsake export, teardown, and a check that the bootstrap rebuild works | Keepsake saved; Cloudflare resources gone | Opus, Tim | Trip over |

**If time runs short:** M1, M2 and M3 are required. If M4 slips, share the dev `workers.dev` address for the first leg and move to prod when there’s time. The itinerary-editing enhancement waits until after the trip, or is skipped.

## Future enhancement: itinerary edits from the phone

Out of scope for the first version. The baseline is editing the files on github.com. This enhancement lets the plan change from the phone in under a minute, with no repo edit.

- **Interface:** a token-protected `/admin` page, or an iOS Shortcut that posts to `PUT /itinerary`, sending the stops in order as region ids.
- **Storage:** saved as a new route version in D1 that reuses the existing leg files and regions, followed by a `recompute`.
- **Route geometry:** a leg with a matching GeoJSON file uses that file. Any new pair of stops is drawn as a straight dashed segment, and its length is the straight-line distance × 1.25. Optional: call a free routing API when saving to fetch real road geometry for new legs.
- **Source of truth:** loading a version from `trip-data` replaces any phone edit, so the private repo stays the reference copy.
- **Gate:** none needed, since it only writes D1 data through the Worker and changes nothing on Cloudflare.

## Alternatives considered

| Option | Why not |
| --- | --- |
| OwnTracks as the phone app | Works, but Overland’s built-in offline queue, batching and motion state fit an iPhone-only setup better. Kept as the fallback |
| Cloudflare KV for storage | The design needs queries over time-ordered points; D1 does that and KV doesn’t |
| GitHub Pages + `repository_dispatch` writing `position.json` | Action logs and commit history in a public repo would expose whatever the phone sends, so fuzzing would have to happen on the phone. Deploys also take a minute or two |
| Cloudflare Tunnel to the Akron homelab | Puts a public service on the machine that holds a token for all of zerpzorp.com's DNS. Fixing that token's scope (CNAME `_acme-challenge` to a separate zone or acme-dns) is worth doing, but as its own project |
| Testing on an internal homelab deployment first | More setup than a dev Worker on `workers.dev`, which costs nothing and never touches the zone |
| Home Assistant companion app as the source | Needs HA installed plus a way out of the homelab, all for one data feed |
| Garmin inReach MapShare feed | Every ping costs money on the current plan |
| Storing raw coordinates privately | Not needed: a 1 km private grid is accurate enough for the distance driven and the route snap |
| Keeping only the latest 1 km point | The distance driven couldn’t be recomputed after the logic is tuned |
| Computing distances from the 11 km public cells | Sitting in one cell and then jumping 11 km at once makes the distance driven inaccurate, possibly by around 20% |
| A fixed planned route with no stop regions | An out-and-back side trip near a later leg pulls progress ahead, and it can never move back |
| Routing API for "left to go" on every ping | More moving parts and rate limits for a number that only needs to be approximate |

## Risks and open questions

**Risks**

| Risk | Mitigation |
| --- | --- |
| Not enough time before Sunday | Cut scope as described in the work plan; dev `workers.dev` address as the fallback |
| A Cloudflare change affects the homelab’s zerpzorp.com setup | Token has no zone permissions; dev uses `workers.dev`; the one zone step is done by Tim at Gate 2 |
| iOS cuts back Overland’s background updates | Errand drive on dev before leaving; OwnTracks as the fallback |
| Free-plan limits (rows read, CPU time) | Edge cache on `/state`; precomputed route distances; quotas reset at 00:00 UTC |
| Usage limits during the build | Small task specs; most work goes to Sonnet and Haiku |
| The shared secret leaks from the phone | Worst case is fake points. Change it with `wrangler secret put` and update the app |
| Route data out of date | Off-route state and stop anchoring keep the numbers sensible; load a new version and run `recompute` |

**Open questions**

- [ ] Off-route threshold (25 km) and look-ahead window (150 km): tune these with replays and the dev drive.
- [ ] Tim: create the private `trip-data` repo, with the itinerary and a hand-sized box for each region (rough is fine until T13).
