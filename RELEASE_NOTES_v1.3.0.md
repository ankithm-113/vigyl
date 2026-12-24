# Vigyl v1.3.0 - Vigyl investigates, you decide

This release covers Months 12 and 13 of the roadmap after v1.0.0 (there was
no separate v1.2.0): Vigyl now reads a red CI pipeline and proposes the fix,
and when something breaks it investigates, keeps a timeline, writes the
postmortem draft and runs your runbooks, with a person approving every change.

Nothing new runs a `write` or `destructive` action on its own. Investigation
can only read, and that is enforced in code, not in the prompt.

None of the new integrations has run against a real account yet; they are
tested against faithful fakes.

## What is new

### Red CI, proposed fix (Month 12)

When a GitHub or GitLab pipeline fails, Vigyl reads the failing job's log,
classifies it, and proposes either a retry (for a flaky job) or a patch. After
your approval it opens a pull request (or merge request) from a new
`vigyl/ci-fix-...` branch made from the failing commit. It never pushes to the
default branch, never writes under `.github`, never merges, heals each commit
once, and caps open Vigyl PRs per repository. Webhooks are verified (GitHub's
HMAC signature, GitLab's token, compared in constant time) before anything is
read. Off by default, allow-listed repositories only.
[docs/CI-HEAL.md](docs/CI-HEAL.md)

### Investigation (Month 13)

`/investigate <title or alert>` gathers recent alerts, health, logs and the
changes made around the time (deploys, commits, config changes), asks the
model for up to five competing hypotheses, and tests each one with read-only
checks in parallel. Each hypothesis comes back validated, invalidated or
inconclusive, citing the lines it used; a citation that is not really in the
output is dropped. Any write tool, destructive tool or unlisted command the
model asks for is refused and recorded in the audit log.
[docs/INVESTIGATE.md](docs/INVESTIGATE.md)

### Runbooks, service catalog and triage

Markdown runbooks with numbered steps tagged `[read]`, `[write]` or
`[destructive]`. A step's real risk is the higher of its tag and what the
system says about the tool or command, so a tag can never lower it. Read steps
run; every other step asks. `vigyl runbook run <id> --dry-run` shows what would
happen. A service catalog with dependencies and impact, and deterministic
SEV1-SEV4 triage on alerts.
[docs/RUNBOOKS.md](docs/RUNBOOKS.md), [docs/CATALOG.md](docs/CATALOG.md)

### Incidents

`/incident open`, status changes and a merged timeline (audit log, alerts,
incident events). `vigyl incident postmortem <id>` drafts a postmortem from the
timeline and leaves "Lessons learned" empty for the people who were there.
"Have we seen this before?" searches past incidents locally. Status update
drafts need their own approval before they are sent, and `vigyl status-page
build` writes a static status page with private host names removed (hosting
comes with the billing server).
[docs/INCIDENTS.md](docs/INCIDENTS.md), [docs/STATUS-PAGE.md](docs/STATUS-PAGE.md)

### Also ready: ticketing and incident tools (Month 14)

Jira, Linear, Opsgenie, incident.io and ServiceNow MCP servers. Creating or
updating tickets asks; closing an alert or resolving an incident is
destructive.
[Jira](docs/integrations/JIRA.md), [Linear](docs/integrations/LINEAR.md),
[Opsgenie](docs/integrations/OPSGENIE.md),
[incident.io](docs/integrations/INCIDENTIO.md),
[ServiceNow](docs/integrations/SERVICENOW.md)

## What changed

- `vigyl integrations --check` no longer hangs on Node 22 when a server never
  answers.
- Every MCP server reports one shared version.

## Install or upgrade

```bash
npm install -g @vigylx/cli @vigylx/mcp-servers
vigyl stop
vigyl start
```

## Known limits

- No new integration has run against a real account yet.
- Approvals for CI fixes, playbooks, rollbacks, runbooks and status updates
  are answered in Telegram for now; the phone app shows that they are waiting.
- vigyl.dev, the billing server and the relay are still not deployed.

## Open source

AGPL-3.0, at https://github.com/ankithm-113/vigyl.

- Ankith
