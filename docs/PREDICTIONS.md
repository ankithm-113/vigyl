# Predictive prevention

When an incident opens, Vigyl keeps the signals of that moment. Later, it compares the current
signals with those snapshots, and when the pattern matches enough past incidents it warns you:

```
This pattern preceded 2 outages (inc-20261115-bbbbbb, inc-20261101-aaaaaa).
Signals: memory_growth_pct 25 (above 10), p95_growth_pct 50 (above 25).
Confidence 50%. A warning only; nothing was changed. Runbook that may fit: memory-leak.
```

It is a warning only: an info notice, never a page, never an action, never an incident.

## The signals

| Signal | Abnormal when |
|---|---|
| `memory_growth_pct` (last 4 hours) | 10 or more |
| `memory_percent` | 90 or more |
| `p95_growth_pct` (worst service, last 4 hours) | 25 or more |
| `disk_percent` (fullest disk) | 85 or more |
| `disk_days_to_full` (soonest) | 7 or fewer |
| `queue_growth_pct` | 50 or more |

A past incident matches when the set of its abnormal signals and the set abnormal now overlap by
at least 60% (Jaccard). The warning names every signal it used, with its value and threshold,
and every incident it matched. The confidence grows with the number of matches and how close they
are, and stops at 95%: a pattern is never certain. A runbook whose triggers match the signals and
the incidents' titles is suggested by name.

Snapshots are kept in `.vigyl/incident-signals.json` (the last 500), one per incident. The same
warning is given at most once a day.

## Configuration

Off by default:

```json
{ "autonomy": { "predictions": { "enabled": true, "min_matches": 2 } } }
```
