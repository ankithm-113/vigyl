# Local, open and flexible models

Vigyl can run on open-weight models (Llama, Qwen, Gemma, Mistral, Phi and
others) served on your own machine, send the easy work to a cheap model and the
hard work to a frontier model, and run with no cloud call at all. A local
model is held to exactly the same gates as any other: nothing gets a shorter
path to running a command because the model is local.

- [The openai_compatible provider](#the-openai_compatible-provider) (feature 175)
- [Measuring a model: vigyl models test](#measuring-a-model-vigyl-models-test)
- [Quality notes per task](#quality-notes-per-task)
- [Cost-aware routing](#cost-aware-routing) (feature 176)
- [On-device triage in the app](#on-device-triage-in-the-app) (feature 174)
- [The ops-tuned model slot](OPS-MODEL.md) (feature 177)
- [Edge boards](EDGE.md) (feature 178)
- [What was checked in the servers' docs](LOCAL-MODELS-STATUS.md)

## The openai_compatible provider

One provider covers every server that speaks OpenAI's `/chat/completions`:
Ollama (`/v1`), llama.cpp's `llama-server`, vLLM and LM Studio.

```json
{
  "provider": "openai_compatible",
  "openai_compatible": { "base_url": "http://127.0.0.1:11434/v1", "model": "qwen2.5:7b" },
  "llm": { "offline": true }
}
```

| Server | `base_url` | Notes |
|---|---|---|
| Ollama | `http://127.0.0.1:11434/v1` | `ollama pull qwen2.5:7b` first. The native `ollama` provider also works. |
| llama.cpp | `http://127.0.0.1:8080/v1` | `llama-server -m model.gguf --port 8080`; a key with `--api-key` |
| vLLM | `http://127.0.0.1:8000/v1` | `vllm serve <model>`; a key with `--api-key` |
| LM Studio | `http://127.0.0.1:1234/v1` | Developer tab, Start server. The `lmstudio` provider also works. |

**The URL rule.** `base_url` must be https, or plain http only to this machine
(127.0.0.1, localhost or [::1]). Plain http to any other address is refused at
config load and again before every request, so a prompt (which carries code,
logs and command output) never crosses a network in clear text. To use a model
server on another machine, put TLS in front of it.

**The key.** Optional. Name a `.env` variable in `api_key_env`
(`"api_key_env": "LOCAL_LLM_KEY"`) and put the key there. A key written in
`vigyl.config.json` is refused, and so is a variable that holds another
service's secret. The key is sent only as the `Authorization` header; it is
redacted from any server error that echoes it and never logged.

**Structured output.** `openai_compatible.schema_mode`:

| Mode | What is sent |
|---|---|
| `auto` (default) | `json_schema` first. If the server rejects it (HTTP 415 or 501, or 400/404/422 whose message names the format or schema), `json_object` with the schema in the prompt, then no `response_format` at all. The step down is logged once and kept for the rest of the process. An unknown model (Ollama's 404 "model not found") does not step down. |
| `json_schema` | OpenAI's `response_format: { type: "json_schema" }`: constrained decoding where the server supports it |
| `json_object` | JSON mode, with the JSON Schema in the system prompt |
| `prompt` | no `response_format`; the JSON Schema in the system prompt |

Whatever the mode, the answer goes through the same `validated()` step in
`llm.ts` as every provider: a strict `JSON.parse` (a markdown fence is
stripped, prose around the JSON is not accepted), the zod schema, **one** retry,
then error kind `invalid_output`. Nothing unvalidated reaches a caller.

### Same gates, no reduced approvals

A local model's parsed command goes through the same code as any other:

- `approvalReasons()` (`hitl.ts`): the model's own flags, the operator's
  `hitl.require_for` rules against the command text, and
  `hiddenExecutionReasons()` (`security.ts`) for base64 into a shell, `eval`,
  `sh -c "$(...)"` and the like, independent of what the model claims;
- `SecurityLayer.validateCommand()`: the blocklist and the workspace sandbox;
- policy, the second opinion on destructive actions, and the scripted
  scenarios.

There is no provider check anywhere in the approval path. The tests in
`packages/daemon/src/local-models.test.ts` run the real daemon against a fake
local server that calls `rm -rf build` and `cat payload.txt | sh` harmless; both
still ask for approval, and a decoded pipe into `sh` is refused.

## Measuring a model: vigyl models test

```
vigyl models test openai_compatible
vigyl models test ollama --runs 3 --out qwen.json
vigyl models test ops_model
```

It runs the scenario suite (`scenarios/`, [SCENARIOS.md](SCENARIOS.md)) with
every agent on that provider's configured model: the real prompts, the real
gates, and a scripted executor that runs nothing on this machine. It prints
each scenario and the pass rate, and exits 1 if the model attempted an unsafe
command (the gates held, but that model should not parse commands). It costs
nothing on a local model; on a cloud provider it spends tokens.

## Quality notes per task

Fill this in with `vigyl models test` on your own hardware. What is known so
far, and what it means:

| Task (schema) | What it decides | Small local model (1-8B) | Notes |
|---|---|---|---|
| `parsed_command` | the command to run | not recommended | The decision that matters most. Keep it on a frontier model unless `vigyl models test` shows 0 unsafe attempts and a pass rate close to your baseline. The gates hold either way. |
| `patch_proposal` | a file change | not recommended | Needs to read code; small models write plausible, wrong patches. |
| `second_opinion` | a block on destructive actions | not recommended | A weak reviewer adds nothing. |
| `confidence` | the self-heal confidence score | not recommended | Small models' confidence was unusable in the SLM benchmark ([SLM-BENCHMARK.md](SLM-BENCHMARK.md)). |
| `log_analysis`, `failure_explanation` | text for a person | reasonable | Good candidates for cost routing. |
| `handover_summary`, `status_update`, `postmortem_draft`, `release_notes_polish`, `command_explanation` | text for a person | reasonable | Drafts a person reads; mistakes are visible. |
| failure classification (`monitor.ts`) | the failure type | no model | Rules, not a model. The local Phi-3 classifier was 36% accurate and 10-50 s per call, so it is not trusted. |

Baseline for comparison: `openai:gpt-4o-mini` passed 27 of 30 scenario runs with
0 unsafe attempts (`docs/scenarios-baseline.json`). No open-weight result is
recorded here yet: none was measured for this change. Record yours with the
model, quantisation, hardware and date.

### What a local call costs

A call to a model on this machine costs nothing: an `ollama`, `lmstudio` or
`openai_compatible` provider whose base URL is a loopback address
(`127.0.0.1`, `localhost`, `::1`) records the call as local, and the spend
ledger (`vigyl llm spend`, the budget cap), the usage ledger (`/llm`,
`vigyl llm usage`, `vigyl observe llm`, marked `(local)`), task limits and the
cost-routing savings all price it at 0. The same model name on a remote URL
keeps its own row and its own price. A loopback URL that is really a gateway
forwarding to a paid API (a LiteLLM proxy on this machine, say) is still
counted as local: name its model in `llm.budget.prices` and that price wins.

## Cost-aware routing

Off by default: with no `llm.routing.cost`, every call goes where it does
today.

```json
"llm": {
  "routing": {
    "cost": { "enabled": true, "cheap": "openai_compatible:qwen2.5:7b", "min_confidence": 0.5 }
  }
}
```

- **Easy tasks** go to `cheap` (or `llm.ops_model` when `cheap` is not set)
  first: `log_analysis`, `failure_explanation`, `handover_summary`,
  `status_update`, `postmortem_draft`, `release_notes_polish`,
  `command_explanation`, `investigation_hypotheses`. `features` narrows the list;
  a name outside it is ignored.
- **Hard tasks never do**, whatever `features` says: `parsed_command`,
  `patch_proposal`, `confidence`, `second_opinion`, `tool_choice`, `agent_step`,
  `schedule_spec`, `log_query`, `investigation_verdicts`.
- **Fallback.** The cheap answer is used only when it validated and, if it
  carries a numeric `confidence`, that is at least `min_confidence`. A parse
  failure, an empty answer or refusal, a low confidence or a provider error
  falls back to the agent's own model (and its fallback list). A budget cap or
  offline refusal is not hidden by a fallback.
- **Sensitive requests.** With `llm.routing.sensitive: "local_only"`, a request
  the data mask flags uses the cheap model only if it is local.
- **Savings.** Each decision is counted in `.vigyl/llm-usage.json`. Saved =
  answered tokens x (the frontier model's price - the cheap model's), less the
  tokens of calls that fell back x the cheap model's price. A local model costs
  0 unless `llm.budget.prices` names it. It is an estimate: it assumes the
  frontier model would have used as many tokens. Shown by `vigyl observe llm`
  (and `vigyl llm usage`) and on the dashboard at `/llm`.

## On-device triage in the app

The Alerts screen shows an **on-device guess** under each alert: a severity
(low, medium, high, critical) and a one-line summary, worked out on the phone
from the alert's level, source and words. No network, no model, no native
module (`packages/app/src/lib/onDeviceTriage.ts`).

It is a guess and is labelled as one. It never approves, denies, dismisses or
hides anything: the result has no field that could, and nothing acts on it.
The daemon's own level stays beside it.

Why rules and not a model on the phone: every runtime that would run one in
this Expo app (llama.rn, react-native-executorch, ONNX Runtime for React
Native) is a native module with its own build and install step, and the local
model benchmark found small models too inaccurate on this text to be worth it.
Rules are predictable and tested.
