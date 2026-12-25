# Model cost and latency, per agent and feature

```
vigyl llm usage
vigyl llm usage --json
```

Every model call is counted by **agent** (supervisor, reviewer, analyzer,
investigate, default) and **feature** (the request's schema name:
`parsed_command`, `confidence`, `patch_proposal`, `second_opinion`,
`investigation_hypotheses`, `log_query`, `log_analysis`, ...), with:

- calls and failed calls,
- tokens (and the input/output split when the vendor reports it),
- an estimated cost,
- p50 and p95 latency (nearest rank over the newest 200 calls per row).

It shows the totals by agent, by feature, and by agent + feature + model,
then the **most costly action** this month. The same report is on the local
dashboard at `/llm` (the operator's token session).

The data is in `<workspace>/.vigyl/llm-usage.json` (0600), per calendar month
(UTC). A/B calls ([MODEL-ROUTING.md](MODEL-ROUTING.md)) are kept in rows of
their own, marked with their variant, so the two models can be compared.

## The cost is an estimate

Tokens times a price per million tokens, priced like `vigyl llm spend`
([LLM-BUDGET.md](LLM-BUDGET.md)): built-in list prices that go stale, input
and output at one blended rate, local models at zero, and
`llm.budget.prices` overrides per model.

## Suggestions

For a **low-risk feature** (read-only text for a person: an explanation, a
summary, a draft, an investigation's hypotheses, a log analysis, a status
update) that ran at least 20 times this month, the report names the cheapest
model **already configured** here whose estimated price is at most half the
one in use. It never suggests a model for a feature that decides a command, a
patch, a tool call, an approval or a schedule, and it changes nothing by
itself: try the candidate with `llm.routing.ab` first, then run
`vigyl scenarios compare` ([SCENARIOS.md](SCENARIOS.md)).
