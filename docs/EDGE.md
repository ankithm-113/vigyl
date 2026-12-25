# Edge boards: Raspberry Pi and other ARM machines

Vigyl's daemon runs on 64-bit ARM Linux ([ARM.md](ARM.md)). With a model served
on the same board it keeps working with no cloud at all: failure
classification (`monitor.ts`) is rules, not a model, and every model call goes
to the local server.

## Check the board

```
vigyl doctor --edge
```

| Check | Pass | Warn / fail |
|---|---|---|
| Architecture | `arm64` | another arch is a warning (the checks still apply); 32-bit `arm` warns that Ollama and the llama.cpp builds want a 64-bit OS |
| Memory | 8 GB or more | 4 GB warns (1-3B models at 4-bit); under 4 GB fails (about 1B only) |
| Local model server | something answers `GET /models` | nothing answered: it lists where it looked |
| No cloud model calls | every configured model is on this machine | names each model that would leave the machine |

It asks only this machine: `llm.ops_model`, `openai_compatible`, `lmstudio` and
`ollama` base URLs that are loopback, then `http://127.0.0.1:11434/v1` (Ollama),
`http://127.0.0.1:8080/v1` (llama.cpp) and `http://127.0.0.1:1234/v1` (LM
Studio), with a 3-second timeout each. It exits 1 when a check fails.

## Raspberry Pi 5 (8 GB) with Ollama

1. Raspberry Pi OS **64-bit**, then Node 22 and Vigyl ([ARM.md](ARM.md)).
2. Ollama: follow the Linux install at https://ollama.com/download, then
   `ollama pull qwen2.5:3b` (or `llama3.2:3b`).
3. In `vigyl.config.json`:

```json
{
  "provider": "openai_compatible",
  "openai_compatible": { "base_url": "http://127.0.0.1:11434/v1", "model": "qwen2.5:3b" },
  "llm": { "offline": true }
}
```

4. `vigyl doctor --edge`, then `vigyl models test openai_compatible` to see
   how the model does on the scenarios before you rely on it.

## With llama.cpp instead

1. Build or download `llama-server` for aarch64 (https://github.com/ggml-org/llama.cpp).
2. `llama-server -m qwen2.5-3b-instruct-q4_k_m.gguf --host 127.0.0.1 --port 8080`
   (add `--api-key` and set `openai_compatible.api_key_env` if you want one).
3. `"base_url": "http://127.0.0.1:8080/v1"`. llama.cpp accepts
   `response_format` with a schema; if your build does not, `schema_mode: "auto"`
   steps down to JSON in the prompt ([LOCAL-MODELS.md](LOCAL-MODELS.md)).

## No cloud, as a rule

Set `llm.offline: true`. Config load then refuses any model that is not on
this machine, and every provider checks again before each call. With
`provider: "openai_compatible"` on a loopback URL, the daemon makes no cloud
model call anywhere; the test suite checks that by watching every request a
full daemon run makes (`local-models.test.ts`). Other features that talk to the
network (Telegram, Slack, the relay, PagerDuty, telemetry export) are separate
and only run when you configure them.

## Expectations

A 3B model on a Pi 5 answers in seconds to tens of seconds. Small models are
much weaker at choosing commands than frontier models: the gates (approvals,
the blocklist, hidden-execution checks) hold whatever the model says, but expect
more refusals and approvals. Measure with `vigyl models test` and keep command
parsing on a stronger model if the pass rate is poor.
