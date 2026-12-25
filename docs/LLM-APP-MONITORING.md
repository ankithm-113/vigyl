# Monitoring the apps that call models

Vigyl counts its own model calls in `vigyl llm usage` ([LLM-USAGE.md](LLM-USAGE.md)).
This page is about **your** apps: a support bot, a RAG search, an agent. Vigyl
watches their model calls for spend, latency, errors, refusals and a quality
signal, and alerts on a cost spike or a provider failing.

It reads OpenTelemetry GenAI spans, which most model SDKs and gateways can
export (OpenLLMetry, OpenLIT, LiteLLM's OTel callback, the OpenTelemetry
instrumentations for the OpenAI and Anthropic SDKs).

## Turn it on

1. Put a key in `.env` (any long random string):

   ```
   VIGYL_LLM_APPS_KEY=<a long random string>
   ```

2. In `vigyl.config.json`:

   ```json
   { "llm_apps": { "enabled": true, "prices": { "gpt-4.1-mini": { "input": 0.4, "output": 1.6 } } } }
   ```

3. Restart the daemon. It listens on `http://127.0.0.1:4319/v1/traces`, this
   machine only.

4. Point the app's (or the collector's) OTLP/HTTP **JSON** exporter at it,
   with the key as a bearer token:

   ```
   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4319/v1/traces
   OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json
   OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Bearer%20<the key>
   ```

   An app on another machine sends to its own collector, and the collector
   forwards to this one (the receiver never listens on a network address).
   Protobuf is refused with HTTP 415: set the protocol to `http/json`.

## What it records

One record per span that carries GenAI attributes (`gen_ai.request.model`,
`gen_ai.response.model` or `gen_ai.operation.name`). Other spans are skipped.

| Field | From |
|---|---|
| app | the resource's `service.name` |
| provider | `gen_ai.provider.name` (or the older `gen_ai.system`) |
| model | `gen_ai.response.model`, else `gen_ai.request.model` |
| tokens | `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` |
| cost | `gen_ai.usage.cost` on the span, else `llm_apps.prices` for that model, else **unpriced** (never guessed) |
| latency | the span's start and end |
| error | span status ERROR, or `error.type` |
| refusal | `gen_ai.response.finish_reasons` contains `content_filter` or `refusal` |
| quality | `gen_ai.evaluation.score.value`, `vigyl.quality.score` or `app.quality.score` (0 to 1), or `app.feedback` / `user.feedback` (`up` = 1, `down` = 0) |

**Prompts and completions are not stored.** Only when the app put them on the
span (`gen_ai.input.messages`, `gen_ai.output.messages`, which the
conventions make opt-in) **and** `llm_apps.capture_content` is `true` are
they kept: masked (emails, card numbers, phone numbers, keys), cut to 2,000
characters, the last 50 only, in memory. Nothing with content is written to
disk.

Hourly totals per app (spend, calls, errors) are kept in
`.vigyl/llm-apps.json` (mode 0600) for eight days, so the baseline survives
a restart.

## Alerts

They go where health alerts go: the app's alert feed and the chats that sent
`/monitor on`. Each is sent once per app (or provider) per `cooldown_minutes`.

- **Cost spike**: this hour's spend for an app is at least `spike_ratio`
  (default 3) times its average hourly spend over the previous
  `baseline_hours` (default 24), and at least `min_hourly_usd` (default 1).
  Hours with no calls count as zero. It needs six hours of history.
- **Provider failing**: in the last `burst.window_minutes` (5), at least
  `burst.min_errors` (10) calls from one app to one provider failed, and
  they were at least `burst.error_ratio` (half) of its calls.

Neither changes anything. The runaway-cost and stuck-agent-loop runbooks
([RUNBOOKS.md](RUNBOOKS.md)) are the next steps.

## The providers' own cost APIs

Beside OTLP, Vigyl can read what the provider bills your organization, a day
at a time, into the same baseline and alert path. Both are off by default:

```json
{
  "llm_apps": {
    "enabled": true,
    "usage_apis": {
      "openai": { "enabled": true, "admin_key_env": "OPENAI_ADMIN_KEY" },
      "anthropic": { "enabled": true, "admin_key_env": "ANTHROPIC_ADMIN_KEY" }
    }
  }
}
```

and in `.env`, an organization **Admin** key for each (not the model key Vigyl
uses; `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and the receiver's key are refused
as `admin_key_env`, and a key written in the config file is refused):

```
OPENAI_ADMIN_KEY=...
ANTHROPIC_ADMIN_KEY=...
```

- OpenAI: `GET https://api.openai.com/v1/organization/costs` (daily buckets).
- Anthropic: `GET https://api.anthropic.com/v1/organizations/cost_report`
  (daily buckets; amounts are in cents and converted to dollars).

Every poll (each `interval_minutes`, 60) reads the last eight days again with
GET and no body, follows `next_page`, and replaces each day's figure, so a
late or corrected day is picked up and a day is never counted twice. Only the
spend is kept, under the app name `openai (organization)` or
`anthropic (organization)`. No prompt or model call is ever sent. An error is
logged with its HTTP status, never with the key.

A daily cost spike is the latest finished UTC day at least `spike_ratio` times
the average of the seven days before it, with at least three days of history
and at least 24 x `min_hourly_usd`. It alerts once per day. The vendors'
docs and what is not verified are in [AI-OPS-STATUS.md](AI-OPS-STATUS.md).

## Reading it

`/llmapps` in chat: one line per app with calls, spend, error rate, p95
latency and quality for the last hour, and the day's totals. Model rollouts
([MODEL-ROLLOUT.md](MODEL-ROLLOUT.md)) read the same numbers per model.

## The receiver

- `POST /v1/traces` only; anything else is 404.
- The key as `Authorization: Bearer <key>` or `x-vigyl-key: <key>`, compared
  in constant time. Without `VIGYL_LLM_APPS_KEY` (or the variable
  `llm_apps.key_env` names) the receiver does not start and the app gets one
  warning. The key may not be in `vigyl.config.json`.
- `application/json` only; bodies over `max_body_kb` (1,024) get 413.
- 127.0.0.1 only.

Settings: [CONFIGURATION.md](CONFIGURATION.md#ai-operations-part-3).
