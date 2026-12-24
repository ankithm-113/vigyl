# Runbooks

A runbook is your team's fix for a known problem, written down as steps Vigyl can
walk through: read what is wrong, then change what needs changing, with a person
saying yes to every change.

They live in `<workspace>/.vigyl/runbooks/*.md`, one file per runbook. Four
examples are in [docs/runbooks/](runbooks/): copy one in and edit it.

```bash
mkdir -p .vigyl/runbooks && chmod 700 .vigyl/runbooks
cp docs/runbooks/disk-almost-full.md .vigyl/runbooks/ && chmod 600 .vigyl/runbooks/*.md
vigyl runbook validate .vigyl/runbooks/disk-almost-full.md
vigyl runbook run disk-almost-full --dry-run
```

## The format

```markdown
---
id: postgres-pool-exhausted
title: Postgres connection pool exhausted
triggers: ["too many connections", "connection pool exhausted"]
owner: backend-team
service: postgres
---
# Postgres connection pool exhausted

Any prose you like between the steps.

1. [read] Who holds the connections: `db_query {"sql":"SELECT usename, count(*) FROM pg_stat_activity GROUP BY 1"}`
2. [write] Restart the API: `k8s_restart {"deployment":"api","namespace":"prod"}`
3. [destructive] Terminate idle sessions: `psql -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle'"`
4. [read] Check the disk: `df -h`
```

Front matter, between the two `---` lines. Only these keys are allowed; any other
key is an error:

| Key | |
|---|---|
| `id` | required. 1-48 of a-z, 0-9 and -. What `/runbook run <id>` uses. |
| `title` | optional; otherwise the first `# heading`, otherwise the id. |
| `triggers` | optional. A list in JSON quoting, `["one", "two"]`, each 3-200 characters, at most 20. Matched case-insensitively against alert and log text. |
| `owner` | optional text. |
| `service` | optional; a service name from the [catalog](CATALOG.md). |

Steps are numbered lines, `1.` `2.` `3.` in order. Each one has:

- a tag: `[read]`, `[write]` or `[destructive]`;
- a few words saying what it is for;
- exactly one action in backticks, either
  - an MCP tool call, `tool_name {"json": "arguments"}`. The arguments are a JSON
    object, never shell. A tool name followed by something that starts with `{`
    but is not valid JSON is an error, so a placeholder like `{deployment}` is
    caught instead of run;
  - or a shell command, which is anything else.

The parser is strict on purpose. An untagged numbered line, an unknown tag, a
step with no backticks or with two actions, misnumbered steps and unknown front
matter keys are all errors that name the line. Numbered lines inside a fenced
code block are ignored. A file that does not parse is skipped whole, never half
used; `vigyl runbook list` says why.

The directory and each file must belong to you and not be writable by group or
others (`chmod 600`), as for custom agents: a runbook runs commands.

## Risk: a tag can only raise it

Each step's **effective risk** is the higher of its tag and what Vigyl itself
says about the action:

- **MCP tool**: the tool's own annotations, through the same gate every tool
  call uses. A tool that does not declare itself read-only is a write; one that
  declares itself destructive is destructive; the tools Vigyl always asks about
  (deploys, restarts, scaling, silences) are at least writes; a plugin's tool is
  a write unless you trusted it.
- **Shell command**: the blocklist refuses some commands outright (`sudo`,
  `rm -rf /`, `mkfs`...): such a step can never run. Otherwise a command counts
  as read-only only if every program in it is on a short read-only list (`df`,
  `du`, `ps`, `cat`, `tail`, `grep`, `ss`, `journalctl` without vacuum flags,
  `systemctl status`, `kubectl get`, `docker ps`, `curl` without upload or
  output flags, `nginx -t` and similar) joined by plain pipes. A redirect, `;`,
  `&&`, `$`, a backtick, a subshell or a variable makes it a write. `rm`, `kill`,
  `kubectl delete`, `docker system prune`, `systemctl stop`, `DROP TABLE`,
  `DELETE FROM` and `pg_terminate_backend` make it destructive.
- **Your approval words** (`hitl.require_for`) make any step that mentions them
  at least a write.

So a step tagged `[read]` whose tool or command is not read-only runs as a write,
and asks. A `[destructive]` tag on a read-only tool stays destructive.

## Running one

| Where | |
|---|---|
| Telegram, the app, Slack, the dashboard terminal | `/runbook run <id>`, `/runbook run <id> --dry-run`, `/runbook list` |
| The terminal on the server | `vigyl runbook list`, `show <id>`, `validate <file>`, `run <id> [--dry-run]` |

- `read` steps run directly.
- Every `write` and `destructive` step goes through the normal approval: the same
  Approve / Deny buttons, owner-scoped, single-use and expiring after
  `hitl.timeout_seconds`, with your on-call device as a delegate. On the CLI the
  question is asked at the terminal; with no terminal the run stops.
- The run stops at the first denial, failure, refused command, unconnected tool
  or approval nobody answered in time. Nothing after it runs.
- MCP steps go through the connected servers; shell steps through the same
  executor as every other command (pinned to the workspace, the blocklist, the
  timeout). A shell step is never self-healed or retried.
- What runs is what was parsed when the run started: editing the file while an
  approval is waiting does not change the remaining steps.
- One run is one command on the free tier, however many steps it has. A dry run
  and `/runbook list` are free.
- `--dry-run` prints each step with its effective risk and whether it would ask,
  and runs nothing.

Every step lands in the [audit log](AUDIT.md) as a `runbook_step` entry
(`<id>#<step>`, the tag, the effective risk, the action and the outcome), along
with the usual approval entries.

## Suggestions from alerts

When a health alert or a watched log line contains one of a runbook's triggers,
the alert says so ("Suggested runbook: disk-almost-full ... Send /runbook run
disk-almost-full"), and the chats that sent `/monitor on` get one message per
batch with **Run** and **Dry run** buttons. Pressing Run is the same as typing
`/runbook run <id>`: the write steps still ask. Nothing is ever run because an
alert matched. `runbooks.suggest: false` turns the suggestions off.
