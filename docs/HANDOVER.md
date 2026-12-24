# Shift handover notes

When an on-call shift ends (`vigyl oncall`, docs/TEAMS.md), Vigyl drafts a
handover for the person going off call. They read it, add notes if they want,
and approve sending it; only then does the person coming on call get it.

```json
{
  "handover": { "enabled": true, "polish": false, "check_seconds": 60 }
}
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Draft a handover when a shift ends. |
| `polish` | `false` | Let the configured model reword the one-paragraph summary. |
| `check_seconds` | `60` | How often shift ends are checked (15-3600). |

## What is in it

Every fact comes from this machine's own data, for the shift's start to end:

- **Open incidents**: every incident not resolved (`.vigyl/incidents`).
- **Fixes in the shift**: successful commands (with "self-healed after N
  attempts" when a patch was needed) and CI heals, from the audit log.
- **Pending approvals**: what is still waiting for a yes, by its approval ref.
- **Alerts to watch**: warnings and worse during the shift, repeats counted.
- **Runbooks run**: each runbook with how many steps ran.

Above the facts is a summary of counts. With `polish: true` the model may
reword that summary only; it is marked "Draft: the summary wording was polished
by a model; every fact below comes from Vigyl data", and a summary that names
an incident the facts do not hold is thrown away for the plain one. The facts
are never written by a model.

## Commands

| Command | Who |
|---|---|
| `/handover` | your handovers (drafts you hand over, notes you received) |
| `/handover show <id>` | the outgoing person; the incoming person once it is sent; admins |
| `/handover edit <id> <notes>` | the outgoing person; replaces the notes |
| `/handover send <id>` | the outgoing person; asks for approval |
| `/handover approve <approval id>` / `/handover deny <approval id>` | the outgoing person |

`/handover send` answers with the whole text and an approval. Approve it in the
app (or `/handover approve`) and it goes to the incoming person: the shift that
covers the end of yours, or the next one to start within a day. An edit after
the send request cancels that request, and a text changed in any other way is
refused at approval, so what was approved is exactly what is sent.

## Notices

When a draft is ready, and when one is sent, a one-line notice goes to the
team's devices ("Asha: Your shift handover ho-... is drafted ..."). It holds no
facts: the note itself is read with `/handover show`, which checks who asks.

Every step is in the audit log as `handover` (`drafted`, `edited`,
`send_requested`, `sent`, `send_refused`).

On start, only shifts that ended in the last hour are drafted, so a restart
does not draft a month of old shifts. Drafts live in `.vigyl/handovers/`.
