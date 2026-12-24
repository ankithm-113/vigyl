# Opsgenie MCP server

`vigyl-mcp-opsgenie` lists open alerts, reads one alert and shows who is on
call, and with your approval acknowledges alerts, adds notes and closes
alerts. `OPSGENIE_REGION` picks the host: `us` (default,
`https://api.opsgenie.com`) or `eu` (`https://api.eu.opsgenie.com`); no other
host can be set. The key goes in the `Authorization: GenieKey` header and
redirects are never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `og_list_alerts` | read | Open alerts, newest first, optionally of one priority (max 100) |
| `og_alert` | read | One alert (by id, tiny id or alias): description, entity, details |
| `og_who_is_on_call` | read | Who is on call now in a schedule (by name or id) |
| `og_ack_alert` | write | Acknowledge an alert (stops escalation), optional note |
| `og_add_note` | write | Add a note to an alert |
| `og_close_alert` | destructive | Close an alert: it stops all notifications, like a PagerDuty resolve |

Only `read` tools run without a person; the daemon asks before the other three.
Every change carries `Vigyl` as its source. Opsgenie applies changes
asynchronously, so a write returns its request id.

Opsgenie user names are email addresses, so they are never shown: alert
owners and "acked by" are left out, and on-call people are shown by their full
name, looked up separately (up to 10). If the key cannot read users, those
entries say `name_hidden`. Alert text is fenced as untrusted data.

## Key (least privilege)

Create an API integration (Settings, Integrations, API) assigned to the team
whose alerts Vigyl should see, and give it only the access it needs:

| Access right | Needed for |
|---|---|
| Read | alerts and on-call schedules |
| Create and update | acknowledge, note, close (leave out for read only) |

Leave "Delete" and "Configuration access" off. Without configuration access
the on-call names may come back as `name_hidden`.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "opsgenie",
      "command": "vigyl-mcp-opsgenie",
      "env": {
        "OPSGENIE_API_KEY": "${OPSGENIE_API_KEY}",
        "OPSGENIE_REGION": "${OPSGENIE_REGION}"
      }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
