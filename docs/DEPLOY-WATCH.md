# Deploy watch

After a deploy succeeds, Vigyl can watch health for a few minutes and, if it gets
worse, ask you whether to roll back. It never rolls back on its own: a rollback
is a deploy too, so it is a proposal you approve.

Off by default.

```json
{
  "deploy_watch": {
    "enabled": true,
    "minutes": 5,
    "ratio": 3,
    "interval_seconds": 30,
    "error_rate": { "source": "prometheus", "query": "sum(rate(http_errors_total[5m])) / sum(rate(http_requests_total[5m]))" }
  }
}
```

## What counts as a deploy

- A shell command the supervisor classified as a deploy, or one that plainly is
  (`kubectl apply`, `helm upgrade`, `vercel --prod`, `railway up`, `fly deploy`,
  `npm run deploy` ...), that finished with exit code 0.
- A successful `vercel_redeploy`, `railway_deploy`, `argocd_sync`,
  `helm_upgrade` or `k8s_apply`.

A deploy during a watch replaces it.

## What it watches

Readings are taken every `interval_seconds`. The last five readings from before
the deploy are the baseline.

| Source | Needs | A regression is |
|---|---|---|
| Error rate | `error_rate`: a Prometheus (`prom_query`) or Datadog (`datadog_query_metrics`) query, through that MCP server | at least `ratio` times the pre-deploy average (a baseline under 0.01 counts as 0.01) |
| Service probes | `monitor.services` | a service that was up before the deploy fails 2 checks in a row |
| Probe latency | `monitor.services` | at least `ratio` times its pre-deploy average, 2 checks in a row (baselines under 20 ms are not compared) |

Both sources are optional; with neither, there is nothing to watch. The error
rate query is read only if its tool is read-only. If Vigyl had no reading from
before the deploy (it had just started), the first reading after it is the
baseline. A watch that reaches `minutes` without a regression ends, and that
deploy is remembered as the last good one.

## The notification

One per deploy, titled "Deploy regression detected", ending "Roll back?":

- the app gets an alert;
- your private Telegram chats get the proposed rollback with Approve and Deny
  buttons (or, when there is nothing to approve, the chats that sent
  `/monitor on` get the text);
- Slack's notify channel gets the text.

## The proposed rollback

| Deploy | Rollback proposed |
|---|---|
| `helm_upgrade`, or a `helm upgrade <release>` command | `helm_rollback` to the previous revision |
| `argocd_sync` | `argocd_rollback` to the previous history id (read with `argocd_app_history`) |
| `vercel_redeploy` | `vercel_redeploy` of the last deployment that passed its watch; if there is none, a hint to use Vercel's Instant Rollback |
| `k8s_apply` of a Deployment | `k8s_rollout_undo` when the Kubernetes server offers it; otherwise the `kubectl rollout undo` command to run |
| `railway_deploy` | a hint: `railway_deploy` can only deploy the latest, so roll back in Railway |
| any other command | a hint to roll back the way you deployed |

Approving runs that one tool call through the normal approval path, exactly as
shown. The approval has no owner, so any of your authorized Telegram chats or
paired devices may answer; an API key never can. Unanswered, it expires after
`hitl.timeout_seconds` and nothing happens.
