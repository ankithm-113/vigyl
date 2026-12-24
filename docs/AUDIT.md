# The audit log

Vigyl keeps a record of who did what on this server: every command and tool
call, every approval asked for, granted or refused, devices and teammates added
or removed, SAML sign-ins, webhooks created or deleted, config changes and
daemon starts and stops. Each entry carries the hash of the one before it, so an
edit, a deleted line or a reordered line shows up when you check it.

It is always on and lives with the rest of the runtime state:

```
<workspace>/.vigyl/audit/
├── audit-2026-12.jsonl     one JSON object per line, one file per UTC month (0600)
├── head.json               the chain's first and last entry (0600)
└── config-state.json       salted fingerprints of config values, for config_changed (0600)
```

The directory is 0700. Entries are only ever appended; nothing in Vigyl rewrites
or deletes a line. Retention deletes whole month files (below).

## What an entry looks like

```json
{"seq":42,"at":"2026-12-24T10:15:02.118Z","type":"command_run","actor":"5f1c9e0a3b7d2c4e6f8a1b2c",
 "target":"npm test","outcome":"success","detail":{"status":"completed","exitCode":0,"attempts":1},
 "prev":"9c1d…","hash":"e04b…"}
```

| Field | Meaning |
|---|---|
| `seq` | 1, 2, 3, … with no gaps, across month files |
| `at` | ISO time, UTC |
| `type` | one of the event types below |
| `actor` | who: a Telegram chat id, a device id, a Slack or SAML owner key, an email, a device name, `api:<keyId>`, `webhook:<id>`, `owner` (the machine owner at the CLI) or `system` |
| `target` | what was acted on: a command, a tool, a device id, a webhook id |
| `outcome` | `success`, `failure`, `denied` or `pending` |
| `detail` | a little more (exit code, reasons, changed config keys), redacted and capped at 1 KB |
| `prev` | the previous entry's `hash` (64 zeros for the first entry) |
| `hash` | sha256 of this entry's canonical JSON (keys sorted at every level, `hash` left out) |

### Event types

`command_run`, `approval_requested`, `approval_granted`, `approval_denied`,
`device_added`, `device_revoked`, `team_member_added`, `team_member_removed`,
`saml_sign_in`, `saml_sign_in_failed`, `webhook_created`, `webhook_deleted`,
`config_changed`, `daemon_started`, `daemon_stopped`, `ci_heal` (each step of a CI heal; `detail.step` says which: see CI-HEAL.md),
`runbook_step` (one per runbook step run, waiting, denied or refused; see [RUNBOOKS.md](RUNBOOKS.md)), `investigation_refused`.

`approval_granted` with outcome `denied` is an attempt to approve something that
had expired or belonged to someone else. `config_changed` lists the keys whose
values changed since the daemon last started (for example `openai.api_key`),
never the values.

`investigation_refused` is a tool or command an investigation asked for that is not
read-only ([INVESTIGATE.md](INVESTIGATE.md)); it never ran.

## No secrets

An actor is never a key. Before anything is written, every field is scrubbed of:

- the licence key in `.vigyl/license.key`, read at write time;
- the config's secrets (`*_key`, `*_token`, `*_secret`, `*_password`) and
  environment variables with names ending in KEY, TOKEN, SECRET or PASSWORD,
  registered when the daemon starts;
- token shapes the log knows: OpenAI and Anthropic keys, Telegram and Slack
  tokens, webhook secrets, team invite tokens, `Bearer …`, and
  `token=…`/`password=…` on a command line.

## Commands

```bash
vigyl audit verify
vigyl audit list [--type command_run] [--actor <actor>] [--since 2026-12-01] [--limit 50]
vigyl audit export --format csv|jsonl [--since 2026-12-01] [--until 2026-12-31] [--type …] [--actor …] [--out file]
```

`verify` recomputes the whole chain and names the first entry where it breaks:

```
✗ Audit log broken at entry 3: entry 3 has been changed
  /srv/app/.vigyl/audit/audit-2026-12.jsonl, line 3
  2 entries before it check out.
```

It reports a changed entry, a missing entry (`entry 3 is missing`), entries out
of order, an unreadable line, and entries cut off the end (from `head.json`).
It exits 1 on a break, so it can run from cron.

`export --format csv` is safe to open in a spreadsheet: a cell that starts with
`=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'`, so it is shown
as text and never run as a formula. `--out` writes a new file, owner-only, and
refuses to overwrite one.

None of the `vigyl audit` commands write to the log.

## Retention

`audit.retention_days` (default 365) in `vigyl.config.json`. When the daemon
starts it deletes month files whose last day is more than that many days ago.
The newest file is never deleted. The chain then starts at the first entry
kept, and `head.json` records where, so `verify` still checks from there.

## What the hash chain does and does not prove

The chain proves the log is internally consistent. It catches the quiet edit:
one line changed, removed or moved. It has no secret key, so someone who can
write these files and recomputes every later hash and `head.json` leaves no
trace. If that matters, export the log regularly to somewhere that person
cannot write (another machine, object storage with write-once retention) and
compare.

This is an audit log, not a compliance certification.
