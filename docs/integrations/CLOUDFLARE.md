# Cloudflare MCP server

`vigyl-mcp-cloudflare` reads zones, DNS records, Workers deployments and
firewall events, and with your approval changes DNS records and purges the
cache. It only talks to `https://api.cloudflare.com/client/v4`; the token goes
in a header and redirects are never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `cf_list_zones` | read | Zones the token can see, optionally by exact name |
| `cf_list_dns` | read | DNS records of a zone, optionally by type or name |
| `cf_workers_deployments` | read | Recent deployments of one Worker script |
| `cf_firewall_events` | read | WAF and firewall events of a zone, last 1-24 hours, at most 100 |
| `cf_create_dns` | write | Create an A, AAAA, CNAME, TXT, MX or NS record |
| `cf_update_dns` | write | Change fields of one record |
| `cf_purge_cache` | write | Purge up to 30 exact URLs |
| `cf_delete_dns` | destructive | Delete one record |
| `cf_purge_everything` | destructive | Purge every cached file of a zone |

Only `read` tools run without a person. Every other tool waits for approval,
and the daemon asks before each of them whatever the server declares.
Records are checked before anything is sent: an A record needs an IPv4
address, AAAA an IPv6 address, CNAME, NS and MX a host name, MX a priority;
only A, AAAA and CNAME can be proxied.

## Token (least privilege)

Create an API token (My Profile, API Tokens, Create Custom Token), limited to
the zones Vigyl should see:

| Permission | Needed for |
|---|---|
| Zone, Zone, Read | `cf_list_zones` |
| Zone, DNS, Read | `cf_list_dns` |
| Zone, Analytics, Read | `cf_firewall_events` |
| Account, Workers Scripts, Read | `cf_workers_deployments` |
| Zone, DNS, Edit | `cf_create_dns`, `cf_update_dns`, `cf_delete_dns` (leave out for read only) |
| Zone, Cache Purge, Purge | `cf_purge_cache`, `cf_purge_everything` (leave out for read only) |

Set a client IP filter and an expiry on the token if you can.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "cloudflare",
      "command": "vigyl-mcp-cloudflare",
      "env": { "CLOUDFLARE_API_TOKEN": "${CLOUDFLARE_API_TOKEN}" }
    }
  ]
}
```

Put `CLOUDFLARE_API_TOKEN` in the daemon's environment or its `.env`, never in
`vigyl.config.json`.

## Not proven yet

Tested against a fake API only. The firewall query uses the GraphQL Analytics
dataset `firewallEventsAdaptive`; check it against a real zone (some datasets
need a paid plan).
