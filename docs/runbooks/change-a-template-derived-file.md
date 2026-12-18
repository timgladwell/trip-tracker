# Change a template-derived file

Maintenance. For a change to a file this repo copied from
[timgladwell/template](https://github.com/timgladwell/template): to fit this
repo better, or to try something every repo might later take up. The file is
this repo's own, and changes like any other; what this adds is the record of
why it departs from the template.

## Pre-checks

- **The file came from the template:** the same path exists in the template's
  `skeleton/`.
  <!-- TEMPORARY(until: 2027-02-28, issue: timgladwell/template#9): until a
  repo records which template version it last synced, the template's
  skeleton/ is the only list of which files came from it. -->
- **This changes the template's own text.** Filling in a starter, such as
  replacing `CLAUDE.md`'s placeholder comments with this repo's content, is
  using it as intended, and needs none of this.
- **This is not a sync.** Taking in a template update is a separate procedure
  (timgladwell/template#9), and doesn't change this repo's own departures.

## Steps

1. Make the change on a branch, like any other.
2. Add a `## Template change` section to the PR body, with a line or two for
   each:
   - **Gap:** what didn't work, and how it showed up.
   - **Change:** how this closes it, and why this way.
   - **Scope:** specific to this repo, or a possible improvement for every
     repo.

## Post-checks

- **The PR body has the section** before it merges. Once squash-merged, the
  commit's title carries the PR number, so `git blame` on the changed lines
  leads back to it.
