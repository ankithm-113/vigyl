# Compliance evidence export

```
vigyl compliance export --from 2026-10-01 --to 2026-12-31
vigyl compliance export --from 2026-10-01 --to 2026-12-31 --out ~/evidence --no-zip
```

Writes `vigyl-evidence-<from>-to-<to>-<time>/` under `.vigyl/compliance/` (or
`--out`), and the same files as a `.zip` beside it. Files are 0600.

| File | Contents |
|---|---|
| `README.md` | the index, mapped to SOC 2 (CC6, CC7, CC8) and ISO 27001 (A.5, A.8) headings |
| `audit-log.jsonl` | the audit entries in the range, as stored, with `seq`, `prev` and `hash` |
| `audit-chain.json` | the whole log's hash-chain check, and whether the slice links and each hash recomputes |
| `approvals.jsonl` | approval requests, approvals, denials, policy decisions and grant events: who, what, when |
| `access-review.json` | paired devices (id and label), team members and roles, policy roles, API keys by name and scope, allow-listed Telegram chats and Slack users |
| `policies-and-grants.json` | `policy.json` as loaded (or its errors) and the grants active or overlapping the range |
| `manifest.json` | file names, sizes and counts |

The command exits 1 when the audit chain is broken, and the export says so in
`audit-chain.json` and the README.

## What is never in it

No device secret, no API key and no key hash. Every record is scrubbed before
it is written: the logger's redaction (OpenAI, Anthropic, Slack and bot token
shapes, and any field named like a key or token), the audit log's own patterns
(invite tokens, bearer tokens, `key=value` secrets), and the exact values of
every secret in your config and environment. The tests plant secrets in every
source and check none of them reaches the folder or the zip.

## What it is not

This is evidence collected from one Vigyl daemon's own records. It is not a
certification, not an audit opinion and not proof of compliance. The README maps
files to control headings to help an auditor find things; whether they are
enough is the auditor's call. Hashes refer to the entries in `.vigyl/audit`:
`vigyl audit verify` checks the live log.

## The zip

Built with `node:zlib` (deflate) and a small zip writer in
`compliance-export.ts`: no dependency, UTF-8 names, no zip64 (each file under
4 GB). `unzip`, Finder and Windows Explorer open it.
