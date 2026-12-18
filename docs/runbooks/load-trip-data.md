# Load trip data

Maintenance. For turning the private trip-data repo's authored route (a Google
My Maps export plus two small JSON files) into a route version in D1. The
format and the tooling belong to this repo; trip-data holds only data, and one
actor (Claude, from this repo) runs the stages. Each stage writes files, so a
stage can be rerun or resumed without redoing the earlier ones, and the exact
SQL that reached D1 stays under source control in trip-data.

Code: `scripts/convert-trip-data.mjs` (stage 2), `scripts/validate-trip-data.mjs`
(stage 3), `scripts/load-route.mjs` (stage 4). The format they share is the
header comment of `worker/route.ts`; a worked example is
`test/fixtures/trip-data-sample/`.

## Pre-checks

- **trip-data is checked out** and its state is clean (`git status`), so a
  diff after a rerun is the change and nothing else. Never copy anything from
  it into this repo, its issues or its PRs: they are public.
- **Exactly one `kml/*.kml`.** The converter refuses zero or several.
- **Which environment this is for.** Stages 1 to 4 and a `--local` stage 5 are
  safe any time. Stage 5 against dev or prod happens only at an approved gate
  (Gate 1 for dev, Gate 2 for prod); without one, stop after the local apply.

## Steps

1. **Author** (Tim, in Google My Maps). Export the entire map as KML into
   `kml/`, and edit `route.json` and `regions.json` by hand.
   - A `Regions` folder holds one point per region, named exactly as its
     `name` in `regions.json`. Each leg is a directions folder named
     `Directions from <A> to <B>`.
   - `route.json`: `[{ "seq": 1, "region": "akron" }, { "seq": 2, "region": "pickering", "leg": "Directions from Akron to Pickering" }, ...]`.
     `seq` is explicit, 1..n with no gaps or repeats, so order never depends on
     array position. Every entry after the first names the folder that leads
     to it. A region id may repeat (a base visited twice).
   - `regions.json`: `[{ "id": "pickering", "name": "Pickering", "kind": "stop" | "place", "sizeKm"?: 20 }]`.
     No coordinates. Ids are lowercase town names joined with hyphens; names
     are what the public page shows: a town or city, never an address.
2. **Convert.** `node scripts/convert-trip-data.mjs <trip-data-dir>`. Writes
   `processed/route.json`, `processed/regions.json` and
   `processed/legs/NN-<from>-<to>.geojson`. Legs are simplified with
   Douglas-Peucker (`--tolerance-m`, default 100 m; the default turns a
   12,000-point, 550 km leg into a few hundred points). Region boxes are
   centred on the KML point, `sizeKm` across (default 20 km for a stop, 30 km
   for a place) and expanded outward to the public grid. Output is
   deterministic, so a rerun with no input change produces no diff.
3. **Validate.** `node scripts/validate-trip-data.mjs <trip-data-dir>`. Runs
   the Worker's own validation on `processed/` and checks every generated SQL
   statement is under D1's 100,000-byte limit, printing each leg's point count
   and statement size. If a leg is too large, rerun stage 2 with a larger
   `--tolerance-m`.
4. **Build SQL.** `node scripts/load-route.mjs <trip-data-dir> [--version N]`.
   Writes `processed/route-v<version>.sql`. Commit `processed/` to trip-data
   (it is the record of what D1 holds).
5. **Apply.**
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
