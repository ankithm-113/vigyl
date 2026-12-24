# Workflows

A workflow is a trigger, then steps, each optionally behind a condition. Files
are `<workspace>/.vigyl/workflows/<name>.json`.

**JSON, not YAML.** The build guide sketches workflows in YAML. Vigyl reads JSON so
there is no YAML dependency; the fields are the same. The guide's example:

```json
{
  "name": "nightly-ops",
  "trigger": { "cron": "0 2 * * *", "tz": "Asia/Kolkata" },
  "steps": [
    { "run": "runbook:backup-verify" },
    { "if": "${{ steps.0.failed }}", "run": "notify.slack", "with": { "text": "Backup verify failed" } },
    { "run": "tool:ssl_check", "with": { "host": "example.com" } }
  ]
}
```

(The guide's `channel` for Slack is not a field: Vigyl posts to the channel set in
`slack.notify_channel`.)

## The rule: nothing destructive, ever

A workflow can never execute a destructive action.

- **When it is defined**, every step's risk is worked out: a runbook step from
  every step of that runbook (the runbook engine's `assessStep`), a tool step from
  the tool's own annotations and your `hitl.require_for` words (`toolGate`), and a
  request step from its text (the same check as [schedules](SCHEDULES.md)). One
  destructive step makes the **whole workflow invalid**: it cannot be saved from
  the editor, `vigyl workflow validate` fails, and it never starts. A tool that is
  not connected where you validate is a warning (it is checked again when it
  runs), unless its name says delete, drop, destroy, remove, terminate, purge,
  wipe, truncate, kill or erase, which makes it destructive.
- **When it runs**, every step is assessed again. A step that has become
  destructive since (a tool that now declares itself destructive, an edited
  runbook) is refused and the run stops. Inside a runbook step, a destructive
  runbook step is always denied.

Read steps run directly. A write step asks a person first and the run waits;
if nobody answers before the approval expires, the run is marked **expired** and
the step never ran. A request step goes through the daemon unattended, so the
daemon decides: read-only commands run, anything else asks, destructive is
refused.

## Triggers

| Trigger | Starts a run |
|---|---|
| `{ "cron": "0 2 * * *", "tz": "UTC" }` | on the schedule (same cron and missed-run rules as [schedules](SCHEDULES.md)); a workflow seen for the first time starts counting from then |
| `{ "webhook": "<webhook id>" }` | when that webhook (`vigyl webhook list`) is called with `{"command": "/workflow run <name>"}`; a webhook can start only the workflow whose trigger names it |
| `{ "alert": { "source": "health", "pattern": "disk" } }` | when an alert's title or text contains the pattern (plain text, case-insensitive); `source` is optional (`log`, `health`, `escalation`); at most once per `workflows.alert_cooldown_seconds` |
| none | manual only |

Any workflow can also be started by hand: `/workflow run <name>` in Telegram, or
`vigyl workflow run <name>`. Approvals for a triggered run go to the owner's
private Telegram chats (any of them may answer; an API key never can). A manual
run's approvals belong to whoever started it.

## Steps

| `run` | `with` | Risk |
|---|---|---|
| `runbook:<id>` | none | the highest of the runbook's steps; one approval covers its write steps |
| `tool:<name>` | the tool's arguments | from the tool's annotations |
| `request` | `text`: a Vigyl request | decided by the daemon when it runs |
| `notify.slack` | `text` | read (posts to Slack; fails if Slack is not connected) |
| `notify.app` | `text`, `title`?, `level`? (`info`, `warning`, `error`) | read |
| `wait` | `seconds`: 1 to 900 | read |

A failed step does not stop the run; later steps can test it. A refused, denied
or expired step does stop it.

## Conditions (`if`)

Exactly these forms, optionally inside `${{ }}`:

```
steps.N.ok
steps.N.failed
steps.N.skipped
steps.N.output contains "text"
```

`N` is an earlier step (0-based). `contains` is case-insensitive. There are no
operators, no variables and no functions: the condition is read by a small
parser that accepts only these forms, and it is never evaluated as code. Anything
else (`process.exit()`, `&&`, `!`) is an error when the workflow is validated.

## Commands

| Where | Command |
|---|---|
| Telegram | `/workflow list`, `/workflow run <name> [--dry-run]` |
| CLI | `vigyl workflow list` |
| CLI | `vigyl workflow validate <name or file.json>` |
| CLI | `vigyl workflow run <name> [--dry-run]` |

`vigyl workflow run` runs in the CLI process like `vigyl runbook run`: each write
step is asked at the terminal, and `request` and `notify.slack` steps need the
daemon (they are refused there). `--dry-run` shows each step's risk and runs
nothing.

## The editor

The local dashboard has a workflow editor at `/workflows` (`vigyl dashboard`):
the saved workflows, a JSON editor checked as you type, a step list with each
step's risk and what it would do, Save, and Dry run. It keeps the dashboard's
rules: 127.0.0.1 only, the token login, and every POST needs the exact Origin
and the session's CSRF token. Only the machine operator's session gets it (a SAML
sign-in does not), Save writes the file only when it validates, and there is no
button that runs a workflow: Dry run runs nothing.

The guide's visual, drag-and-drop builder is a follow-up; this is a validated
JSON editor with a step preview.

## History and audit

`.vigyl/workflow-runs.json` (0600) keeps the last 50 runs with each step's status
and a short output. A run left waiting when the daemon stops is marked expired on
the next start (its approval went with the process). Every step is an audit
entry of type `workflow_step`, and every run start and finish one of type
`workflow_run`.

## Settings

See [CONFIGURATION.md](CONFIGURATION.md): `workflows.enabled`,
`alert_cooldown_seconds`, and the `schedules` timing settings, which cron
triggers share.
