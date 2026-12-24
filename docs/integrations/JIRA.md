# Jira MCP server

`vigyl-mcp-jira` searches issues with JQL and reads one issue with its last
five comments, and with your approval creates issues, adds comments and moves
issues through their workflow. It works with Jira Cloud and Jira Data Center.

`JIRA_URL` must be `https://`: `https://<site>.atlassian.net` for Cloud, or the
https URL of your Data Center instance (a context path such as `/jira` is
fine). A URL with plain http, credentials, a query or a fragment is refused at
start. Credentials go in a header and redirects are never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `jira_search` | read | JQL search (up to 1000 characters, max 50 results): key, summary, status, type, priority, assignee name, dates |
| `jira_issue` | read | One issue: description, labels, the last 5 comments and the transitions available now |
| `jira_create_issue` | write | Create an issue: project key, issue type name, summary, optional description |
| `jira_add_comment` | write | Add a comment |
| `jira_transition` | write | Move an issue with a transition id from `jira_issue` (checked against the list first) |

Only `read` tools run without a person; the daemon asks before the other three.
On Cloud, descriptions and comments are sent as Atlassian Document Format and
read back as plain text. Only display names are shown: email addresses,
account ids and custom fields are left out. Descriptions and comments are
fenced as untrusted data. Issue and project keys must be upper case.

## Credentials (least privilege)

Use a dedicated bot account that can see only the projects Vigyl should touch.

| Deployment | Variables | Notes |
|---|---|---|
| Cloud | `JIRA_EMAIL` + `JIRA_API_TOKEN` | An API token of the bot account. For read only, give the account "Browse projects" and nothing else. |
| Cloud (scoped token) | same | Scopes `read:jira-work` for the reads; add `write:jira-work` for create, comment and transition. |
| Data Center | `JIRA_PAT` | A personal access token of the bot account (sent as a bearer token). Basic `JIRA_EMAIL` + `JIRA_API_TOKEN` (user name and password) also works. |

Project permissions for the writes: "Create issues", "Add comments" and
"Transition issues".

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "jira",
      "command": "vigyl-mcp-jira",
      "env": {
        "JIRA_URL": "${JIRA_URL}",
        "JIRA_EMAIL": "${JIRA_EMAIL}",
        "JIRA_API_TOKEN": "${JIRA_API_TOKEN}"
      }
    }
  ]
}
```

For Data Center, set `JIRA_PAT` instead of the email and token.

## Not proven yet

Tested against a fake API only.
