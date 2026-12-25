# Rolling out a model or prompt version

`/rollout` moves the traffic of one LiteLLM model group to a new deployment,
one step at a time: a new model, or the same model with a new prompt behind
its own deployment. It is the canary helper ([CANARY.md](CANARY.md)) for
models: every step is a tap, and Vigyl never promotes on its own.

```
/rollout start chat chat-v2 10,25,50,100
/rollout status
/rollout abort
/rollout resume
/llmapps
```

## Before you start

1. Add the new deployment to the model group in LiteLLM with **weight 0**,
   so it takes no traffic yet. `aigateway_models {"model_group":"chat"}`
   lists the deployment ids.
2. Connect the aigateway MCP server ([AI-GATEWAY.md](AI-GATEWAY.md)).
3. Turn on `llm_apps` ([LLM-APP-MONITORING.md](LLM-APP-MONITORING.md)) so
   Vigyl can compare the two versions. Without it every step says it was
   not measured.

## What happens

- At start Vigyl reads every deployment's weight in the group and keeps them.
  That is what a roll back restores.
- Each step is an approval. Step N sets the new deployment's weight to N and
  shares the rest among the old deployments as they were shared before
  (weights 3 and 1 at a 20% step become 60 and 20). The final 100% step is
  destructive: approve it in the Vigyl app.
- After each step Vigyl watches for `watch_minutes` (default 30). It compares
  the new model with the old one **over the same window**: cost per request,
  error rate and quality score. A regression proposes a roll back at once:
  - the new model costs `max_cost_ratio` (1.5) times the old one per request,
  - or fails `max_error_ratio` (2) times as often (the old rate floored at 1%),
  - or its quality score is more than `max_quality_drop` (0.1) lower.
  Fewer than `min_requests` (20) calls to the new model in a watch is "not
  enough to judge", and the proposal says so.
- When the watch ends, Vigyl proposes the next step and waits. Nothing moves
  until someone taps.
- A roll back is one approval and writes back the weights read at start.
- A promote is refused during a deploy freeze unless an admin approved an
  override; a roll back never is.

Model names are matched against the app spans: by default the deployment's
model (`openai/gpt-x`) and its last part (`gpt-x`). If your spans name it
differently, add `--model <name>` and `--baseline-model <name>`.

## Feature flags and other gateways

Vigyl's feature-flag servers turn flags on and off; they have no percentages.
With `--mode manual`, each step says what to set ("send 25% to chat-v2") and
the tap means "done, start watching". The comparison and the proposals are
the same.

Settings: `model_rollout` in [CONFIGURATION.md](CONFIGURATION.md#ai-operations-part-3).
The prompt-regression runbook walks through a roll back.
