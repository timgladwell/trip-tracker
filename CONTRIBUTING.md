# Contributing

Where each kind of information lives, and how work moves through issues,
branches, pull requests and commits. This applies to people and to Claude Code
alike.

<!-- TEMPORARY(until: 2027-02-28, issue: timgladwell/template#1): a first
draft, written from the survey of Tim's repos (the rule catalogue on
timgladwell/template#1). Expect the per-repo reviews (timgladwell/template#2
to #7) to rewrite parts of it. Retire this tag when the first repo other than
timgladwell/template adopts the template. -->

## The rule

**Everything in source control describes current state.** History, plans,
findings and anything that *should* change live in issues. A file may point at
an issue; it never holds the work itself.

Three exceptions:

- An [ADR](#adrs) specifies the **target** design. The gap between it and the
  current state is work, and lives in issues.
- Something known to be temporary stays, but carries a
  [`TEMPORARY` tag](#tags) saying why and until when.
- [Legacy documents](#legacy-documents), written before a repo adopted this
  process, are frozen and kept for reference.

## Where things live

| Kind | Holds | Never holds |
| --- | --- | --- |
| [Code comment](#code-comments) | Why this code is the way it is, and how to change it without breaking something | History, plans |
| [`CLAUDE.md`](#claudemd) | Repo-wide boundaries and invariants, the architecture in outline, and when to read which doc | Anything a lower-level home can carry |
| [`docs/current-state/`](#current-state-docs) | State the repo depends on but code does not define | Procedures, plans, history |
| [`docs/adr/`](#adrs) | The target design that solves one product problem, and why it was chosen | How to implement it, progress toward it |
| [`docs/runbooks/`](#runbooks) | A procedure for a specific outcome | One investigation's history |
| [Issues](#issues) | Plans and their structure, tasks, findings, decisions, history | — |
| [Pull requests](#pull-requests) | Why this change is built this way, and the alternatives rejected | Analysis results, discovered work |
| [`README.md`](#readme) | Purpose, scope, getting started, licence | Everything else |
| [Claude's memory](#claudes-memory) | How Tim prefers to work with Claude | Any decision, convention or technical fact |

Across all of them: describe what is true now, do not restate what `git log`
and `git blame` already answer, and never add a "TODO", "Next steps" or
"Action items" section. Those are issues.

### Where a warning goes

A "don't change this without…" warning goes on the **narrowest thing that
exists**, because that is where it is read at the moment it matters:

1. **The line or block** it protects: a code comment.
2. **The file or module**: a header comment.
3. **A runbook's pre-checks**, when the warning is about a *kind of change*
   rather than any existing line. `CLAUDE.md` indexes the runbook in one line.
4. **A current-state doc**, for state that lives outside the code.

`CLAUDE.md` holds the warning itself only when it is genuinely repo-wide.

## Code comments

A comment says why the code is the way it is and what else has to change with
it: "keep in sync with the limit in `quota.yaml`; see #123 for how it was
sized". The reasoning and history live in the linked issue; the comment carries
only what the next editor needs.

Comment length scales with the level of the code. A line gets one to a few
lines; a module header may carry dozens. A long comment on a single line
usually belongs higher up.

## `CLAUDE.md`

Loaded into every session and every subagent that reads it, so every line
costs tokens on every task. It holds only what applies repo-wide:

- boundaries (what Claude must not touch) and repo-wide invariants;
- the principles every change is held to, for this repo's kind of work;
- the commands for building, testing and checking;
- the architecture in outline, linking to ADRs and current-state docs;
- a **"When to read what"** table: each doc, the change that calls for it, and
  the fact most often needed from it, so the common case needs no read.

**Load on demand.** `CLAUDE.md` links to other docs rather than `@`-importing
them, because an import loads the whole file into every session. A link is
followed when its trigger applies. The same goes for any doc: say when to read
what it links.

<!-- TEMPORARY(until: 2027-02-28, issue: timgladwell/template#10): whether
CLAUDE.md imports this file whole, or links its sections on demand, is decided
in timgladwell/template#10. -->

Anything tied to specific code is a comment on that code instead. Incident
stories are issues.

## Claude's memory

Claude Code keeps a per-project memory outside the repo. It is not
version-controlled and nobody reading the repo can see it, so **a decision has
to be visible**: memory holds only how Tim prefers to work with Claude. A
convention people would also follow, a design rule or a technical fact goes to
its home in the table above, even when it was learned in a Claude session. A
memory that would record one is a proposed change to the repo instead.

A project hook (`.claude/hooks/memory-guard.sh`) asks before any write to a
memory file, so a new memory is never silent.

## Current-state docs

`docs/current-state/` describes configuration the repo depends on but cannot
reproduce: a DNS provider, a hosting dashboard, GitHub's own settings. Each
doc says **what** the state is, why, and how to change it without breaking
something.

**By default the facts come from an export script**: a repeatable script that
reads the external system and writes its state into the repo, committed beside
the doc. Rerun it after any change and commit the diff, so `git status` is the
drift check. The export holds the facts and the doc holds the reasoning. A
system with no way to export it is the exception, and its doc says so.

**How to reproduce the state** from scratch is a provisioning runbook, and the
two link to each other. No change tables: the record of each change is in git
history, PRs and issues.

## ADRs

An ADR specifies the **target state** of part of the system: the design that
solves one product problem ("how is production promoted", "how is
observability data stored") under the constraints it is solved in.

**It holds** the problem and its constraints, the decision, its consequences,
and the alternatives rejected, with the trade-offs that decided between them.
Implementation detail appears only where the decision depends on it.

**It does not hold** how to carry out the implementation (a runbook or an
issue), or progress toward the target. An issue cited as *evidence* for the
decision belongs; an issue that *queues the work* does not. `Accepted` means
decided, not built. An ADR written from conversation stays `Proposed` until
implementing it has taught what to fix in it.

**Targets and settings.** A concrete setting is not ADR material: the value is
in code, its derivation in an issue. A **target** is: a value whose change
would change what the system promises, such as how long an outage it survives.
The ADR states it with its reasoning, and the settings that meet it carry a
comment naming the ADR.

**It is revised in place, and expected to be.** It keeps its problem and is
never superseded by a new ADR. Its answer changes when implementing it teaches
something, or when a constraint changes. It is `Deprecated` only when its
problem no longer exists.

Format, numbering and the changelog are in
[`docs/adr/README.md`](docs/adr/README.md).

### Weighing the alternatives

How options are compared, for an ADR and for any smaller design choice in a PR:

- **Current state is not precedent.** An existing shortcut is one step of an
  iterative implementation, not a floor. New work meets the target from the
  start, and an option that only works because of a shortcut is rejected.
- **Zero-upkeep processes versus hand-kept values.** When something has to be
  kept in step (a hash, a version, a copied value), prefer a mechanism that
  derives it over a value kept in sync by hand. A hand-kept value comes last,
  and its cost on every edit is stated plainly.
- **Fix maintenance noise with process, not config.** A failure that appears
  only during a deliberate maintenance step is fixed by sequencing the steps
  and recording the expected noise in the runbook. Config tuned so nothing ever
  fails hides real problems.
- **Ask what the next instance would need, once version 1 ships.** Take the
  next change of each kind the design serves, and list what it would touch
  outside its own directory. Each item is a hidden assumption: accept it (and
  tag it, see [Tags](#tags)) or fix it. This finds assumptions; it does not
  justify building for the future.
- **Consistency is a requirement, not a nicety.** People reason about a change
  from a mental model of the system, and every exception is one more detail to
  remember. An option that breaks a pattern carries that cost in the
  comparison.

## Runbooks

A procedure for a specific outcome: **pre-checks** confirming scope and
origin, **steps**, and **post-checks** confirming the outcome. Each is one file
under `docs/runbooks/`, listed in [`docs/runbooks.md`](docs/runbooks.md) by
kind: operational (running the system, responding when something happens),
maintenance (keeping it healthy), or provisioning (creating or recreating
something).

A runbook is not about one incident. Its body describes the procedure in
general; one investigation's numbers and dates belong in its issue, and an
example worth keeping goes in an `## Appendix: examples` section.

**Retiring a runbook** deletes the file and moves its row to the *Retired*
table in `docs/runbooks.md`, with a one-line summary and a link to the last
commit that contained it.

## Issues

Everything that should change, and the record of how it got that way: plans,
tasks, findings, decisions, deferred work, and premises that turned out to be
wrong. Issues are cheap to close and expensive to miss.

- **An issue lets someone start work from an empty context**: a person new to
  it, or an agent with nothing else loaded. Capture enough that the research
  does not need redoing: the evidence, the premises that turned out wrong, and
  in an investigation the measurements, with when and how they were taken.
- **Title an issue by the gap it owns**, not by the artefact that revealed it.
  When the resolution is a choice, the title says so.
- **An issue records what was understood when it was written**, not settled
  fact. An issue that overturns an earlier conclusion names the premise it
  rested on, and the earlier issue gets a comment linking forward.
- **In an investigation, every claim is labelled** *measured*, *hypothesis* or
  *unknown*, and an observation is recorded apart from the theory about it.
- **Progress is posted as it lands**, not batched to the end. One investigation
  keeps one running comment, edited in place while it is live.

### Projects

A plan is a tree of GitHub sub-issues, and a parent with children is a
**project**. Work that is well understood is a single issue; what isn't well
defined yet needs a project, so its scope is held apart from its tasks.

- **The parent says when it is finished**: the outcome, success criteria that
  can be checked, and what is out of scope. Its body is the current plan,
  edited in place; discussion goes in comments.
- **A child is about one sitting**, and ends in one PR or one recorded
  decision. Every child has a *Done when*.
- **A spike is a fine way to find the shape.** A PR that outgrows one sitting
  may be one: close it unmerged, write what it taught on the parent, and
  restart as children.

Starting a plan always uncovers something. The test for a discovery: *if we
ignore this, does the current work still meet its success criteria without
being wasted?*

| Answer | Do |
| --- | --- |
| Yes, and it is unrelated | Capture it elsewhere and carry on |
| Yes, but it leaves a mess | Add it to the project's clean-up child |
| No, and the fix is about a sitting | Make it a child and edit the parent's scope |
| No, and the fix needs children of its own | Make it its own project; the current one is blocked, shrunk or cancelled |

Each change of scope is one dated line in the parent's body.

### Kinds of issue

Most issues are work. Three kinds are not, and carry a label so a backlog view
can leave them out:

- **`exploratory`**: context worth keeping for work that is not scheduled, and
  may never be. Its planned work is a list in the body, not sub-issues, and
  every finding is dated. Picking one up starts by rechecking its premises.
- **`observation`**: a record of a warning or error nobody can interpret yet.
  The body says what to record and how to find an occurrence; each occurrence
  is one dated comment, including times it *didn't* happen. It turns into fix
  issues when a pattern emerges.
- **`inbox`**: an issue that collects one kind of capture on purpose. Its body
  states what it collects, the tripwire that retires it, and when to look
  again.

Capturing is meant to be effortless, so most captures arrive without a home;
grooming gives them one. Search **closed** issues before opening one, because
a repeat reopens the old issue.

## Pull requests

The proposed change, why it is built this way, and the alternatives considered
and rejected. An issue rarely knows how something will be implemented; the PR
is where that is learned and recorded. Analysis results and work discovered
along the way go in issues, and the PR links them. Review replies answer the
review point.

- **PRs are squash-merged.** `main` gets one commit per PR, titled by the PR
  with its number, and with the branch's commit messages as its body. The full
  reasoning stays on the PR, which the number leads to.
- **Open a draft PR for work in progress, by default.** It records what the
  branch is for and keeps it from being forgotten. Closing a draft is cheap.
- **A fix links back to the PRs behind it**: the PR that caused the regression,
  every earlier PR that attacked the same root cause, and any PR it reverts, so
  nobody reapplies it.
- **A PR that changes production records the deploy.** Where merging deploys
  something, the PR records that the deploy succeeded and what was checked, so
  "make sure production survived it" is evidence rather than a reminder. A
  repo that ships only code has nothing to record beyond its CI gates.
- **A change to a file that came from the template says why, in its PR.** The
  PR body carries a `## Template change` section: the gap and how it showed
  up, how the change closes it, and whether it is specific to this repo or
  might suit every repo. The procedure is a
  [runbook](docs/runbooks/change-a-template-derived-file.md).

## Commits

Changes are reviewed commit by commit on the branch, before the PR is
squashed into one commit on `main`. Each commit is whole on its own and
describes the change, not the session that produced it.

- **One logical change per commit**, each one building and passing its checks.
  A logical change is one purpose, which may take several edits.
- **A commit message summarises the change.** It doesn't restate the diff or
  the PR body; an edit that explains itself needs no more than its summary.
- **Move, then change.** A file move is its own rename-only commit, with
  content edits in the next, so the reviewer sees the move apart from the
  edit.
- **A change and the docs it makes true are one commit.** A doc found wrong
  for an unrelated reason is fixed in its own commit.
- **Regroup an investigative branch before review**, by the role each change
  plays rather than the order it was discovered. How it was figured out goes
  in the PR and the issue.
- **A fixup is squashed into the commit it belongs to**: `--amend` for an
  unpushed tip, otherwise `git commit --fixup=<sha>` and `--autosquash`.

## Branches and parallel work

Several agents and people work in one repo at the same time, and must not step
on each other.

- **Branch from `origin/main` right after a fetch**, never from a local `main`
  that can go stale, and never from another feature branch.
- **The main checkout is the person's.** Claude may read from it, but works
  there only when asked, such as to help with work already under way on its
  branch.
- **Each Claude session starts in a worktree of its own**, with
  `claude -w <name>`, and moves between branches inside it, committing before
  each switch. Starting there, rather than switching partway through, loads the
  instructions as they are on `origin/main`, not whatever state the main
  checkout is in. The worktree is removed on exit once its work is pushed.
- **Worktrees go in a sibling directory**: `<repo>/` beside
  `<repo>.worktrees/<name>`. Tim's Claude Code hooks (timgladwell/dotfiles)
  put `claude -w` and subagent worktrees there; nothing removes a subagent's
  yet (timgladwell/dotfiles#76). Never nest a worktree inside the repo: tools
  that walk the tree, such as `find`, see the code twice.
- **Never `git stash`.** The stash is one stack shared by every worktree,
  invisible in status, and one session can pop another's work. Commit work in
  progress on its branch instead.
- **Never push to a merged PR.** Follow-up work starts a new branch.
- **Check out a remote branch by its real name** (`git switch <branch>` after a
  fetch), so it tracks its upstream and a push lands where it should.

<!-- TEMPORARY(until: 2027-02-28, issue: timgladwell/template#15): whether
and when PRs may be stacked, given commit signing, is open in
timgladwell/template#15. -->

## Checks

- **Local checks are CI's checks.** Whatever CI runs can be run locally with
  the tools the repo already requires; a check that only runs in CI is one
  nobody runs before pushing. A strong default, with exceptions where CI has
  something a laptop cannot.
- **Claude runs checks through a low-cost subagent** that runs them and
  reports, and never fixes. The brief lives in `.claude/agents/`.

## README

Three things: the repo's purpose and scope, how to start developing (a link is
fine), and the licence.

## Legacy documents

`docs/legacy/` holds documents written before a repo adopted this process.
They are frozen and never a source of truth. Something in one that still
matters is moved to its proper home, not edited in place.

## Tags

Machine-readable tags mark what has to be revisited, where it lives. In
Markdown, the same inside `<!-- -->`.

**Temporary things** carry both fields; the issue owns the retirement work, and
extending the date is a commit with the reason in its message:

```sh
# TEMPORARY(until: 2026-12-01, issue: #123): <why it exists, what retires it>
```

**Assumptions** mark code that is right only while something holds that is
expected to change one day. `git grep 'ASSUMES(<name>)'` is the inventory when
it does:

```sh
# ASSUMES(single-node): <what depends on it, and what to change when it stops holding>
```

The names are a closed set, kept in each repo's `CONTRIBUTING.md` with what
each holds while. A name is added when the first code that quietly depends on
it is found.
