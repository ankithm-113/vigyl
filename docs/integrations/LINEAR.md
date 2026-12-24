# Linear MCP server

`vigyl-mcp-linear` searches issues and reads one issue with its last five
comments, and with your approval creates issues, comments and changes an
issue's workflow state. It talks only to `https://api.linear.app/graphql`;
every value is sent as a GraphQL variable, never spliced into the query. The
key goes in a header and redirects are never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `linear_search_issues` | read | Text search (max 50): identifier, title, state, priority, assignee name, dates |
| `linear_issue` | read | One issue (`ENG-123` or its UUID): description, labels, the last 5 comments, the workflow states of its team |
| `linear_create_issue` | write | Create an issue in a team by key, with title, optional description and priority 0-4 |
| `linear_comment` | write | Add a Markdown comment |
| `linear_update_state` | write | Move an issue to a state id from `linear_issue` (checked against the team first) |

Only `read` tools run without a person; the daemon asks before the other three.
Only display names are shown, never email addresses. Descriptions and comments
are fenced as untrusted data.

## Key (least privilege)

Create a personal API key under Settings, Security & access, ideally for a bot
member of the workspace that belongs only to the teams Vigyl should see. When
creating it, pick the narrowest permissions offered: read only if you need
only the two reads; read plus creating issues and comments and write access
(for state changes) for the writes. Limit it to the teams you need. Never use
an admin key.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "linear",
      "command": "vigyl-mcp-linear",
      "env": {
        "LINEAR_API_KEY": "${LINEAR_API_KEY}"
      }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
