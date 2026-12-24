# Home-lab mode

Vigyl for a home lab: Proxmox, TrueNAS, Home Assistant and Pi-hole, each its
own MCP server, plus game servers and Raspberry Pi fleets.

| Server | Page |
|---|---|
| `vigyl-mcp-proxmox` | [PROXMOX.md](PROXMOX.md) |
| `vigyl-mcp-truenas` | [TRUENAS.md](TRUENAS.md) |
| `vigyl-mcp-homeassistant` | [HOMEASSISTANT.md](HOMEASSISTANT.md) |
| `vigyl-mcp-pihole` | [PIHOLE.md](PIHOLE.md) |
| `vigyl-mcp-minecraft`, `vigyl-mcp-steamquery` | [GAME-SERVERS.md](GAME-SERVERS.md) |
| `vigyl fleet` (Raspberry Pis) | [FLEET.md](../FLEET.md) |

## Addresses on a home network

Every home-lab server takes its address from your configuration (`*_URL`),
never from a tool argument. It must be `https://`. Plain `http://` is
accepted only when you set that server's `*_ALLOW_PRIVATE_HTTP=true` **and**
the address is a private IP (`10.x`, `172.16-31.x`, `192.168.x`, `100.64-127.x`,
`127.x`, `169.254.x`, `fc00::/7`, `fe80::/10`). A host name is refused over http
even with the opt-in, because a name can resolve anywhere.

**The risk of the opt-in:** over plain http the token or password crosses
your network unencrypted, so anything else on that network (a compromised
smart TV, a guest on the Wi-Fi) can read it and use it. Prefer https; most of
these products ship a self-signed certificate. Vigyl has no switch to skip
certificate checks: give Node your CA or the server's certificate with
`NODE_EXTRA_CA_CERTS=/path/to/ca.pem` in the environment Vigyl starts in.

## Templates

`vigyl template apply homelab` is not available: there is no templates
feature on main yet. Add the servers above to `mcp_servers` in
`vigyl.config.json` by hand, using the snippets on each page.
