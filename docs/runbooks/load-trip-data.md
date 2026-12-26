# Load trip data

Maintenance. For turning the private trip-data repo's authored route (a Google
My Maps KML export, nothing else) into a route version in D1. The
format and the tooling belong to this repo; trip-data holds only data, and one
actor (Claude, from this repo) runs the stages. Each stage writes files, so a
stage can be rerun or resumed without redoing the earlier ones, and the exact
SQL that reached D1 stays under source control in trip-data.

Code: `scripts/convert-trip-data.mjs` (stage 2), `scripts/validate-trip-data.mjs`
(stage 3), `scripts/load-route.mjs` (stage 4). The format they share is the
header comment of `worker/route.ts`; a worked example is
`test/fixtures/trip-data-sample/`.

## Pre-checks

- **Note a restore point** before a dev or prod apply: the UTC time, or a
  Time Travel bookmark ([reset or restore drive data](reset-or-restore-drive-data.md)).
- **trip-data is checked out** and its state is clean (`git status`), so a
  diff after a rerun is the change and nothing else. Never copy anything from
  it into this repo, its issues or its PRs: they are public.
- **Exactly one `kml/*.kml`.** The converter refuses zero or several.
- **Which environment this is for.** Stages 1 to 4 and a `--local` stage 5 are
  safe any time. Stage 5 against dev or prod happens only at an approved gate
  (Gate 1 for dev, Gate 2 for prod); without one, stop after the local apply.

## Steps

1. **Author** (Tim, in Google My Maps). Export the entire map as KML into
   `kml/`. No JSON is written by hand. Layers:
   - `Stops`: one point per stop, named as the public page shows it (a town or
     city, never an address). Region id = lowercase name with hyphens; kind
     `stop`.
   - `Places`: day-trip destinations, places we go to and come back from without staying (e.g. a city visited from a base); kind `place`. A Places destination in a directions layer does not split a leg and is not a stop: it is recorded as the `via` of the leg it falls in, so Base -> Town -> Base is one leg from Base to Base going via Town, not two legs. Layer it in the directions as Stop, Place, same Stop.
   - One or more **directions layers** (any folder holding a LineString), the
     trip in travel order, as destinations. A layer may hold several
     destinations, as one LineString for the layer or one per segment; both
     are handled (a single line is split near each destination,
     all placed together in travel order, so a route passing a point twice
     splits correctly). List destinations in travel order: the converter stops
     if the line doesn't pass within 5 km of one, in that order. Layers are read in the KML's document order and must join: the
     last destination of one is the first of the next, or the converter stops.
   - Stop order (`seq`) and one leg per segment between consecutive Stops
     destinations come from the directions layers; a stop visited twice just
     appears twice. A destination's name matches a Stops/Places point exactly
     (trimmed), or as the point's name followed by `,` (My Maps names
     endpoints like "Base A, ON").
   - A destination in neither `Stops` nor `Places` is a **waypoint**: it
     splits nothing and gets no region. Stage 2 and 3 list them, so a typo in a
     stop name shows up there. Stage 2 also prints each leg's `via`, so a Places name
     that does not match (and so became a waypoint) is visible.
   - Box size: every region is `--box-km` across (default 20); a point whose
     description contains `box: <km>` overrides it.
   - Legs don't record which day they are driven, so an overnight stop can't be
     told from a midday one. Accepted.
2. **Convert.** `node scripts/convert-trip-data.mjs <trip-data-dir>`. Reads only `kml/*.kml`. Writes
   `processed/route.json` (each leg entry is `{file, via}`, `via` the ordered Places region ids the leg passes through), `processed/regions.json` and
   `processed/legs/NN-<from>-<to>.geojson` (its `via` is also in the Feature properties). Legs are simplified with
   Douglas-Peucker (`--tolerance-m`, default 100 m; the default turns a
   12,000-point, 550 km leg into a few hundred points). Region boxes are
   centred on the KML point, `--box-km` across (default 20, or the point's
   `box:` override) and expanded outward to the public grid. Output is
   deterministic, so a rerun with no input change produces no diff.
3. **Validate.** `node scripts/validate-trip-data.mjs <trip-data-dir>`. Lists
   the KML's waypoints. Runs the Worker's own validation on `processed/` and checks every generated SQL
   statement is under D1's 100,000-byte limit, printing each leg's point count
   and statement size. If a leg is too large, rerun stage 2 with a larger
   `--tolerance-m`.
4. **Build SQL.** `node scripts/load-route.mjs <trip-data-dir> [--version N]`.
   Writes `processed/route-v<version>.sql`. Commit `processed/` to trip-data
   (it is the record of what D1 holds).
5. **Apply.** The target database needs migration `0004_leg_via.sql` (the route SQL writes
   `route_legs.via`); `migrations apply` does it, and at a gate it is part of the same step.
   - Local, any time: `npx wrangler d1 migrations apply DB --local`, then
     `npx wrangler d1 execute DB --local --file <trip-data-dir>/processed/route-v<version>.sql`.
   - Dev or prod: the same `execute` with `--env dev` or `--env prod` and
     `--remote`, **only as a step an approved gate lists**. Claude never runs it
     otherwise.

## Post-checks

- Stage 3 prints `OK`, and rerunning stage 2 leaves `git status` in trip-data
  unchanged.
- After a local apply, `npx wrangler dev --local` draws the planned route on the
  page, with the stops where expected and the repeated base showing twice.
- After a gated apply, the environment's `/route` returns the new version and
  the PR or gate issue records the version number and what was checked.
- The `Load route` run compares the recorded drive before and after, and fails
  if `fine_points` or `points` changed.
