# Customer-impact estimator

How many requests failed during an incident? `/impact <incident id>` estimates
it from your metrics, says how sure it is, and shows its working.

```json
{
  "impact": {
    "source": "prometheus",
    "error_rate_query": "sum(rate(http_requests_total{code=~'5..'}[1m])) / sum(rate(http_requests_total[1m]))",
    "error_rate_unit": "fraction",
    "traffic_query": "sum(rate(http_requests_total[1m]))",
    "users_query": "sum(active_sessions)",
    "step_seconds": 60
  }
}
```

(Write the PromQL label quotes your Prometheus accepts; double quotes need
escaping inside JSON.)

| Key | Default | Meaning |
|---|---|---|
| `source` | | `prometheus` (prom_query_range) or `datadog` (datadog_query_metrics) |
| `error_rate_query` | | the share of requests failing |
| `error_rate_unit` | `fraction` | `fraction` (0-1) or `percent` (0-100) |
| `traffic_query` | | requests per second |
| `users_query` | none | active users at a moment (optional) |
| `step_seconds` | `60` | the step asked of a Prometheus range query |

## The estimate

For the incident's window (opened to resolved, or now; at most the last 7
days):

```
affected requests = sum over t of error_rate(t) x traffic(t) x step_seconds
```

Each error-rate point is paired with the traffic point at the same time
(within half a step). With `users_query`, it also gives the peak of
`error_rate(t) x active_users(t)`: the most users seeing errors at one moment,
which is not a count of distinct users.

## Confidence

- **high**: both series exist and are complete over the window (a point for at
  least 90% of the steps, no gap longer than two steps) and every error-rate
  point has a traffic point.
- **low**: anything less; the answer lists each gap.
- **not enough data**: a series is missing, empty, never lines up in time, or
  no metrics are configured. No number is given.

The answer always shows the formula, the step and the paired data points (the
first 30).

## Safety

The queries go through the MCP hub and only as read-only calls: a tool the
approval gate would ask about is never called from here. Nothing is written.
