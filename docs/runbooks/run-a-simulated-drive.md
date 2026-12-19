# Run a simulated drive

Operational. For proving an environment end to end without a car: a simulated
phone drives along one route leg in real time and posts Overland batches to
`/ping`. Each run is a clearly separate **test run** on the dev Worker, which
wipes the drive data first and stamps the app version.

Code: `scripts/sim-drive.mjs` and `scripts/sim-drive-lib.mjs` (plan and pacing),
`scripts/sim-viewers.mjs` and `scripts/sim-viewers-lib.mjs` (people watching the
page), `worker/testrun.ts` (`POST /admin/test-run`), `scripts/usage.mjs` (cost,
after the run).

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
   no batch limit (`--max-batch N` to split big sends), offline from minute 15
   for 12 minutes, 45 minutes in all or the leg's end.
   Run `node scripts/sim-drive.mjs` with no arguments for every option.
2. Watch the log. A batch that does not come back `{"result":"ok"}` is logged
   and goes out again with the next send. The run exits 1 if any fix is never
   accepted.
3. The script writes `<out>/<run id>/run.json` (arguments, the run record,
   totals) and `batches.jsonl` (each batch sent, with its reply). Commit them
   to trip-data, not to this repo.

## Drive plus viewers (second run)

Same pre-checks. The drive uses Overland's batching (`--max-batch 50`: a send of
more than 50 fixes goes out as back-to-back requests of at most 50, each
accepted before the next) and viewers watch the page for the same duration.
Viewers need no token and only GET public paths. Use two terminals, or `&`, both
under `caffeinate`, and start the viewers right after the drive's `--reset`
prints its run line (the drive creates `<out>/<run id>/`; the viewers write into
it). The drive's `--minutes` and the viewers' `--minutes` must match.

```sh
# terminal 1
caffeinate -i node scripts/sim-drive.mjs <trip-data-dir> \
  --url https://<dev-host>.workers.dev/ping --allow-remote \
  --reset --label "second run: batch 50 + viewers" \
  --fix-every 6 --send-every 300 --max-batch 50 --minutes 45 --out <trip-data>/test-runs

# terminal 2, once terminal 1 prints "run dir: <path>"
caffeinate -i node scripts/sim-viewers.mjs \
  --url https://<dev-host>.workers.dev --allow-remote --minutes 45 \
  --out <path printed as run dir>
```

Each regular send holds 50 fixes (300 s / 6 s); the 12-minute offline window
queues 120, which drains as 50 + 50 + 20. Default viewers: 6 open tabs on the
5-minute timer, 4 manual reloaders (full page load every 2 to 10 minutes),
newcomers arriving about every 3 minutes, no stress profile. `--stress N` adds N
tabs polling `/state` every 60 s; `--tabs`, `--reloaders`, `--newcomer-every`,
`--seed` and the rest are in the script header. `--dry-run` prints the request
count without sending.

It writes `viewers.jsonl` (per request: t, viewer, profile, path, status, ms,
`cfCacheStatus`, `age`) and `viewers-summary.json` beside `run.json`, and prints
requests per viewer-hour by profile, the `/state` cache hit rate, latency
p50/p95/p99 and errors. A hit rate of `n/a` means no response carried
`cf-cache-status`: look at `age` in `viewers.jsonl` instead. When both finish,
run `scripts/usage.mjs` on the run directory as in the post-checks below, and
set the summary's worker requests per viewer-hour against the usage totals to
project a day of viewers against the free plan.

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
  a field, rerun with `--raw` to see the replies. `--raw` prints IPs and
  headers from Workers Logs: read it on screen, never paste or commit it.

  The same run also reads Workers Logs (token needs Workers Observability:
  Read) and prints, and stores under `usage.logs`, CPU and wall time per route
  (`/ping`, `/state`, `/route`, `other`) as n, p50, p95 and max; `/ping` CPU by
  `fixes` in the batch; `/state` cache hit and miss counts; and the five slowest
  requests by wall time. Only route, status, times, `fixes` and `cache` are kept.
  If that query fails the rest is still reported and the exit code is 1.

## Appendix: reading dev's logs

Dev has Workers Logs on (#53). `scripts/usage.mjs` summarises them; to read
individual requests, in the dashboard open Workers & Pages →
`trip-tracker-dev` → **Observability**, choose the run's window, and:

- **CPU per request:** each invocation log has `$workers.cpuTimeMs` (whole ms)
  and the request URL; filter by URL path (`/ping`, `/state`, `/route`).
- **Batch size:** each `POST /ping` writes `{"event":"ping","fixes":N}`, in the
  same invocation as its `cpuTimeMs`, so CPU can be read against batch size
  (#97).
- **Cache:** each `GET /state` writes `{"event":"state","cache":"hit|miss"}`.
