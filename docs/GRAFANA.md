# Grafana

The Grafana MCP server (`vigyl-mcp-grafana`, in `@vigylx/mcp-servers`) lets
Vigyl read your dashboards, Grafana-managed alerts and Loki logs, and, with
your approval, add an annotation or silence alerts.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `grafana_search_dashboards` | read | Find dashboards by title text or tag. |
| `grafana_get_dashboard` | read | One dashboard by uid: each panel's title, type, datasource and queries (rows flattened, 100 panels at most). Not the whole dashboard JSON. |
| `grafana_alert_rules` | read | Grafana-managed alert rules with state and health, firing first. |
| `grafana_alert_instances` | read | Alert instances firing now; silenced and inhibited ones only with `include_silenced`. |
| `grafana_loki_query` | read | A LogQL query against a Loki datasource (by uid) through Grafana's datasource proxy. At most 24 hours and 500 lines; each line is cut at 2000 characters. |
| `grafana_create_annotation` | write | Add an annotation, on a dashboard (`dashboard_uid`, optional `panel_id`) or organisation-wide. Always tagged `source:vigyl`. Asks for approval. |
| `grafana_silence_alert` | destructive | Silence the alerts whose labels equal every given matcher, for 1 minute to 7 days. Asks for approval. |

Only `read` tools run without a person. The daemon also keeps both changing
tools on its always-approve list, so they ask even if a server claimed
otherwise.

A silence stops notifications for every matching alert, the same harm as a
Datadog monitor mute, so it is destructive. It takes exact matchers only (no
regex, so `.*` cannot silence everything), every matcher needs a non-empty
value, a comment is required, and there is no indefinite silence.

Log lines are written by your applications and anyone who can reach them, so
they are untrusted text: every result is fenced as data for the model, and text
imitating the fence is stripped. The whole reply is cut at about 24 KB.

## Configure

```json
{
  "mcp_servers": [
    {
      "name": "grafana",
      "command": "vigyl-mcp-grafana",
      "env": {
        "GRAFANA_URL": "${GRAFANA_URL}",
        "GRAFANA_TOKEN": "${GRAFANA_TOKEN}"
      }
    }
  ]
}
```

| Variable | Meaning |
|---|---|
| `GRAFANA_URL` | Grafana's base URL, with any sub-path (for example `https://grafana.example.com` or `https://example.com/grafana`). Must be `https`; plain `http` is accepted only for `127.0.0.1` and `[::1]`. |
| `GRAFANA_TOKEN` | A service account token, sent as `Authorization: Bearer`. |

Redirects are never followed (a redirect to a login page would otherwise
resend the token), each request times out after 15 seconds, and a reply over
4 MB is refused.

## Least privilege

Create a service account just for Vigyl (Administration, Users and access,
Service accounts) and give it the lowest role that covers what you use:

- **Viewer** is enough for every read tool: dashboard search and reads, alert
  rules (`alert.rules:read`), alert instances (`alert.instances:read`) and Loki
  queries through the datasource proxy (the datasource must be queryable by
  Viewers).
- **Editor** is needed only for `grafana_create_annotation` and
  `grafana_silence_alert`. If you do not want Vigyl to add annotations or
  silences, keep the account at Viewer: those tools then fail with HTTP 403
  instead of acting.

Limit the account further with folder and datasource permissions if only some
dashboards or datasources should be visible.
