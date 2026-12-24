# Canary and blue-green helper

`/canary start <service> 10,25,50,100` walks a gradual rollout one step at a
time. Vigyl proposes each step, a person taps it, Vigyl applies it and watches
the error rate, then proposes the next step or a roll back. **Nothing is ever
promoted on a timer or on the model's word**; a roll back is a proposal too.

| Decision | Risk | Where it can be approved |
|---|---|---|
| An intermediate step (10%, 25%, 50%) | write | any chat or the app |
| The final 100% promote | destructive | the Vigyl app only |
| A roll back | write | any chat or the app |

A roll back is `write` on purpose: it sends traffic back to the version that
served all of it minutes ago, and it must be quick to reach.

## Modes

Chosen at start, or with `--mode`:

| Mode | When | A step | The final promote | A roll back |
|---|---|---|---|---|
| `argo` | Argo Rollouts is installed and a Rollout named `<service>` exists | `k8s_argo_promote` (resume to the Rollout's next `setWeight` step) | `k8s_argo_promote_full` | `k8s_argo_abort` |
| `k8s` | two Deployments, `<service>` and `<service>-canary`, behind one Service whose selector matches both | `k8s_scale` both, so the canary has about that share of the pods (the total stays the same) | canary to all pods, stable to 0 | stable back to all pods, canary to 0 |
| `manual` | neither | the tap means "I changed it; start watching" | the same | the same |

In `argo` mode the Rollout's own steps set the weights; Vigyl's step list is
where it stops to watch and ask. The Argo patches are the ones the `kubectl
argo rollouts` plugin sends; check them on your cluster once.

In `k8s` mode the up-scale runs before the down-scale, so the service never
has fewer pods than it started with.

## The watch

After each step Vigyl reads the deploy watch's health sources (the
Prometheus or Datadog error rate from `deploy_watch.error_rate`, and the
service probes in `monitor.services`) every `interval_seconds` for
`watch_minutes`. A regression is the error rate at `ratio` times the
reading taken before the canary started (a floor of 0.01 keeps a zero
baseline sane), or a probe that was up failing twice in a row. A regression
ends the watch early with a roll back proposal; a clean watch ends with the
next step's proposal. With no health source configured the watch measures
nothing and says so.

A promote inside a deploy freeze is refused (see
[DEPLOY-FREEZE.md](DEPLOY-FREEZE.md)); `/canary resume` asks again later.

## Commands

| Send | What happens |
|---|---|
| `/canary start <service> <steps> [--mode argo|k8s|manual] [--namespace <ns>]` | Detects the mode, reads the baseline, proposes the first step. |
| `/canary status` | Where it stands and the last steps. |
| `/canary abort` | A roll back proposal. |
| `/canary resume` | Asks again for the next step (after a refusal or an expired approval). |

One canary runs at a time. Every step, regression, roll back and the end are
in the audit log (`type: dev_workflow`, `detail.feature: canary`).

```json
{
  "dev_workflow": { "canary": { "watch_minutes": 10, "interval_seconds": 60, "ratio": 2 } }
}
```
