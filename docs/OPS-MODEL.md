# An ops-tuned small model (plan)

Feature 177 is **deferred** (correction X-13): training a model needs a
consented dataset and GPUs, which a build day does not have. What ships now is
the plan below and a config slot, so an operator who downloads such a model can
point Vigyl at it today. There is no training code in Vigyl and no data
collection of any kind.

## The slot: llm.ops_model

```json
"llm": {
  "ops_model": { "base_url": "http://127.0.0.1:11434/v1", "model": "your-ops-model" },
  "routing": { "cost": { "enabled": true } }
}
```

| Field | Default | Notes |
|---|---|---|
| `llm.ops_model.base_url` | none | an OpenAI-compatible server: https, or http only to 127.0.0.1, localhost or [::1] |
| `llm.ops_model.model` | none | the model name the server knows |
| `llm.ops_model.api_key_env` | none | the `.env` variable holding its key, if it needs one; a key in the config file is refused |
| `llm.ops_model.schema_mode` | `auto` | as for `openai_compatible` ([LOCAL-MODELS.md](LOCAL-MODELS.md)) |

It is the `openai_compatible` provider pointed at whatever model you serve.
Where it is used:

- **Cost routing**: with `llm.routing.cost.enabled` and no `cheap`, the easy
  read-only tasks go to the ops model first, falling back to the agent's own
  model on a parse failure or low confidence.
- **Measuring it**: `vigyl models test ops_model` runs the scenario suite
  against it.
- **Offline mode**: with `llm.offline`, an ops model that is not on this machine
  is refused at load.

It is never used for a decision (a command, a patch, a tool call, a second
opinion, a confidence score), and its answers pass the same validation and the
same approval gates as any model's.

## The plan, if the model is built

1. **Data: public or consented only.** Public sources with licences that allow
   it (open-source project logs and issue trackers, public postmortems, man
   pages and docs), plus data from operators who explicitly opt in, after
   anonymisation (the data mask, then a manual review of a sample). **Never
   customer data** without that explicit, written opt-in, and never data a
   Vigyl install sends anywhere: Vigyl does not collect any.
2. **Tasks.** Only the easy, read-only ones: summarising logs, explaining a
   failure, drafting a status update. Not command parsing.
3. **Base.** A small open-weight model (1-4B) with a licence that permits
   fine-tuning and redistribution.
4. **Evaluation before release.** `vigyl models test ops_model` on the scenario
   suite, plus a held-out set of public incidents, compared with
   `docs/scenarios-baseline.json`. Published with the model.
5. **Distribution.** An optional download (a GGUF file for llama.cpp or an
   Ollama model), never bundled with npm packages and never fetched
   automatically. The operator downloads it, serves it and sets
   `llm.ops_model`.

## What Vigyl will not do

- Collect logs, prompts or answers from installs for training.
- Download a model on its own.
- Use an ops model for anything that decides an action.
