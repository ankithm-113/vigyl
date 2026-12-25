# Model routing, fallback and A/B tests

## Fallback lists

An agent's model can be a list, tried in order:

```json
{
  "llm": {
    "agents": {
      "supervisor": ["anthropic:claude-sonnet-4-5", "openai:gpt-4o-mini", "ollama:llama3.1"],
      "investigate": "openai:gpt-4o-mini"
    }
  }
}
```

The first entry is the agent's model (everything that showed one model,
`vigyl doctor` included, shows it). The next is tried only when a call fails
for a reason that is the **provider's**: a timeout, a connection failure, a
rate limit, an API error or a rejected key. Never:

- on `invalid_output`: the model answered twice and the answer did not
  validate. That can be unsafe output; another model is not asked to try
  until one gets through.
- on `budget` or `offline`: those are your rules (llm.budget, llm.offline).
- on a refusal: that is an answer.

At most 4 entries per agent. An entry that cannot be used (its block is
missing) is skipped with a warning at start-up. Each entry is counted, capped
and observed on its own (llm.budget, `vigyl llm usage`, telemetry).

## Sensitive requests stay on this machine

```json
{ "llm": { "routing": { "sensitive": "local_only" } } }
```

A request whose text the data mask would change (an email, a card number, a
JWT, a phone number or IP when those are on, your own mask rules; see
[DATA-MASKING.md](DATA-MASKING.md)) goes only to the agent's local models
(Ollama, LM Studio or an OpenAI-compatible server on 127.0.0.1). With
`local_only` and no local model in the agent's list, the request is refused.
`prefer_local` tries the local ones first, then the rest. `off` (the default)
changes nothing. `llm.offline` still refuses every non-local model outright.

## A/B tests

```json
{
  "llm": {
    "routing": {
      "ab": [{ "agent": "analyzer", "candidate": "openai:gpt-4.1-nano", "percent": 10, "features": ["log_analysis"] }]
    }
  }
}
```

`percent` (0 to 50) of the agent's eligible calls go to `candidate`. Results
are recorded in the per-agent usage rows marked `ab:<candidate>`
([LLM-USAGE.md](LLM-USAGE.md)) and in the trace records, so the two models'
cost, latency and errors can be compared.

Only **low-risk features** are eligible: read-only text for a person
(`command_explanation`, `handover_summary`, `postmortem_draft`,
`investigation_hypotheses`, `log_analysis`, `release_notes_polish`,
`status_update`). A request that decides a command (`parsed_command`), a patch
(`patch_proposal`), a tool call (`tool_choice`, `agent_step`), a second
opinion, a confidence score or a schedule **always uses the primary model**:
those are the destructive decisions. `features` narrows the list further. A
failing candidate falls back to the agent's list like any provider error.

Before switching an agent to a new model for good, run
`vigyl scenarios compare` ([SCENARIOS.md](SCENARIOS.md)).
