# Reset or restore drive data

Operational. For clearing an environment's recorded drive (fixes and
everything derived from them) while keeping the loaded route, and for rolling
a D1 database back after any change that went wrong. On dev, a reset is
`POST /admin/test-run` ([run a simulated drive](run-a-simulated-drive.md));
prod has no such endpoint on purpose, so there it is done by hand.

## Pre-checks

- **Tim runs these steps.** They write to a deployed database, and Claude
  never runs `wrangler` against Cloudflare outside a step a gate approved.
- **Note the restore point first.** D1 Time Travel is always on: any moment in
  the last 7 days (Workers Free) can be restored, so writing down the UTC time
  is enough. For an exact point, take a bookmark:
  `npx wrangler d1 time-travel info trip-<env> --env <env>`.
- **Stop the phone sending** (Overland: Tracking off) before a reset, or new
  fixes land in the middle of it.

## Steps

### Reset (keep the route)

Dashboard → D1 → `trip-<env>` → Console. Check the database name, then run
the same tables `worker/testrun.ts` wipes, `points` first because each row
refers to a `fine_points` row:

```sql
DELETE FROM points;
DELETE FROM fine_points;
DELETE FROM trail_cells;
DELETE FROM region_visits;
DELETE FROM state;
```

Run the count as its own query: with the DELETEs in the same run, the console
showed "no data" instead of the counts (2026-12-20).

```sql
SELECT (SELECT COUNT(*) FROM fine_points) AS fixes,
       (SELECT COUNT(*) FROM route_legs)  AS legs;
```

### Restore

```sh
npx wrangler d1 time-travel restore trip-<env> --env <env> --timestamp=<unix or RFC3339>
# or --bookmark=<bookmark>
```

A restore overwrites the database in place and cancels in-flight queries. Its
output includes the bookmark from just before it, so restoring to that undoes
the restore. Afterwards, run `Load route` (environment `<env>`) only if the
restored point predates the route version you want.

## Post-checks

- After a reset: `fixes` is 0 and `legs` is the loaded route's leg count;
  `<url>/state` shows `latest` null and `drivenM` 0 within a minute (the
  `/state` cache).
- After a restore: `<url>/state` and `<url>/route` match what the database
  held at the restore point.

## Appendix: examples

- 2026-12-20, prod, before departure: reset after Overland's at-home fixes;
  `/state` then showed `latest` null, `drivenM` 0, no trail.
