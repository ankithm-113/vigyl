# OpenTelemetry GenAI conventions: where they stand (checked 2026-12-25)

Vigyl's telemetry export ([TELEMETRY.md](TELEMETRY.md)) follows the
OpenTelemetry semantic conventions for generative AI. Those conventions are
not stable, so this page records what was checked, where, and what Vigyl does
about each point. Re-check before changing `agent-observe.ts`.

## Where the conventions live now

- The GenAI pages on opentelemetry.io (`/docs/specs/semconv/gen-ai/`,
  `.../gen-ai-spans/`, `.../gen-ai-agent-spans/`) now answer with a "moved"
  notice. The content is in its own repository:
  https://github.com/open-telemetry/semantic-conventions-genai
- The pages link to core semantic conventions at `v1.46.0`; the GenAI repo
  itself states no release number on the pages read. Its schema URLs take the
  form `https://opentelemetry.io/schemas/semconv-genai-dev/X.Y.Z-dev`
  (repository README). Vigyl sends no schema URL until there is a release.

## Stability

- Every GenAI span, attribute and event checked is marked **Development**
  (https://opentelemetry.io/docs/specs/otel/document-status). `error.type` and
  `server.port` are core attributes and **Stable**.
- No opt-in switch such as `OTEL_SEMCONV_STABILITY_OPT_IN` was found on the
  pages read (not verified either way). Vigyl has no SDK to switch, so it does
  not read one.
- Consequence for Vigyl: every GenAI name is in one file
  (`packages/daemon/src/agent-observe.ts`); the wire format is in another
  (`telemetry.ts`); a different exporter only implements `SpanSink`.

## Span names, kinds and attributes Vigyl emits

Inference span (`gen_ai.client.inference`):
https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/registry/spans/gen_ai.client.inference.md

| Convention | Requirement | Vigyl |
|---|---|---|
| name `{gen_ai.operation.name} {gen_ai.request.model}`, kind CLIENT | SHOULD | `chat <model>`, kind 3 |
| `gen_ai.operation.name` | Required | `chat` |
| `gen_ai.provider.name` (not the older `gen_ai.system`) | Required | `openai`, `anthropic`, `gcp.gemini`, `ollama` (well-known values); `lmstudio` and `openai_compatible` as custom values |
| `gen_ai.request.model` | Conditionally required | the configured model |
| `gen_ai.response.finish_reasons` | Recommended | the stop reason |
| `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` | Recommended | when the vendor reports the split (all five providers do); the total is also sent as `vigyl.usage.total_tokens` |
| `error.type` | Conditionally required | the failure kind (`timeout`, `rate_limit`, `invalid_output`, `budget`, ...) with status ERROR |
| `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions` | **Opt-In** | only with `telemetry.otlp.capture_content: true`, scrubbed and masked, as structured values (not JSON strings) |
| `gen_ai.response.id`, `gen_ai.response.model`, `gen_ai.conversation.id` | Recommended / conditional | not sent: the provider seam does not return them |

Tool span (`gen_ai.execute_tool`):
https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/registry/spans/gen_ai.execute_tool.md

| Convention | Requirement | Vigyl |
|---|---|---|
| name `execute_tool {gen_ai.tool.name}`, kind INTERNAL | SHOULD | MCP tools by name; shell commands as `execute_tool shell` |
| `gen_ai.operation.name` = `execute_tool` | Required | yes |
| `gen_ai.tool.name` | Required | the MCP tool, or `shell` |
| `gen_ai.tool.type` (`function`, `extension`, `datastore`) | Recommended | `extension` for MCP tools, `function` for shell |
| `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result` | **Opt-In** | only with `capture_content`, scrubbed and masked |
| `error.type` | Conditionally required | `tool_error`, `exit_code`, `timeout` or the refusal's kind |

Vigyl's own attributes use the `vigyl.` prefix: `vigyl.agent`,
`vigyl.feature` (the request's schema name), `vigyl.tool.risk`,
`vigyl.tool.outcome`, `vigyl.mcp.server`, `vigyl.command.status`,
`vigyl.command.exit_code`, `vigyl.approval.wait_ms`, `vigyl.ab.variant`.

Request span: each request is a root span `invoke_workflow vigyl.request`
(or `vigyl.approval`), kind INTERNAL, `gen_ai.operation.name` =
`invoke_workflow` (the conventions' value for an application-defined control
flow; https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/registry/spans/gen_ai.invoke_agent.internal.md).
Model, tool and command spans are its children.

Content capture: the conventions' own switch is
`OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` with `NO_CONTENT` as the default
(https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/README.md).
Vigyl keeps the same default but reads its config file, not that variable
(config.ts is the only place the daemon reads the environment).

Token aggregation: the conventions say to sum tokens over `chat` spans only,
not over parent spans. Vigyl's root span carries no token counts, so nothing
is counted twice.

## OTLP/HTTP JSON

Source: https://opentelemetry.io/docs/specs/otlp/ (OTLP 1.12.0, traces Stable).

- POST to `<endpoint>/v1/traces` (default port 4318), `Content-Type: application/json`.
- `traceId` and `spanId` are hex strings, not base64.
- Enums are integers, never names: span kind INTERNAL 1, SERVER 2, CLIENT 3;
  status UNSET 0, OK 1, ERROR 2 (enum values from opentelemetry-proto
  `trace.proto`, https://github.com/open-telemetry/opentelemetry-proto; only
  SERVER = 2 is quoted on the OTLP page itself).
- int64 values and timestamps are decimal strings (`startTimeUnixNano`).
- Field names are lowerCamelCase; receivers ignore unknown fields.
- Retry only 408, 429, 502, 503 and 504 (and network failures); honour
  `Retry-After`; otherwise exponential backoff with jitter. Never retry 400 or
  other codes. A 200 with `partial_success` is not retried either.

Vigyl implements this with `fetch` (no OpenTelemetry SDK): see
`packages/daemon/src/telemetry.ts`.

## Not verified

- Whether `gen_ai.system` is formally deprecated (the registry page was not
  read to the end); Vigyl sends only `gen_ai.provider.name`.
- `gen_ai.agent.id` and `gen_ai.agent.version` details.
- The `ExportTraceServiceRequest` field list was taken from
  opentelemetry-proto as known, not re-read in this pass; a fake collector in
  `telemetry.test.ts` pins the shape Vigyl sends.
