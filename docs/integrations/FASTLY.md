# Fastly MCP server

`vigyl-mcp-fastly` reads services and traffic stats and, with your
approval, purges by URL, by surrogate key, or everything on a service. It
only talks to `https://api.fastly.com`; the token goes in the `Fastly-Key`
header and redirects are never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `fastly_services` | read | Services with their active version |
| `fastly_stats` | read | Requests, errors, 4xx/5xx, hits, hit ratio and error ratio over the last 1-24 hours |
| `fastly_purge_url` | write | Purge one URL (host and path, no query string) |
| `fastly_purge_key` | write | Purge every object tagged with one surrogate key |
| `fastly_purge_all` | destructive | Purge every cached object on a service |

A full purge sends all traffic to the origin until the cache refills; prefer
a key or URL purge. Only `read` tools run without a person.

`fastly_stats` returns plain request and error counts so they can feed the
anomaly baselines (wiring them into `anomaly.ts` is a follow-up).

## Token (least privilege)

Account, API tokens, create a token **scoped to the services Vigyl may see**:

- `global:read` only, if Vigyl should only look (the purge tools then fail
  with HTTP 403);
- `purge_select` to allow URL and key purges, `purge_all` only if a full
  purge may ever be approved.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "fastly",
      "command": "vigyl-mcp-fastly",
      "env": {
        "FASTLY_API_TOKEN": "${FASTLY_API_TOKEN}"
      }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
