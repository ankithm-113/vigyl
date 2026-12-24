# Schedules

Run a Vigyl request on a schedule, written in plain words:

```
/schedule every weekday at 8am summarize overnight errors
```

Vigyl reads the text with your configured model and shows what it understood
before anything is saved:

```
Schedule this? 0 8 * * 1-5 Asia/Kolkata: overnight errors (first run Mon 2026-12-28 08:00 Asia/Kolkata)
[Approve] [Deny]
```

Approve saves it. Deny, or letting the approval expire, saves nothing.

## The rule: nothing destructive, ever

A scheduled job can never run a destructive action. It is checked twice:

1. **When it is defined.** The request must be a plain request (not a slash
   command such as `/runbook` or `/agent`), and one that reads as destructive is
   refused and never saved: delete, remove, drop, kill, wipe, purge, prune,
   clean up, reset, roll back and similar words, anything the command blocklist
   refuses, and anything the model itself calls destructive. The model's view
   can only make the check stricter, never looser. This is conservative on
   purpose: "clean up the logs" is refused.
2. **When it runs.** The same check again (a file edited by hand gets no pass),
   then the request goes through the daemon as the person who created it, with
   the same gates as a typed request plus stricter ones for unattended work:
   - anything the daemon parses as destructive is refused and reported;
   - anything that is not read-only (by the runbook shell classifier, or a tool
     that is not read-only) asks the creator first, even where a typed request
     would not;
   - only read-only commands run without a person.

A write that needs approval is sent to the creator with Approve / Deny buttons
and waits in the normal approval store. If nobody answers before it expires
(`hitl.timeout_seconds`), the run is marked **expired** and nothing ran.

Every schedule is stored with `riskCeiling: "write"`.

## Commands

| Where | Command |
|---|---|
| Telegram | `/schedule <when> <what>`, `/schedules`, `/schedule delete <id>` |
| CLI | `vigyl schedule list` |
| CLI | `vigyl schedule add --cron "0 8 * * 1-5" [--tz Asia/Kolkata] [--owner <chat id>] "summarize overnight errors"` |
| CLI | `vigyl schedule delete <id>` |

`vigyl schedule add` takes an exact cron, so no model is involved; the request is
checked the same way. Without `--owner`, any authorized private chat may answer
its approvals. Only the creator (or the CLI) can delete a schedule.

## Cron

Five fields: `minute hour day-of-month month day-of-week`.

- `*`, numbers, ranges `1-5`, lists `1,15`, steps `*/15` and `5/20`
- month names `jan`-`dec`, day names `sun`-`sat`; `0` and `7` are both Sunday
- `L` in the day-of-month field is the last day of the month
- with both day fields restricted, either one matching is enough (as in Vixie cron)
- a `31` only runs in months that have a 31st

Times are worked out in the schedule's IANA time zone. Daylight saving:

- a time that happens twice (the autumn fall-back hour) runs **once**, at the first;
- a time that does not exist that day (the spring-forward gap) runs once at the
  same clock reading after the jump: 02:30 runs at 03:30.

The time zone comes from the text ("8am in Berlin"), else `schedules.timezone`,
else this machine's zone.

## Missed runs

When the daemon was down at a scheduled time, it runs that schedule at most once
when it starts again, and only if the missed time is within the grace window
(`schedules.grace_minutes`, default 10). Older missed times are skipped and
logged, and the audit log records the skip.

## Storage and audit

`.vigyl/schedules.json` (0600) holds each schedule: id, cron, time zone, intent,
request, `createdBy`, the owner it runs as, `riskCeiling`, and its last run.
The running daemon reads it on every tick (`schedules.tick_seconds`, default 30),
so `vigyl schedule add` takes effect without a restart.

Every add, refusal, run, skip and expiry is an audit entry of type `schedule`
(`vigyl audit`), with `detail.event` saying which.

## Settings

See [CONFIGURATION.md](CONFIGURATION.md): `schedules.enabled`, `timezone`,
`grace_minutes`, `tick_seconds`.
