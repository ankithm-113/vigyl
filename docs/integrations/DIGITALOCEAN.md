# DigitalOcean MCP server

`vigyl-mcp-digitalocean` reads droplets and snapshots and, with your approval,
snapshots, reboots, powers on or off and resizes droplets. It only talks to
`https://api.digitalocean.com/v2`; the token goes in a header and redirects are
never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `do_list_droplets` | read | Droplets, optionally by tag |
| `do_droplet` | read | One droplet: status, size, region, public IPs, tags |
| `do_list_snapshots` | read | Snapshots of one droplet or of the account |
| `do_snapshot` | write | Take a snapshot (billed per GB) |
| `do_reboot` | write | Graceful reboot |
| `do_power_on` | write | Power on |
| `do_power_off` | destructive | Hard power off, like pulling the plug |
| `do_resize` | destructive | Resize to a size slug; the droplet must be off |

`do_resize` takes `size` (for example `s-2vcpu-4gb`) and `disk` (default
`false`). With `disk: false` only CPU and RAM change and it can be undone.
**With `disk: true` the disk grows too, and that is permanent: the droplet can
never be resized back to a smaller disk.**

Only `read` tools run without a person; the daemon asks before every other one.
Droplet ids must be positive integers, so an argument cannot change the path.

## Token (least privilege)

Create a personal access token with **custom scopes** (API, Tokens, Generate
New Token, Custom Scopes):

| Scope | Needed for |
|---|---|
| `droplet:read` | the three read tools |
| `snapshot:read` | `do_list_snapshots` |
| `droplet:update` | snapshot, reboot, power and resize actions (leave out for read only) |

DigitalOcean's scope list changes; if an action is refused with HTTP 403, the
token is missing a scope for it. Set an expiry on the token.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "digitalocean",
      "command": "vigyl-mcp-digitalocean",
      "env": { "DIGITALOCEAN_TOKEN": "${DIGITALOCEAN_TOKEN}" }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
