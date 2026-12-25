# AI governance evidence

`vigyl governance export` collects the records an auditor asks about when an operation is run
partly by AI: what the AI did, who approved it, which model answered, and what oversight existed.
It builds on the SOC 2 export ([COMPLIANCE-EXPORT.md](COMPLIANCE-EXPORT.md)).

**Records, not compliance, and not legal advice.** What the pack maps to, what was checked against
the official text and what was not, is in [AI-GOVERNANCE-STATUS.md](AI-GOVERNANCE-STATUS.md).

```
vigyl governance export --from 2026-12-01 --to 2026-12-31
vigyl governance export --from 2026-12-01 --to 2026-12-31 --format csv --out ./evidence
```

| Flag | Default | Meaning |
|---|---|---|
| `--from`, `--to` | required | a date (inclusive) or an ISO time |
| `--format` | `zip` | `json` (one file), `csv` (one file per part), `zip` (both, and a .zip) |
| `--out` | `.vigyl/governance` | where the folder goes |
| `--allow-broken-chain` | off | write a pack marked BROKEN instead of refusing; still exits 1 |

## The audit chain comes first

The export verifies the audit log's hash chain (the whole log, and that the exported slice links)
before it reads anything else. **On a break it refuses**: no pack, exit 1, and the message names the
first broken entry, its file and line. With `--allow-broken-chain` it writes the pack with
`# BROKEN AUDIT CHAIN` as the first line of README.md and `"status": "BROKEN"` in the chain section,
and still exits 1. An intact chain is stated in the pack and on the screen.

## What is in the pack

| Part | Content | Source |
|---|---|---|
| actions | each action the AI took or was stopped from taking: seq, time, type, actor, agent, target, outcome, approval ref, trail ref, models | audit log |
| approvals | each approval: requester, approver, channel (telegram, slack, app, dashboard, api...), requested and decided times, decision, second approvers | audit log, paired by the one-way approval ref |
| models | provider and model pairs that answered, with call counts and features | reasoning trails, trace records |
| oversight | approval rules (`hitl`), policy.json, autonomy, two-person, step-up, guard, limits, residency and approved models, model routing; plus the `config_changed` entries in the range (key names only) | config, audit log |
| incidents | incident entries, and AI actions that failed or were refused (guard, governance, limits, injection, undo) | audit log |
| mapping | each part against EU AI Act and ISO/IEC 42001 references, with `verified` true only where the official text was read | [AI-GOVERNANCE-STATUS.md](AI-GOVERNANCE-STATUS.md) |
| chain | the verification result for the whole log and the slice | audit log |
| trails.jsonl | the reasoning trails the actions refer to ([REASONING-TRAIL.md](REASONING-TRAIL.md)) | `.vigyl/trails` |

Every record is scrubbed for secrets on export, by shape and by the exact values in your config.
Files are 0600 in a 0700 folder. The export itself is audited (`compliance_export`,
`detail.kind: ai_governance`).

## Honest limits

- Oversight settings are the ones configured when the pack is made. The audit log records which
  keys changed and when, not their old values.
- Models come from trails and trace records; a call made while both were off is not listed.
- Trails are pruned after `governance.trail.retention_days`; the audit entries are kept for
  `audit.retention_days`. Set both to what you must keep.
- The hash chain proves the log is internally consistent. Someone who can rewrite every later entry
  and head.json leaves no trace; keep copies of past packs somewhere they cannot write.

## Related

- [DATA-RESIDENCY.md](DATA-RESIDENCY.md): refuse calls outside allowed regions.
- [APPROVED-MODELS.md](APPROVED-MODELS.md): which models may see which data.
- [AUDIT.md](AUDIT.md): the audit log and `vigyl audit verify`.
