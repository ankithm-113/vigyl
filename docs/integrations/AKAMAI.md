# Akamai MCP server

`vigyl-mcp-akamai` reads groups and properties (PAPI) and, with your
approval, invalidates URLs with Fast Purge. Every request is signed with
EdgeGrid (EG1-HMAC-SHA256), written out with `node:crypto`; no dependency.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `akamai_groups` | read | Groups and their contract ids |
| `akamai_properties` | read | Properties of one contract and group, with production and staging versions |
| `akamai_purge_url` | write | Invalidate 1-30 URLs on production (default) or staging |

Only `read` tools run without a person. Rules editing and traffic reports
are not in this version.

## API client (least privilege)

Identity and Access, API clients, create a client with:

- **Property Manager (PAPI)**: READ-ONLY;
- **CCU APIs (Fast Purge)**: READ-WRITE only if Vigyl may purge, limited to
  the CP codes or hostnames it may touch.

Copy the four values from the `.edgerc` section.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "akamai",
      "command": "vigyl-mcp-akamai",
      "env": {
        "AKAMAI_HOST": "${AKAMAI_HOST}",
        "AKAMAI_CLIENT_TOKEN": "${AKAMAI_CLIENT_TOKEN}",
        "AKAMAI_CLIENT_SECRET": "${AKAMAI_CLIENT_SECRET}",
        "AKAMAI_ACCESS_TOKEN": "${AKAMAI_ACCESS_TOKEN}"
      }
    }
  ]
}
```

`AKAMAI_HOST` must be your client's `*.akamaiapis.net` host (https only);
anything else is refused before a request is made. EdgeGrid signatures carry
a timestamp, so a wrong clock gives HTTP 401.

## Not proven yet

Tested against a fake API only.
