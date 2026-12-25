# Telemetry export (OpenTelemetry)

Vigyl can send traces of what its agents do to any OpenTelemetry collector
(Grafana Tempo, Jaeger, Honeycomb, Datadog, an OpenTelemetry Collector, ...)
over OTLP/HTTP JSON. **Off by default.**

What becomes a span:

- every model call: provider, model, the feature that asked (`parsed_command`,
  `patch_proposal`, `confidence`, `second_opinion`, ...), tokens, finish
  reason, duration, and the error kind when it failed;
- every MCP tool call: tool name, risk (read, write, destructive), outcome,
  duration;
- every shell command: status (completed, failed, timed out, refused), exit
  code, and how long it waited for an approval;
- each request, as the parent of all of the above.

The names follow the GenAI semantic conventions, which are still marked
Development; [OTEL-STATUS.md](OTEL-STATUS.md) lists exactly which attributes
are sent and why.

## Turning it on

```json
{
  "telemetry": {
    "otlp": {
      "enabled": true,
      "endpoint": "http://127.0.0.1:4318",
      "headers": { "x-honeycomb-team": "OTEL_COLLECTOR_KEY" }
    }
  }
}
```

- `endpoint`: https, or plain http only to 127.0.0.1, localhost or [::1].
  `/v1/traces` is added when the URL has no path.
- `headers` maps a header name to the **name of a variable in `.env`**; the
  value never goes in the config file (`header_values` there is refused), and
  a variable that holds another service's secret (the Telegram token, a model
  key) is refused.
- No redirects are followed, so a collector cannot forward spans and keys elsewhere.

## No prompts or answers by default

Spans carry no prompt, model answer, tool argument, tool result or command
text unless you set `"capture_content": true`. Even then every value is
passed through the log scrubber (runtime secrets and token shapes) and the
data mask ([DATA-MASKING.md](DATA-MASKING.md)) and capped at 4000 characters.

## It never slows the daemon down

- Spans are queued in memory and sent in batches (`batch_size`, default 64)
  every `flush_interval_ms` (5000), one batch at a time.
- The queue is bounded (`max_queue`, 1000): when it is full the oldest span is
  dropped and counted.
- 408, 429, 502, 503, 504 and network failures are retried up to
  `max_retries` (5) times, honouring `Retry-After`, with exponential backoff
  and jitter capped at 30 seconds. Any other failure drops the batch. A
  failure is logged at most once a minute, without the URL or headers.
- Stopping the daemon sends what is queued.

| Field | Default | Notes |
|---|---|---|
| `telemetry.otlp.enabled` | `false` | |
| `telemetry.otlp.endpoint` | none | required when enabled |
| `telemetry.otlp.headers` | `{}` | header name to `.env` variable name |
| `telemetry.otlp.service_name` | `vigyl-daemon` | `service.name` on the resource |
| `telemetry.otlp.capture_content` | `false` | prompts, answers, tool arguments and results, scrubbed and masked |
| `telemetry.otlp.batch_size` | `64` | 1-512 |
| `telemetry.otlp.flush_interval_ms` | `5000` | 200-60000 |
| `telemetry.otlp.max_queue` | `1000` | 10-10000 |
| `telemetry.otlp.timeout_ms` | `10000` | per request |
| `telemetry.otlp.max_retries` | `5` | 0-10 |

The exporter is about 300 lines in `packages/daemon/src/telemetry.ts`, with no
OpenTelemetry SDK dependency. The trace id of each request is the same id as
its "why did it do that?" record ([WHY.md](WHY.md)).
