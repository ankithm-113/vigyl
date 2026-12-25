# Local model servers: what was checked (2026-12-25)

Part 3 asks for each external interface to be checked before it is built on
(correction X-11). This records what the servers' own docs said when features
174-178 were built, and what could not be confirmed. Nothing here was tested
against a real Ollama or llama.cpp install for this change: the tests use a
fake OpenAI-compatible server on 127.0.0.1.

## Ollama

Sources:
- https://docs.ollama.com/api/openai-compatibility
- https://ollama.com/blog/structured-outputs (2024-12-06)

Confirmed:
- An OpenAI-compatible `/v1/chat/completions` at `http://localhost:11434/v1/`.
  The local server ignores the API key (clients need a placeholder value).
- `response_format` is listed as a supported request field, and "JSON mode" as
  a supported feature.
- The structured-outputs post shows OpenAI's client `parse()` with a schema
  `response_format` against `http://localhost:11434/v1`, so a JSON Schema is
  accepted on the OpenAI path.

Not confirmed:
- The compatibility page does not spell out `json_schema` versus
  `json_object`; the post does not name the Ollama version that added schema
  support on `/v1`. Vigyl's `schema_mode: "auto"` covers both cases by stepping
  down on a rejection.
- `GET /v1/models` (used by `vigyl doctor --edge`) is assumed from OpenAI
  compatibility, not read in the page.

## llama.cpp server (llama-server)

Source: https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md

Confirmed:
- Feature list: "Schema-constrained JSON response format".
- Chat completions: "The `response_format` parameter supports both plain JSON
  output (e.g. `{"type": "json_object"}`) and schema-constrained JSON (e.g.
  `{"type": "json_object", "schema": {...}}`)", similar to other OpenAI-inspired
  APIs, and the OpenAI wrapper form is also accepted.
- `/health` (and `/v1/health`) is public: 200 `{"status": "ok"}` when the model
  is loaded, 503 while it loads.
- `/v1/models` exists; its `meta` field can be null while the model loads.
- `--api-key` (or `LLAMA_API_KEY`): one or more keys, default none.

Not confirmed:
- Whether "the OpenAI wrapper form" is exactly
  `{"type": "json_schema", "json_schema": {"schema": ...}}` as Vigyl sends it;
  the README text is brief. If a build rejects it, `auto` steps down.
- The default port (8080) is from `llama-server --help` conventions, not read
  in the fetched part of the README.

## vLLM and LM Studio

Not re-checked for this change. vLLM's OpenAI-compatible server and LM
Studio's local server were already supported (Month 16, [MODELS.md](MODELS.md));
both document `response_format` json_schema support. Treat them like the
others: `vigyl models test openai_compatible` is the check that counts.

## On-device models in the app

Not built (feature 174 ships a rules classifier). The runtimes that would run a
model in an Expo app (llama.rn, react-native-executorch, ONNX Runtime for React
Native) all need a native module and an install step; their current state was
not checked, because none could be added without one.
