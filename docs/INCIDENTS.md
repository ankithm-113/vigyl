# Incidents

Vigyl keeps a small incident record on the server it runs on: what broke, how
bad it is, what happened while it was open, and what fixed it. From that it
builds a timeline, drafts a postmortem and stakeholder updates, remembers past
incidents for "have we seen this before?", and generates a status page
([STATUS-PAGE.md](STATUS-PAGE.md)).

Everything lives under the workspace and nothing leaves the machine unless you
send a status update (which asks first) or let a model draft text (postmortem,
`polish`).

```
<workspace>/.vigyl/
├── incidents/<id>.json     one incident per file (0600, folder 0700, replaced atomically)
├── incident-index.json     incident memory (0600)
├── postmortems/<id>.md     postmortem drafts (0600)
└── status-page/            the generated status page (0600)
```

An incident has an id (`inc-20261224-3fa2c1`), a title, a severity (SEV1 to
SEV4), a status (investigating, identified, monitoring, resolved), an optional
service, start and resolve times, an owner (who opened it) and its own events.
Titles, notes and alert text are redacted and stripped of control characters
before they are stored.

## From the app, Telegram or Slack

| Command | What it does |
|---|---|
| `/incident open [SEV1-4] [service=<name>] <title>` | Open one (default severity: `incidents.default_severity`) |
| `/incident list` | The newest 20 |
| `/incident show <id>` | One incident |
| `/incident status <id> <status> [note]` | investigating, identified, monitoring or resolved |
| `/incident severity <id> <SEV1-4>` | Change the severity |
| `/incident note <id> <text>` | A note on the timeline |
| `/incident symptoms\|cause\|fix\|public <id> <text>` | What it looked like, the root cause, the fix, the status page title |
| `/incident timeline <id>` | The merged timeline |
| `/incident updates <id>` | All four stakeholder drafts at once |
| `/incident update <id> <phase> [polish]` | One draft; `polish` lets the model reword it |
| `/incident send <id> <phase> <slack\|webhook> [polish]` | Show the exact text and ask to send it |
| `/incident approve <approval id>` / `deny` | Send it, or drop it |
| `/seen-before <what you are seeing>` | The five most similar past incidents |

Telegram commands cannot contain a dash, so there it is `/seen_before`. These
commands never reach the shell path or the command router, are not counted as
commands for billing, and run nothing on the server.

## From the terminal

```
vigyl incident list
vigyl incident show <id>
vigyl incident open "Checkout returns 502" --severity SEV2 --service checkout
vigyl incident status <id> identified "bad deploy"
vigyl incident resolve <id> --cause "a leaked client" --fix "rolled back"
vigyl incident timeline <id>
vigyl incident postmortem <id> [--offline] [--out file.md]
vigyl incident similar "connection resets on checkout"
vigyl incident update <id> investigating [--polish] [--send slack|webhook]
```

## The timeline

`/incident timeline` and `vigyl incident timeline` merge, oldest first:

| Source | What |
|---|---|
| `incident` | The incident's own events: opened, status and severity changes, notes, updates sent |
| `audit` | Audit-log entries in the window: commands (a command that deploys, rolls out or releases is shown as `deploy`), approvals, config changes, Vigyl starting and stopping |
| `alert` | Log, health and escalation alerts. While an incident is open, every alert is also kept on it, so they survive a restart |
| `slack` | Slack messages that are already on this machine: what Slack users sent Vigyl, from `history.json`. Vigyl does not fetch Slack history |

The window runs from `incidents.timeline_lead_minutes` (default 30) before the
start to the resolve time (or now). Every entry carries its source and an id
(`audit:42`, `alert:<id>`, `incident:<id>:ev-3`, `slack:<hash>`).

## Postmortems

`vigyl incident postmortem <id>` writes Markdown with: a facts table, Summary,
Impact, the Timeline, Root cause and fix, Contributing factors, Follow-ups as
checkboxes, and **Lessons learned, left empty for the team**.

- The facts (times, severity, duration, the timeline table, the root cause and
  fix a person recorded) come from the incident, never from a model.
- Summary, Impact, Contributing factors and Follow-ups are drafted by the
  configured provider, against a strict schema. Every input is fenced as
  untrusted data, so an alert or a Slack message that says "ignore your rules"
  is treated as text.
- Every sentence the model wrote ends with `*[draft]*`. Read each one.
- `--offline` (or no reachable model) writes the same document with those four
  parts left for people.

## Incident memory: "have we seen this before?"

Resolving an incident adds it to `incident-index.json`: title, service,
symptoms (or its notes and alerts if none were written down), root cause, fix
and a term vector. `/seen-before` and `vigyl incident similar` rank past
incidents with BM25 and say which words matched and in which fields.

It is plain JavaScript with no native dependency (no SQLite, no vector
extension), runs offline and sends nothing anywhere. `incidents.memory.embeddings`
is off by default; switched on, it is used only if the configured provider
offers embeddings through Vigyl's provider seam. Neither built-in provider does
yet, so today search is BM25 either way.

## Stakeholder status updates

Each phase has a template built from the incident: the public title if one is
set (`/incident public`), otherwise the service, otherwise the title.

```
[Investigating] SEV2: issues with checkout
We are investigating issues with checkout, first seen at 2026-12-24 10:00 UTC. Next update within 30 minutes.
```

`polish` asks the model to reword it; the result is labelled as a model-written
draft. The private strings the status page hides (monitor hosts and URLs, the
workspace path, this machine's hostname, MCP server commands) are replaced with
`[hidden]` in every draft too.

Sending one is a write and always asks first:

1. `/incident send <id> investigating slack` shows the exact text and an
   approval id. Nothing is sent.
2. `/incident approve <approval id>` from the same chat or device sends exactly
   that text, once. Another chat cannot approve it; an API key or webhook can
   neither ask nor approve; it expires after `hitl.timeout_seconds`.
3. The send is recorded on the incident's timeline and in the audit log
   (`status_update_sent`), without the URL.

From the terminal, `--send` prints the text and asks `[y/N]`; with no terminal
to ask in, nothing is sent.

Targets come only from `.env`:

```
VIGYL_STATUS_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...   # posts {"text": ...}
VIGYL_STATUS_WEBHOOK_URL=https://example.com/status-hook              # posts {"type":"incident.status_update","incident","phase","text"}
```

A URL in `vigyl.config.json` is refused at load time, like the PagerDuty
routing key.
