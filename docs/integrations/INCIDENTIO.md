# incident.io MCP server

`vigyl-mcp-incidentio` lists open incidents and reads one incident, and with
your approval declares incidents and changes their status. It talks only to
`https://api.incident.io`. The key goes in a bearer header and redirects are
never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `iio_list_incidents` | read | Incidents in a status category: `live` (open, default), `triage`, `paused` or `learning` (max 50) |
| `iio_incident` | read | One incident: status, severity, summary, role holders (names only), link |
| `iio_list_severities` | read | Severity ids, for declaring |
| `iio_list_statuses` | read | Status ids, for status changes |
| `iio_create_incident` | write | Declare an incident with a name, a listed severity id and an optional summary |
| `iio_update_status` | write | Move an incident to a listed status id; the incident channel is told |

Only `read` tools run without a person; the daemon asks before the two writes.
Severity and status ids are checked against the lists before anything is
sent. Declaring opens an incident channel and may page people, so approve it
as you would a page. Role holders are shown by name; emails and Slack ids are
left out. Incident text is fenced as untrusted data.

## Key (least privilege)

Create an API key under Settings, API keys, with only these permissions:

| Permission | Needed for |
|---|---|
| View data, like public incidents and organisation settings | all reads |
| Create incidents | `iio_create_incident` (leave out for read only) |
| Edit incidents | `iio_update_status` (leave out for read only) |

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "incidentio",
      "command": "vigyl-mcp-incidentio",
      "env": {
        "INCIDENTIO_API_KEY": "${INCIDENTIO_API_KEY}"
      }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
