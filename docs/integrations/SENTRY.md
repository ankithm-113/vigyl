# Sentry MCP server

`vigyl-mcp-sentry` reads issues, the latest event of an issue (with its stack
trace) and release health, and with your approval resolves or ignores issues.
It talks to `https://sentry.io` by default; set `SENTRY_URL` for self-hosted
Sentry or a region host such as `https://de.sentry.io`. `SENTRY_URL` must be a
bare `https://` origin (no path, query or credentials) or the server refuses
to start. The token goes in a header and redirects are never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `sentry_list_issues` | read | Search issues (default `is:unresolved`), optionally in one project |
| `sentry_issue` | read | One issue and its latest event: exception, last 40 frames, release, environment |
| `sentry_release_health` | read | Crash-free sessions and users, adoption for recent releases of a project |
| `sentry_resolve_issue` | write | Mark an issue resolved |
| `sentry_ignore_issue` | write | Ignore an issue for 1 minute to 30 days |

There is no "ignore forever": an ignore always expires, like a Datadog mute.
Stack traces are fenced as untrusted data with the rest of the result; source
context lines, user details and other tags are left out.

Only `read` tools run without a person; the daemon asks before the other two.

## Token (least privilege)

Create an internal integration or a user auth token with these scopes:

| Scope | Needed for |
|---|---|
| `org:read` | resolving the organization |
| `project:read` | project lookups and release health |
| `event:read` | issues and events |
| `event:write` | `sentry_resolve_issue`, `sentry_ignore_issue` (leave out for read only) |

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "sentry",
      "command": "vigyl-mcp-sentry",
      "env": {
        "SENTRY_AUTH_TOKEN": "${SENTRY_AUTH_TOKEN}",
        "SENTRY_ORG": "${SENTRY_ORG}",
        "SENTRY_URL": "${SENTRY_URL}"
      }
    }
  ]
}
```

`SENTRY_ORG` is the organization slug. Leave `SENTRY_URL` unset for sentry.io.

## Not proven yet

Tested against a fake API only.
