# Usage metering

What Vigyl did for a workspace in a month, so billing can follow value and customers can see exactly what they
used. It is counted from data the daemon already keeps; nothing new is recorded and **the daemon makes no network
call for it**.

## What is counted

| Group | Counted from | What |
|---|---|---|
| Actions | the audit log | commands run (`command_run`), MCP gateway tool calls, approvals granted, purchases paid |
| Tasks | the audit log | finished workflow runs, finished runbook steps, schedule runs, A2A tasks received, delegation contracts (each once) |
| Agent time | `.vigyl/llm-usage.json` | model time: each cell's latency samples. Exact while a cell has no more calls than samples (200); above that its average is used and the report says "approximate" |
| Model | `.vigyl/llm-usage.json` | calls, errors and tokens |

Periods are calendar months in UTC. The model ledger keeps the current month only, so a past month has actions and
tasks but no model figures (the report says so). Counts are also given per agent (`agent:<name>`).

## Seeing it

- `vigyl usage` (this month), `vigyl usage --period 2026-11`, `vigyl usage --json`.
- The dashboard's `/usage` page (token session).

## The signed export

`vigyl usage --export usage.json` writes `{ report, signature }`:

- `report` is the same report, with the workspace as a 16-character hash of its path (not the path).
- `signature` is HMAC-SHA256 over the report's canonical JSON (keys sorted at every level), keyed with this
  server's licence key. Only the key's SHA-256 is included, never the key.

The operator gives the file to the billing server: `POST /usage/report` with the file as the body. The billing
server finds the licence by that hash, derives its key again from its own secret, checks the signature, and keeps
the latest report per licence, workspace and month. A changed report or an unknown key is refused (403).

Without an activated licence (`vigyl license activate`) there is nothing to sign with, and the export says so.
