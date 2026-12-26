# Runbooks

Each runbook is a procedure for a specific outcome: pre-checks, steps and
post-checks. What belongs in one is in
[CONTRIBUTING.md](../CONTRIBUTING.md#runbooks).

## Operational

Running the system day to day, and responding when something happens.

| Runbook | For |
| --- | --- |
| [Run a simulated drive](runbooks/run-a-simulated-drive.md) | Proving dev end to end with a simulated phone driving a route leg in real time |
| [Rehearse a route change on dev](runbooks/rehearse-a-route-change-on-dev.md) | Trying a new route on dev against a copy of prod's recorded drive, then loading prod |
| [Reset or restore drive data](runbooks/reset-or-restore-drive-data.md) | Clearing a recorded drive but keeping the route, or rolling D1 back with Time Travel |

## Maintenance

Keeping the system healthy: upgrades, audits, sizing.

| Runbook | For |
| --- | --- |
| [Change a template-derived file](runbooks/change-a-template-derived-file.md) | Changing a file this repo copied from the template |
| [Load trip data](runbooks/load-trip-data.md) | Turning the trip-data repo's authored route into a route version in D1 |
| [Deliver an issue](runbooks/deliver-an-issue.md) | Taking an issue from spec to merged PR with a subagent: review, privacy check, CI-gated merge |

## Provisioning

Creating or recreating something.

| Runbook | For |
| --- | --- |
| [Provision an environment](runbooks/provision-an-environment.md) | Creating dev or prod on Cloudflare: the hand-made resources, the scoped token and the GitHub secrets |

## Retired

| Runbook | What it did | Last version |
| --- | --- | --- |
