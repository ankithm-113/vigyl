# Team analytics

`vigyl analytics` and the **Analytics** section of the dashboard's Team usage
page report how this server has been doing, computed on this machine from
what it already keeps: the audit log (`.vigyl/audit`, [AUDIT.md](AUDIT.md))
and the incidents (`.vigyl/incidents`, [INCIDENTS.md](INCIDENTS.md)). Nothing
is sent anywhere.

```
vigyl analytics              # the last 30 days
vigyl analytics --days 7
vigyl analytics --json       # the same numbers as JSON (labels, never raw owner keys)
```

## The metrics

| Metric | From | Definition |
|---|---|---|
| MTTR | incidents | `startedAt` to `resolvedAt`, for incidents resolved in the window. Median and p90. |
| Self-heal success | audit `command_run` | Runs with more than one attempt (a patch was written and the command re-run): `completed` is healed, `failed` gave up. Healed / both. |
| Approval latency | audit `approval_requested` and its decision | Requested to `approval_granted` or `approval_denied`. Median and p90, and per channel (Telegram, Slack, app, dashboard, ...) when the owner key shows it. Claims that failed (expired, unknown id) are not decisions. |
| Top failing services | incidents | Incidents per `service` opened in the window, and the alerts captured on them (a `Service down: <name>` alert counts for that name). Each alert counts once. |
| Per person | audit | Counts only: requests, commands run, approvals requested, approved, denied. |

Median is the middle value (the mean of the two middle values for an even
count); p90 is the nearest-rank value at position ceil(0.9 x n).

Approvals are paired by a short one-way reference (`detail.approvalRef`) that
the daemon writes on the request and on its decision (since session replay and
analytics were added). Older entries without one are paired with the next decision by the same person on the
same target.

## Honesty rules

- **Every metric says how many data points it used.** With fewer than 5 it
  shows `not enough data (N data points; 5 needed)` and no number.
- **No invented numbers.** There is no "cost saved" or "time saved" unless you
  set one assumption yourself:

  ```jsonc
  "analytics": { "minutes_per_heal": 15 }
  ```

  Then, and only then, a line appears: *Estimated time saved (an assumption,
  not a measurement): N successful heals x 15 min each (analytics.minutes_per_heal,
  your setting) = ...*. The default, `0`, hides it everywhere.

## On the dashboard

The Team usage page (Enterprise; the machine owner and `saml.admin_emails`)
now fills its **Needed approval / Approved / Denied** columns per sender from
the audit log, and adds the Analytics section below the table. Owner keys are
never shown whole: rows read "Telegram chat 123", a device name, an email.

## Limits

- Self-heal events, approvals and command runs come from the audit log, so the
  window cannot reach further back than `audit.retention_days`.
- Alerts are counted only when they were captured on an open incident; an
  alert with no incident open is not on disk.
- One server's data. Each server in a cluster reports its own.
