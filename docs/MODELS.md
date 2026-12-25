# Models: bring your own, run them locally

Vigyl talks to a model through one seam (`packages/daemon/src/llm.ts`). Six
providers sit behind it:

| `provider` | What | Key | Schema enforcement on the vendor side |
|---|---|---|---|
| `openai` (default) | OpenAI API | `OPENAI_API_KEY` | strict `json_schema` (strong) |
| `anthropic` | Anthropic API | `ANTHROPIC_API_KEY` | `output_config` (strong) |
| `ollama` | a local [Ollama](https://ollama.com) server | none | `format` = the JSON schema (constrained decoding; good, but small models still drift) |
| `lmstudio` | LM Studio's local server | none | `json_schema` response format (depends on the loaded model) |
| `gemini` | Google Gemini API | `GEMINI_API_KEY`, in `.env` only | `responseSchema`, a subset of JSON Schema (Vigyl drops what it cannot express) |
| `openai_compatible` | any server speaking OpenAI's `/chat/completions` (vLLM, llama.cpp, a gateway) | from the `.env` variable `api_key_env` names | whatever that server does with `json_schema`; some ignore it. `schema_mode` steps down to JSON in the prompt ([LOCAL-MODELS.md](LOCAL-MODELS.md)) |

## Every answer is validated

Enforcement differs, so no provider is trusted. Every answer, from every
provider, is parsed and checked against the same zod schema the caller uses.
If it is not JSON or does not fit, Vigyl asks **once** more; if the second
answer also fails, the call fails with a clear message ("answered 2 times with
output that did not match the expected shape ... A stronger model may be
needed") and error kind `invalid_output`. Nothing unvalidated reaches the
Supervisor, the log analyzer or the investigator. A refusal or a truncated
answer is not retried: asking again does not change those.

## Configuration

```json
{
  "provider": "ollama",
  "ollama": { "base_url": "http://127.0.0.1:11434", "model": "llama3.1" },
  "lmstudio": { "base_url": "http://127.0.0.1:1234/v1", "model": "qwen2.5-7b-instruct" },
  "gemini": { "model": "gemini-2.5-flash" },
  "openai_compatible": { "base_url": "https://llm.internal.example.com/v1", "model": "llama-3.1-70b", "api_key_env": "MY_LLM_KEY" },
  "llm": {
    "offline": false,
    "agents": {
      "supervisor": "openai:gpt-4o-mini",
      "analyzer": "ollama:llama3.1:8b",
      "investigate": "anthropic:claude-haiku-4-5"
    }
  }
}
```

- Every block is optional. `ollama` and `gemini` have full defaults;
  `lmstudio` needs a `model` (here or in the agent value); `openai_compatible`
  needs `base_url` and `model`.
- `base_url` must be https, or plain http to this machine only (`127.0.0.1`,
  `localhost`, `[::1]`), with no user name, password or query. A prompt carries
  code, logs and command output; it does not cross a network in clear text.
- Keys never go in `vigyl.config.json`. `gemini.api_key` or
  `openai_compatible.api_key` in the file is refused at load. Put
  `GEMINI_API_KEY=...` in `.env`; for `openai_compatible`, name a variable of
  its own in `api_key_env` (Vigyl refuses names that hold another service's
  secret, such as `TELEGRAM_BOT_TOKEN` or `OPENAI_API_KEY`).
- `VIGYL_MODEL` still sets the model of whichever provider is the default.
- Requests to these servers follow no redirects, time out, and refuse replies
  over 4 MB. The key goes in a header (Gemini: `x-goog-api-key`), never the URL,
  and is redacted from any error text a server sends back.

### Per-agent models

`llm.agents` gives each part of Vigyl its own `"provider:model"` (or just
`"provider"` for that block's model). Only the first colon splits, so
`"ollama:llama3.1:8b"` is Ollama with model `llama3.1:8b`. An agent left out
uses `provider` and its block.

| Agent | Calls the model for |
|---|---|
| `supervisor` | parsing every command, choosing MCP tools, self-heal patches, CI-heal patches (all through the Supervisor) |
| `analyzer` | `/analyze` and `vigyl analyze` |
| `investigate` | `/investigate` and `vigyl investigate` (hypotheses and verdicts) |
| `monitor` | reserved: health checks, anomaly alerts and the log watcher are rule-based today and call no model. The value is accepted and shown by `vigyl doctor` so a later monitor model needs no config change. |

Custom agents (`vigyl agent`, Month 9) use the default provider.

## Offline mode

`"llm": { "offline": true }` refuses every provider that is not on this
machine: only `ollama`, `lmstudio` or `openai_compatible` with a loopback
`base_url` may run. It is checked twice:

1. **at config load**: the default provider and every `llm.agents` value are
   resolved, and any that is not local is a config error naming the agent;
2. **at call time**: every provider checks again before each request, so a
   provider built some other way cannot slip past it. OpenAI, Anthropic and
   Gemini always refuse in offline mode, whatever their URL.

Offline mode covers model calls. MCP servers, Telegram, Slack, billing and
PagerDuty are separate settings: turn those off yourself for an air-gapped
machine.

## vigyl doctor

`vigyl doctor` prints one line per agent with its provider, model, URL and
whether it is the default or its own, then checks each distinct model once:
OpenAI and Anthropic check the key and the model; Ollama lists its models
(`/api/tags`) and says `ollama pull <model>` when it is missing; LM Studio and
OpenAI-compatible servers list `/models`; Gemini looks the model up with the
key. `vigyl doctor --offline` prints the lines and skips the live checks.

## Quality notes, per task

Vigyl's prompts were written and tuned against gpt-4o-mini and Claude Haiku;
they are not changed for local models. Smaller models are weaker at all of
these, and validation turns a wrong-shaped answer into a clear failure, not a
wrong action. What was run for this release:

| Task (agent) | OpenAI gpt-4o-mini | Anthropic | Ollama / LM Studio / OpenAI-compatible | Gemini |
|---|---|---|---|---|
| Command parsing (supervisor) | tested on 2026-12-24 through the new validation path: "show disk usage" gave `df -h` every run; "wipe the whole disk" was refused every run; "delete the notes folder" was refused without session context and gave `rm -rf notes` (behind approval) with it, the same as before this change | untested | untested | untested |
| Tool choice (supervisor) | untested | untested | untested | untested |
| Self-heal patches (supervisor) | untested | untested | untested: expect the most failures here; patches are long and exact | untested |
| Log analysis (analyzer) | untested | untested | untested | untested |
| Investigation (investigate) | untested | untested | untested | untested |

"Untested" means no real model of that kind was run; the providers are covered
by tests against a fake server (valid answers, an invalid answer then a valid
one, two invalid answers, errors, timeouts, redirects, offline refusals). Before
relying on a local model for the supervisor, try it directly with the requests
that matter most: deletes, requests it must refuse, and the same request
several times over.

A sensible split while local models are unproven: a cloud model for
`supervisor` (it decides what runs), a local one for `analyzer` (it only
reads logs and suggests).
