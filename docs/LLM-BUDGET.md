# LLM spend caps

Vigyl counts what its model calls cost and can cap it per month, with a warning first and a safe fallback to a
local model when the cap is hit.

## What is counted

Every model call the daemon makes (supervisor, analyzer, investigator, reviewer and the default model) is counted
per agent, per calendar month (UTC), in `<workspace>/.vigyl/llm-spend.json` (0600):

```
estimated cost = tokens the provider reported x price per million tokens
```

These are **estimates**. Providers report one token total, so input and output are priced alike at a blended
rate; the built-in rates are list prices that go stale; a model with no listed price is counted at a high
USD 10 per million so a cap is never undercounted. Local models (Ollama, LM Studio) count as zero. Override any
model's rate with `llm.budget.prices`. The provider's own bill is the truth.

Each server counts its own calls; a team's total is the sum of its servers' reports.

## The budget

```json
"llm": {
  "budget": {
    "monthly_usd": 25,
    "warn_at": 0.8,
    "on_cap": "local",
    "local": "ollama:llama3.1:8b",
    "prices": { "gpt-4o-mini": 0.3 }
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `monthly_usd` | required | the cap, estimated USD per calendar month |
| `warn_at` | `0.8` | one alert when spend reaches this share of the cap |
| `on_cap` | `"stop"` | `"local"`: switch to the local model; `"stop"`: refuse model calls |
| `local` | the `ollama` block | `"ollama:<model>"` or `"lmstudio:<model>"`, used once the cap is reached |
| `prices` | built-in estimates | USD per million tokens, by exact model name |

## At the warning and at the cap

- At `warn_at`: **one** alert for the month ("LLM spend warning").
- At the cap: one alert ("LLM budget reached"). From then on:
  - `on_cap: "local"` with a local model that answers (a quick check of its URL): calls go to it.
  - `on_cap: "local"` and the local model does not answer, or none is configured: calls are refused.
  - `on_cap: "stop"`: calls are refused.
- A refused call says so plainly: the budget is used up, raise `llm.budget.monthly_usd` or wait for next month.

Spend never grows silently: the call that crosses the cap runs (its cost is known only afterwards), and nothing
after it goes to the paid model. A new month starts at zero with fresh alerts.

## vigyl llm spend

```
$ vigyl llm spend
LLM spend for 2026-12 (estimates: tokens x a price per million tokens):
  Total: USD 3.10 of USD 25.00 (12%), 812000 tokens
  supervisor: USD 2.40, 600000 tokens, 140 calls
  analyzer: USD 0.70, 212000 tokens, 30 calls
At the cap: switch to the local model (llm.budget.local). Warning at 80%.
```

`--json` prints the same as JSON. It reads the file only; no model is called.
