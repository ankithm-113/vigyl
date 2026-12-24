# Prometheus

The Prometheus MCP server (`vigyl-mcp-prometheus`, in `@vigylx/mcp-servers`)
lets Vigyl answer questions from your metrics: run PromQL, list firing alerts,
read rules and find unhealthy scrape targets. Every tool only reads, so none of
them asks for approval.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `prom_query` | read | Instant PromQL query, at a unix time or now. At most 100 series. |
| `prom_query_range` | read | Range query over at most 7 days. The step is raised so a series has at most 200 points, and the reply holds at most 200 points in total (50 series at most, newest points kept). |
| `prom_alerts` | read | Firing alerts (`include_pending` adds pending ones). |
| `prom_rules` | read | Alerting and recording rules with state and health, firing first. Filter by `type` (`alert`, `record`) or `state`. |
| `prom_targets` | read | Active scrape targets, unhealthy first (down, unknown, up), with their last error. |

PromQL is limited to 2000 characters on one line; control characters are
refused. Results are fenced as untrusted data before they reach the model.
Discovered labels are never returned, and scrape URLs lose any user name,
password or query string, because either can hold a secret.

## Configure

```json
{
  "mcp_servers": [
    {
      "name": "prometheus",
      "command": "vigyl-mcp-prometheus",
      "env": {
        "PROMETHEUS_URL": "${PROMETHEUS_URL}",
        "PROMETHEUS_BEARER_TOKEN": "${PROMETHEUS_BEARER_TOKEN}"
      }
    }
  ]
}
```

| Variable | Needed | Meaning |
|---|---|---|
| `PROMETHEUS_URL` | yes | The server's base URL, with any route prefix (for example `https://prometheus.example.com/prom`). Must be `https`; plain `http` is accepted only for `127.0.0.1` and `[::1]`. No user name, password or query in the URL. |
| `PROMETHEUS_BEARER_TOKEN` | no | Sent as `Authorization: Bearer`. |
| `PROMETHEUS_USERNAME` and `PROMETHEUS_PASSWORD` | no | Basic auth, for a Prometheus behind a proxy. Set both or neither, and not together with the bearer token. |

With basic auth, use
`"PROMETHEUS_USERNAME": "${PROMETHEUS_USERNAME}", "PROMETHEUS_PASSWORD": "${PROMETHEUS_PASSWORD}"`
in `env` instead of the token. A bad URL or conflicting credentials stop the
server at start; an unset URL is reported by each tool.

Redirects are never followed (a redirect would resend the credentials), each
request times out after 15 seconds, and a reply over 4 MB is refused.

## Least privilege

Prometheus has no roles of its own. Give Vigyl a credential that only reaches
the read API (`/api/v1/query`, `/api/v1/query_range`, `/api/v1/alerts`,
`/api/v1/rules`, `/api/v1/targets`); nothing here calls the admin or write
endpoints. If the server sits behind a proxy, allow only `GET` on `/api/v1/` for
that credential.
