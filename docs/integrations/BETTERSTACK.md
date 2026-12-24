# Better Stack MCP server

`vigyl-mcp-betterstack` reads uptime monitors and open incidents from Better
Stack Uptime. It has no write tools and only sends GET requests to
`https://uptime.betterstack.com/api/v2`; the token goes in a header and
redirects are never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `bs_monitors` | read | Monitors with their status (up, down, paused...), optionally one status |
| `bs_incidents` | read | Incidents of the last 30 days that are not resolved, newest first |

## Token (least privilege)

Use an **Uptime API token for one team** (Integrations, API, or the team's
settings), not a global token. Better Stack tokens cannot be limited to read
access, so give Vigyl a team that holds only the monitors it should see. The
server itself never changes anything.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "betterstack",
      "command": "vigyl-mcp-betterstack",
      "env": { "BETTERSTACK_TOKEN": "${BETTERSTACK_TOKEN}" }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
