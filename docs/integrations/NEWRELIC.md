# New Relic MCP server

`vigyl-mcp-newrelic` runs NRQL queries and lists open alert issues through
NerdGraph. It has no write tools. It talks only to `https://api.newrelic.com`
(US) or `https://api.eu.newrelic.com` (EU), chosen by `NEW_RELIC_REGION`; any
other value stops the server at start. The key goes in the `API-Key` header and
redirects are never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `nr_nrql` | read | One NRQL query, at most 1000 characters, starting with SELECT, FROM or SHOW; at most 100 rows returned |
| `nr_alert_incidents` | read | Open alert issues (activated or created) of the last 7 days |

The NRQL text is sent as a GraphQL variable, never spliced into the query, so
it cannot add GraphQL mutations.

## Key (least privilege)

NerdGraph needs a **user key** (one starting `NRAK-`), which acts as the user
who made it. Make it from a user that has only a read-only role on the one
account Vigyl should see (for example a custom role with read access to APM,
logs and alerts). `NEW_RELIC_ACCOUNT_ID` is that account's number.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "newrelic",
      "command": "vigyl-mcp-newrelic",
      "env": {
        "NEW_RELIC_API_KEY": "${NEW_RELIC_API_KEY}",
        "NEW_RELIC_ACCOUNT_ID": "${NEW_RELIC_ACCOUNT_ID}",
        "NEW_RELIC_REGION": "${NEW_RELIC_REGION}"
      }
    }
  ]
}
```

`NEW_RELIC_REGION` is `us` (default) or `eu`.

## Not proven yet

Tested against a fake API only. The alert query uses NerdGraph's `aiIssues`
issues; check the field names against a real account.
