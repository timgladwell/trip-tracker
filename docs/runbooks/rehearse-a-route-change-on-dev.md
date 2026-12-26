# Rehearse a route change on dev

Operational. For trying a new route version against prod's recorded drive on
dev before loading it into prod. The workflows are `Copy prod drive to dev`
(`.github/workflows/copy-prod-drive.yml`) and `Load route`
(`.github/workflows/load-route.yml`).

The copy **replaces dev's drive data**, and dev's public page then shows prod's
trail: only fixes at least an hour old, at the public grid.

## Pre-checks

- **Tim has asked for it**, or a gate lists it.
- **The new route is committed** in trip-data under `processed/`
  ([load trip data](load-trip-data.md), stages 1 to 4).
- **Nothing is sending to dev**: no simulated drive, no phone.
- **There is write budget to spare.** Assume D1 Free's 100,000 rows written a
  day is shared by dev and prod; going over fails prod's ingest until 00:00
  UTC. Run this on a UTC day with little driving recorded. The copy stops
  itself if its estimate is over the cap, which covers only its own writes and
  the recomputes, not what the day has already used.

## Steps

1. Run `Copy prod drive to dev`.
2. Run `Load route` with environment `dev`.
3. Check the dev run (post-checks) and dev's page.
4. With Tim's approval, note a restore point for prod
   ([reset or restore drive data](reset-or-restore-drive-data.md)), then run
   `Load route` with environment `prod`.

## Post-checks

- The copy's summary shows the same row counts copied and in dev.
- Each `Load route` run succeeds, which means recompute reported `done`, and
  its summary shows the recorded fixes count with `fine_points` and `points`
  unchanged. Read any warning about `trail_cells` or `region_visits`.
- The environment's `/route` returns the new version.
