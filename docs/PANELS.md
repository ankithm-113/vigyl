# Generative panels

Say `/panel checkout health` in the app. Vigyl builds a small dashboard from
data sources it already has, saves it, and shows every number with what it is
based on.

```json
"panels": { "enabled": true, "services": ["checkout", "payments"], "max_saved": 50 }
```

## The model picks; it never writes a query

The model chooses from a **closed menu** (`TEMPLATES` in
`packages/daemon/src/panels.ts`):

| Template | Draws as | Parameters |
|---|---|---|
| `health.cpu`, `health.memory`, `health.disk` | stat | none |
| `uptime.all` | status_list, table | none |
| `uptime.check` | stat, status_list | `check` (an uptime check name) |
| `prometheus.error_rate`, `.request_rate`, `.latency_p95`, `.up` | stat, timeseries | `service`, `window` |
| `datadog.error_rate`, `.request_rate`, `.latency_p95`, `.cpu` | stat, timeseries | `service`, `window` |
| `incidents.open` | stat, table | none |
| `incidents.service` | stat, table | `service` |
| `deploys.recent` | table, stat | none |

- `service` is lower-case letters, digits, `-` and `_`. When
  `panels.services` is set, it must be on that list.
- `window` is one of `5m`, `15m`, `1h`, `6h`, `24h`.
- Anything else is refused: an unknown template, an extra parameter (a
  `query`, say), a missing one, a window off the list, a type the template
  cannot draw. A plan where no panel survives is refused whole.

The PromQL and Datadog queries are built in `panels.ts` from the template and
the checked values. They go only to the read-only tools `prom_query` and
`datadog_query_metrics`, through `ReadOnlyHub`. That is the same gate an
investigation uses, so a tool that is not declared read-only is refused.
Without the Prometheus or Datadog MCP server, that panel says "not
configured".

## Every number has a source

Each value carries a label such as
`prometheus: error_rate(service=checkout, window=5m)`. The app's reply text
puts it in brackets after the number. The dashboard prints it under each
panel, with the exact query that was sent.

## Saved and shown

- Saved to `.vigyl/panels/<id>.json` (0600). A saved file is checked again
  against the menu each time it is read, so a hand edit that steps outside
  it makes the panel refuse to load.
- App: `/panel <what>` creates one, `/panels` lists them, `/panel show <id>`
  reads one again. The reply is a `tool_result` with `spec` and `panels`.
- Dashboard: `/panels` and `/panels/<id>` (token session only), plain HTML
  and SVG with no script.

Tests: `panels.test.ts`, `dashboard-interfaces.test.ts`,
`interfaces.wiring.test.ts`.
