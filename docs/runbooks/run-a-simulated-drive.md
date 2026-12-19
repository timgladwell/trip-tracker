# Run a simulated drive

Operational. For proving an environment end to end without a car: a simulated
phone drives along one route leg in real time and posts Overland batches to
`/ping`. Each run is a clearly separate **test run** on the dev Worker, which
wipes the drive data first and stamps the app version.

Code: `scripts/sim-drive.mjs` and `scripts/sim-drive-lib.mjs` (plan and pacing),
`worker/testrun.ts` (`POST /admin/test-run`), `scripts/usage.mjs` (cost, after the run).

## Pre-checks

- **The target is dev, and a gate approved the run.** `/admin/test-run` exists
  only where the var `TEST_RUNS` is `on` (dev), and it deletes every point.
  Never run `--reset` against prod; the route is a 404 there.
- **The route is loaded** on that environment (`/route` returns the version
  you expect; see [Load trip data](load-trip-data.md)). The simulator reads the
  same data from a trip-data-format directory (`processed/route.json` and
  `processed/legs/*.geojson`), so point it at the checkout that was loaded.
- **The deploy is the one you mean to test.** `GET /admin/test-run` (bearer
  token) shows the previous run's `git_sha`; the new run records the current
  one.
- `INGEST_TOKEN` is in the environment, never an argument. Read it with
  `read -s INGEST_TOKEN; export INGEST_TOKEN`.
- Dry-run first: `node scripts/sim-drive.mjs <trip-data-dir> --dry-run` prints
  fix and batch counts and the offline window, and sends nothing.

## Steps

1. Keep the Mac awake for the length of the run (45 minutes by default), and
   start the script under it:

   ```sh
   caffeinate -i node scripts/sim-drive.mjs <trip-data-dir> \
     --url https://<dev-host>.workers.dev/ping --allow-remote \
     --reset --label "first errand sim" --out <trip-data>/test-runs
   ```

   Defaults: leg 1 from km 0 at 90 km/h, a fix every 30 s, a send every 60 s,
   offline from minute 15 for 12 minutes, 45 minutes in all or the leg's end.
   Run `node scripts/sim-drive.mjs` with no arguments for every option.
2. Watch the log. A batch that does not come back `{"result":"ok"}` is logged
   and goes out again with the next send. The run exits 1 if any fix is never
   accepted.
3. The script writes `<out>/<run id>/run.json` (arguments, the run record,
   totals) and `batches.jsonl` (each batch sent, with its reply). Commit them
   to trip-data, not to this repo.

## Post-checks

An hour or more later, since public data trails by `DELAY_SECONDS`:

- `/state` shows the drive's cells and distance, and nothing older than the
  run: the earlier run's data is gone.
- `GET /admin/test-run` returns the run the script printed.
- The stored points match the batches sent: the count in `points` matches
  `totals.sentFixes` in `run.json` (explain any difference from the ingest
  rules in `worker/ingest.ts`), and the
  fixes in the offline window arrived in one batch (the `batches.jsonl` entry
  with the most fixes).
- Distance on `/state` is close to `distanceKm` in `run.json`.
- **Cost against the free plan.** On the Mac, with a read-only token
  (Account Analytics: Read) and the account id:

  ```sh
  read -s CLOUDFLARE_ANALYTICS_TOKEN; export CLOUDFLARE_ANALYTICS_TOKEN
  export CLOUDFLARE_ACCOUNT_ID=<account id>
  node scripts/usage.mjs <trip-data>/test-runs/<run id>
  ```

  It prints the Worker's requests, errors and CPU p50/p99 for the run window,
  the D1 rows read and written, and the account's day so far as a percentage of
  the free plan, and stores it as `usage` in that run's `run.json`. D1 numbers
  are whole UTC days, not the run alone. Compare requests with the dashboard
  (Workers & Pages, `trip-tracker-dev`, Metrics) over the same window; they
  should be close to `totals.attempts`. Compare D1 rows with the `trip-dev`
  Metrics tab for that day. CPU p99 must stay under 10 ms. If Cloudflare rejects
  a field, rerun with `--raw` to see the replies.
