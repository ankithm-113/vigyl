# Background investigators

Investigators look for problems that build slowly and that no threshold alert catches, and open
a **low-priority note** with the evidence. They never page anyone and never act.

| Signal | From | Found when |
|---|---|---|
| memory | the health history (every 30 minutes) | hourly memory averages rise for `memory_min_hours` hours without a drop, by at least `memory_min_growth_pct` |
| latency | the uptime history | a service's hourly p95 rises for `latency_min_hours` hours without a drop, by at least `latency_min_growth_pct` |
| disk | the capacity forecasts | a disk is forecast to fill within `disk_warn_days` days |
| queue | a queue-depth series, when one is supplied | it keeps growing for 6 readings, by 50% or more |

The queue investigator reads a series handed to it; the daemon does not yet feed it from
Prometheus templates, so it is idle unless wired.

## What a note is

An incident with severity **SEV4**, opened by `investigator` and moved straight to
**monitoring**, with the evidence as its note:

```
Background investigator (memory): Memory has grown for 4 hours without a drop
- memory 61.2% at 2026-12-01T02:00:00.000Z, 74.9% at 2026-12-01T06:00:00.000Z (+22.4%)
- hourly averages: 61.2, 64, 67.5, 71.3, 74.9
Low priority: nothing was paged and nothing was changed.
```

What an investigator may do is fixed by what it is given: series to read and one function that
opens a note. It has no tool, command, alert or pager to reach.

## Rate limit

One note per signal (per resource: `memory`, `latency:api`, `disk:/`) per day, kept in
`.vigyl/investigators.json`. A note that could not be opened is tried again on the next pass.

## Configuration

Off by default:

```json
{
  "autonomy": {
    "investigators": {
      "enabled": true,
      "interval_minutes": 60,
      "memory_min_hours": 4,
      "memory_min_growth_pct": 10,
      "latency_min_hours": 4,
      "latency_min_growth_pct": 25,
      "disk_warn_days": 14
    }
  }
}
```
