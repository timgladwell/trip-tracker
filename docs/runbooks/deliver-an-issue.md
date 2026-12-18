# Deliver an issue

How Claude takes one issue from spec to merged PR in this repo, delegating the
implementation to a subagent. The aim is that Tim's only stops are the gates
and milestone screenshot reviews.

## Pre-checks

- The issue is a child of #1 (or of another project), has a **Done when**,
  and names its dependencies. If not, fix the issue first. It's the spec the
  subagent will read, and it must stand on its own: the subagent starts with
  no context.
- Its dependencies are merged.
- It doesn't involve real trip data. Anything that reads `trip-data` is done
  by the orchestrating session itself, never a subagent (see Privacy below).
- It doesn't touch Cloudflare, or the gate that covers it is approved on its
  issue.

## Steps

1. **Worktree.** `git fetch origin main`, then
   `git worktree add -b <branch> ../trip-tracker.worktrees/<branch> origin/main`,
   and copy `node_modules` in from the main checkout.
2. **Brief the subagent** (Sonnet for most work, Haiku for mechanical work):
   - Read the issue with `gh api repos/timgladwell/trip-tracker/issues/<n>`.
     The brief adds only what the issue can't hold: the worktree path, the
     files not to touch (another task's), a `wrangler dev` port range of its
     own, and where to put screenshots.
   - Never contact Cloudflare; synthetic data only; never read `trip-data`.
   - Commit locally (unsigned) and don't push.
   - Report in under 150 words: what changed, measurements, deviations with
     reasons.

   Run independent issues in parallel, each in its own worktree and port
   range.
3. **Review before anything is pushed.**
   - Rebase on `origin/main`; rerun `npm test` and the typecheck yourself.
   - Read the core of the change, not just the report. Reviews here have
     caught a JavaScript full-table scan that belonged in SQL, a stop ticked
     twice, and a fixed distance that should have been derived from the
     route.
   - For anything visible, load it locally and look at a screenshot.
   - For progress logic, also replay against the real route privately (see
     Privacy).
   - Fix small things yourself in a separate commit, or send the subagent back
     with a precise change.
4. **Push and open the PR.** The body says why it's built this way, the
   alternatives rejected, and what was measured. Run the privacy check below
   on the body first.
5. **Merge only after CI is green**, squash. Poll the check run; never merge
   on a pending or failed run.
6. **Record findings on the issue** when the work measured something
   (*measured* / *hypothesis* labels), and add a dated line to #1's body when
   scope changed.
7. **Clean up**: remove the worktree, and stop only the servers you started,
   by port.

## Privacy

trip-tracker is public; trip-data is private.

- Real place names, the itinerary, real distances and real screenshots never
  go into this repo's code, docs, issues, PR bodies or commit messages. Use
  generic names ("a base visited twice", "Home → Base A").
- Before posting any public text, scan it for the itinerary's place names. If
  unsure, scan everything:
  `gh api 'repos/timgladwell/trip-tracker/issues?state=all&per_page=100'`
  (and the `issues/comments` and `pulls` endpoints) piped through `grep -i`
  for those names, plus `git grep -i` on `origin/main`.
- Real data checks (replaying along the real route, screenshots of it) happen
  only in the orchestrating session, in a `--persist-to` temp dir. Results go
  to Tim in chat, not into public text.

## Post-checks

- The issue closed through the PR (or by hand, with a comment linking the PR).
- `main` is green in Actions.
- No leftover worktree or `wrangler dev` process.

## Appendix: what this cloud workspace can and can't do

Measured 2026-12-17/18.

- **SHA-256 repos.** trip-tracker and trip-data are SHA-256 repositories.
  Clone them fresh; a SHA-1 local repo can't push. In Actions, use
  `actions/checkout` (v6 and later) with no options over HTTPS; v4 fails, there is no `object-format` input, and v6 failed over SSH (the trip-data deploy key), so that checkout is done by hand.
- **GitHub:** `gh api` works for issues, PRs, sub-issues and Actions logs. The
  `gh` CLI's own auth status reports invalid, but API calls succeed.
- **Cloudflare's API is unreachable** from the workspace, so every Cloudflare
  action runs in GitHub Actions, where it's logged.
- **Map tiles are blocked**, so local screenshots show overlays on a grey
  background. Screenshot command:
  `google-chrome --headless=new --no-sandbox --disable-gpu --hide-scrollbars --window-size=420,1000 --virtual-time-budget=5000 --screenshot=<file> http://localhost:<port>/`.
  `/state` is cached for 5 minutes per server, so use a fresh `--persist-to`
  directory (or a new server) per screenshot case.
- **npm:** use `npx -y npm@11`; the workspace's npm 10 fails on this project.
  Set `WRANGLER_SEND_METRICS=false` to avoid blocked telemetry calls.
- **Tim's local files** (e.g. a new KML or image dropped in his local clone)
  are reachable read-only through the desktop bridge, once he approves folder
  access. Copy them into a branch here; never write to his clone.
