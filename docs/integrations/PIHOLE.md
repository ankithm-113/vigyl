# Pi-hole MCP server

`vigyl-mcp-pihole` reads the query summary and the top blocked domains and,
with your approval, turns blocking off for a set time or back on. It talks
only to the Pi-hole v6 API at `PIHOLE_URL` (`/api`). Pi-hole v5 is not
supported.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `pihole_summary` | read | Query counts (total, blocked, cached, forwarded), clients, blocklist size |
| `pihole_top_blocked` | read | The most-blocked domains with counts |
| `pihole_disable` | write | Turn blocking off for 1 to 60 minutes; Pi-hole turns it back on |
| `pihole_enable` | write | Turn blocking back on now |

Blocking is never disabled without a timer, and never for more than 60
minutes. The query counts are there for the anomaly baselines.

## App password (least privilege)

Create an **app password** (Settings, Web interface / API, expert mode) instead
of using the web password. Vigyl signs in with it (`POST /api/auth`), keeps the
session id in memory and sends it in the `X-FTL-SID` header; when the session
expires it signs in again once. Neither the password nor the session id is
ever put in a URL or a tool result. Pi-hole has no read-only app password, so
approval is what protects the write tools.

## Address and TLS

`PIHOLE_URL` must be `https://`. Plain `http://` is accepted only when you
also set `PIHOLE_ALLOW_PRIVATE_HTTP=true` **and** the address is a private IP
literal (10.x, 172.16-31.x, 192.168.x, 100.64-100.127.x, 127.x, 169.254.x, `fd..`/`fe80..`
IPv6), for example `http://192.168.1.53`. A host name is refused over http even with the
opt-in, because a name can resolve anywhere.

**The risk of plain http:** the credential and every reply cross your network
unencrypted. Anyone on the same Wi-Fi or VLAN (a guest device, a compromised
IoT gadget) can read the token and use it with the same rights Vigyl has.
Prefer https, even on a home network.

Self-signed certificate? Do not turn certificate checks off (Vigyl has no
switch for that). Export the server's CA certificate and point Node at it:
`NODE_EXTRA_CA_CERTS=/path/to/ca.pem` in the daemon's environment.

The URL comes only from your configuration, never from a tool argument, so
the model cannot send the credential anywhere else. Redirects are never
followed.

Only `read` tools run without a person; the daemon asks before every other one.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "pihole",
      "command": "vigyl-mcp-pihole",
      "env": { "PIHOLE_URL": "https://pihole.home.example", "PIHOLE_APP_PASSWORD": "${PIHOLE_APP_PASSWORD}" }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
