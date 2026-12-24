# SLOs and error budgets

Define targets like 99.9% availability, see how much of the error budget is
left and how fast it is burning, and get a warning on deploys when it is low.

## Defining SLOs

`.vigyl/slos.json` in the workspace:

```json
{
  "slos": [
    { "service": "api", "objective": 99.9, "window": "30d", "sli": { "source": "uptime" } },
    {
      "service": "web",
      "objective": 99.5,
      "window": "28d",
      "sli": {
        "source": "prometheus",
        "good_query": "sum(increase(http_requests_ok_total[$window]))",
        "total_query": "sum(increase(http_requests_total[$window]))"
      }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `service` | the name; for `uptime`, one of `monitor.services` |
| `objective` | the target percentage, above 0 and below 100 |
| `window` | `1h` to `90d` (`30d` by default) |
| `sli.source: uptime` | Vigyl's own probes of that service, one sample every `slo.sample_seconds` |
| `sli.source: prometheus` | `good_query / total_query`, read-only through `prom_query`; `$window` becomes `1h`, `6h` and the window |

Uptime samples are kept in `.vigyl/slo/<service>.jsonl` (0600) for one window.

## The numbers

For an objective of O%:

```
budget            = 1 - O/100                  (the share allowed to be bad)
bad(w)            = bad samples / samples in w, or 1 - good/total
burn rate(w)      = bad(w) / budget            (1 = spending exactly on pace)
budget remaining  = 1 - bad(window) / budget   (0 or less is exhausted)
```

Burn rates are shown over 1 hour and 6 hours. A 1h burn rate of 14.4 or more is
a **fast** burn (2% of a 30-day budget in an hour); a 6h burn rate of 6 or more
a **slow** burn (5% in six hours). Without data a number is "unknown", never 0.

```
vigyl slo            from the terminal (--json for JSON)
/slo                 from any channel (evaluates now, Prometheus SLIs included)
```

`vigyl slo` works out uptime SLIs itself; a Prometheus SLI needs the running
daemon's MCP hub, so the terminal shows the daemon's last reading with its time.

## Deploys

```json
{
  "slo": { "low_budget_percent": 25, "block_when_exhausted": false, "sample_seconds": 60 }
}
```

When any SLO has less than `low_budget_percent` of its budget left, every
deploy (the commands and tools deploy watch recognises: `kubectl apply`, `helm
upgrade`, `vercel_redeploy`, `argocd_sync` ...) gets an approval reason:
"error budget low: api has 12.0% of its 30d budget left (below 25%); consider
slowing risky releases". A deploy that would have run on its own now asks.

It never refuses a deploy on its own. Only with `block_when_exhausted: true`,
and only while a budget is at or below zero, is a deploy refused ("Deploys are
paused: the error budget is exhausted for api").

The daemon evaluates the SLOs at most every 5 minutes and on every `/slo`;
deploys use the latest evaluation. A deploy-freeze calendar, when one is built,
is meant to call the same check (`deployBudgetCheck` in slo.ts).
