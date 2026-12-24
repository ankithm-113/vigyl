# ServiceNow MCP server

`vigyl-mcp-servicenow` lists incidents with an encoded query and reads one
incident with its last five work notes and comments, and with your approval
opens incidents, adds work notes and resolves incidents. It uses the Table
API of your instance.

`SERVICENOW_INSTANCE` is `<name>.service-now.com` (an `https://` prefix is
accepted). It is always reached over https; any other host, a path, a port or
credentials in the value are refused at start. Credentials go in a header and
redirects are never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `sn_list_incidents` | read | Incidents matching an encoded query (default `active=true`, newest change first; up to 500 characters, max 50) |
| `sn_incident` | read | One incident (`INC0010001` or a sys_id): description, resolution, last 5 work notes and comments |
| `sn_create_incident` | write | Open an incident: short description, optional description, urgency, impact, category |
| `sn_add_work_note` | write | Add an internal work note |
| `sn_resolve_incident` | destructive | Resolve an incident with close notes and a resolution code (default `Solution provided`) |

Only `read` tools run without a person; the daemon asks before the other three.
An encoded query containing `javascript` is refused: on many instances a
`javascript:` value runs as a server-side script. Only these columns are
read: number, short description, state, priority, impact, urgency, category,
assigned to, assignment group and dates (as display names); callers, authors
of notes and email addresses are left out. Incident text is fenced as
untrusted data. If the account cannot read the journal table, the incident is
shown without its notes.

## Account (least privilege)

Create an integration user (Web service access only) with the smallest roles
that work:

| Role | Needed for |
|---|---|
| `itil` | reading, opening, noting and resolving incidents |
| read on `sys_journal_field` | showing work notes (optional) |

For read only, give a custom role with read ACLs on `incident` instead of
`itil`. Prefer an OAuth token (`SERVICENOW_TOKEN`, sent as a bearer token)
over a password.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "servicenow",
      "command": "vigyl-mcp-servicenow",
      "env": {
        "SERVICENOW_INSTANCE": "${SERVICENOW_INSTANCE}",
        "SERVICENOW_USER": "${SERVICENOW_USER}",
        "SERVICENOW_PASSWORD": "${SERVICENOW_PASSWORD}"
      }
    }
  ]
}
```

Or set `SERVICENOW_TOKEN` in place of the user and password; when it is set,
it is used.

## Not proven yet

Tested against a fake API only.
