# CLAUDE.md

Guidance for Claude Code in this repository. It holds only what applies
repo-wide; anything tied to specific code is a comment on that code, so read
the file before changing it.

Where every kind of information lives, and how work moves through issues,
branches, PRs and commits:

@CONTRIBUTING.md

## Purpose

A throwaway public page showing friends and family
roughly where Tim is on the Christmas 2026 road trip, how far has been driven,
and about how far is left. Everything public is fuzzed to about 10 km and at
least an hour old. It is torn down after the trip. The design is
[ADR 0001](docs/adr/0001-trip-tracker.md); the plan is issue #1 and its
children.

## Boundaries

- **Nothing changes on Cloudflare without a gate.** Gate 1 (the dev
  environment) and Gate 2 (prod and the custom domain) are each approved by
  Tim, in their issues. Claude never runs `wrangler` against Cloudflare
  (`deploy`, `login`, `--remote`, `d1 create`, `secret put`, `--env dev|prod`)
  outside a step a gate approved, and never creates or changes API tokens.
- **Every zone on the Cloudflare account belongs to something else** (the
  homelab setup, personal sites). No zone or DNS change, ever, except the prod
  Worker's custom domains, which Tim attaches at Gate 2. Which hostnames those
  are is recorded only on Cloudflare and in the `prod` environment's
  `DEPLOYED_URL`, so docs and code never name them.
- **No precise location is stored or served.** Fixes are snapped to the 1 km
  private and 11 km public grids inside `POST /ping`; only the public cells,
  at least `DELAY_SECONDS` old, leave the Worker.
- **Trip data stays private.** Real itinerary, legs, regions and captured
  payloads live in `timgladwell/trip-data`. This repo holds only synthetic
  fixtures with invented coordinates and generic names.

## Principles

- Throwaway work on a deadline (Sunday, December 20, 2026): the simplest thing
  that meets the ADR, tested against replayed fixtures.
- Logic is pure and testable where it can be (`worker/geo.ts`); the Worker
  stays within the free plan's 10 ms CPU per request.
- Every derived number can be recomputed from stored points
  (`recompute`), so logic can be retuned after real driving.

## Working in this repo

- Claude works without supervision inside each phase: it opens a branch and
  PR per issue, and **merges its own PRs** (squash). Tim's stops are the gates
  and milestone screenshot reviews.
- **Commits are not signed** in this repo.
- The build runs in a cloud workspace, not on Tim's machine, so the
  `claude -w` instructions in CONTRIBUTING.md don't apply. Parallel work uses
  `git worktree` in the sibling `trip-tracker.worktrees/` directory instead.
- **Parallel local servers collide.** Each task that runs `wrangler dev`
  uses its own `--port` and `--persist-to` directory, and stops only the
  servers it started (by port), never `pkill -f "wrangler dev"`.
- Implementation tasks go to subagents (Sonnet for most, Haiku for mechanical
  work) with a short spec: the issue, the files, and a test that must pass.
  The orchestrating session reviews every result before pushing, and merges
  only after CI is green ([deliver an issue](docs/runbooks/deliver-an-issue.md)).
- When a request's feasibility is unclear, build a spike on an unpushed
  branch and show Tim the result (screenshots, numbers) before merging.
- Pair every issue or PR number with its title when writing to Tim.

## Commands

Use npm 11 (`npx -y npm@11 …`); the workspace's npm 10 fails to resolve this
project's dependencies.

| Command | Does |
| --- | --- |
| `npx -y npm@11 test` | Unit and integration tests (Vitest, Workers pool, local D1) |
| `npx tsc --noEmit` | Typecheck |
| `npx wrangler dev --local` | Run the Worker and page locally |
| `npx wrangler d1 migrations apply DB --local` | Apply migrations to the local D1 |

The `checks` subagent in `.claude/agents/` runs the checks and reports.

## Architecture

| Part | Where | Decision |
| --- | --- | --- |
| Overland on the iPhone posts batches | `POST /ping` | [ADR 0001](docs/adr/0001-trip-tracker.md#location-capture) |
| Worker + D1, two-grid snapping, private 1 km history | `worker/`, `migrations/` | [ADR 0001](docs/adr/0001-trip-tracker.md#ingest-and-storage) |
| Route versions, forward snap, stop anchoring | `worker/geo.ts`, `worker/route.ts` | [ADR 0001](docs/adr/0001-trip-tracker.md#route-and-progress) |
| Static Leaflet page | `public/` | [ADR 0001](docs/adr/0001-trip-tracker.md#presentation) |
| Environments: local, dev (`workers.dev`), prod | `wrangler.toml` | [ADR 0001](docs/adr/0001-trip-tracker.md#repositories-environments-and-operations) |

## When to read what

Open these only when the trigger applies. The fact each one is most often
needed for is inlined, so the common case needs no read.

| File | Open it when | Fact you usually want |
| --- | --- | --- |
| [`docs/adr/0001-trip-tracker.md`](docs/adr/0001-trip-tracker.md) | Changing ingest, storage, derivation or the page | Public cells are 0.1° × 0.13°, private 0.01° × 0.013°; delay 1 h |
| [`docs/adr/README.md`](docs/adr/README.md) | Writing or revising an ADR | The changelog goes directly after the header, newest row last |
| [`docs/runbooks.md`](docs/runbooks.md) | Before a change a runbook covers | Runbooks are listed by kind: operational, maintenance, provisioning |
| [`docs/runbooks/change-a-template-derived-file.md`](docs/runbooks/change-a-template-derived-file.md) | Changing a file this repo copied from the template | The PR body gets a `## Template change` section: the gap, the change, and whether it might suit every repo |
| [`docs/runbooks/deliver-an-issue.md`](docs/runbooks/deliver-an-issue.md) | Starting, delegating, reviewing or merging any issue; or unsure what this cloud workspace can reach | Subagents never read trip-data; scan public text for place names; merge only on green CI |
| [`docs/runbooks/rehearse-a-route-change-on-dev.md`](docs/runbooks/rehearse-a-route-change-on-dev.md) | Changing the route once driving has started, or copying prod's drive to dev | The copy replaces dev's drive data; D1's daily write limit is assumed shared with prod |
| [`docs/runbooks/run-a-simulated-drive.md`](docs/runbooks/run-a-simulated-drive.md) | Proving dev with a simulated drive (`scripts/sim-drive.mjs`, `POST /admin/test-run`) | `--reset` wipes all drive data; dev only, at a gate; run under `caffeinate` |
| [`docs/runbooks/load-trip-data.md`](docs/runbooks/load-trip-data.md) | Converting, validating or loading the trip-data repo's route | Stages: convert, validate, build SQL, apply; only a gate approves applying to dev or prod |
