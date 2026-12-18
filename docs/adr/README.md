# Architecture decision records

An ADR specifies the target design that solves one product problem, and why it
was chosen over the alternatives. What an ADR holds and what it does not are in
[CONTRIBUTING.md](../../CONTRIBUTING.md#adrs); this file is the format.

## Format

One file per decision, `NNNN-short-title.md`:

```markdown
# N. Title

- **Status:** Proposed | Accepted | Deprecated
- **Date:** YYYY-MM-DD
- **Deciders:** names

## Changelog

| Date | By | Description |
| --- | --- | --- |
| 2026-10-02 | Tim and Claude | Proposed (#123) |

## Context

The problem, its requirements and constraints.

## Decision

## Consequences

Positive, and negative or risks.

## Alternatives considered

What was rejected, and why.
```

The **changelog** sits directly after the header, one row per change, newest
last, so the evolution reads before the detail. Keep each description to one
line; GitHub renders `<br>` inside a table cell if one has to break.

## Numbering and references

Numbers are assigned in the order decisions are written down, not the order
they were made, so a low number does not mean an early or foundational
decision.

Refer to this repo's ADRs by relative link, and to another repo's by full URL
naming the repo: every repo numbers its ADRs independently.
