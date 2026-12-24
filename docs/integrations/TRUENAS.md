# TrueNAS SCALE MCP server

`vigyl-mcp-truenas` reads pools, datasets, alerts and disks (with SMART test
results) and, with your approval, starts a scrub or takes a snapshot. It talks
only to the TrueNAS REST API at `TRUENAS_URL` (`/api/v2.0`). Nothing here
deletes data.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `truenas_pools` | read | Pools: status, health, size, free space, last scrub |
| `truenas_datasets` | read | Datasets and zvols with used and available space |
| `truenas_alerts` | read | Current alerts (dismissed ones only when asked) |
| `truenas_disks` | read | Disks and their latest SMART tests, where this version reports them |
| `truenas_scrub_start` | write | Start a scrub of one pool (slows the pool for hours) |
| `truenas_snapshot_create` | write | Take a non-recursive ZFS snapshot of one dataset |

If the SMART results endpoint is missing (it moved in newer releases), the
disk list still comes back and `smart` says it is not available.

## API key (least privilege)

Create an API key (top right, API Keys) for a dedicated, non-root user. On
SCALE 24.10 and later, give that user a role that is read-only
(`READONLY_ADMIN`) if Vigyl should only look; the write tools then fail with
HTTP 403. Keys of older releases carry full rights: keep those on a NAS whose
data you can afford Vigyl to touch, behind approval.

## Address and TLS

`TRUENAS_URL` must be `https://`. Plain `http://` is accepted only when you
also set `TRUENAS_ALLOW_PRIVATE_HTTP=true` **and** the address is a private IP
literal (10.x, 172.16-31.x, 192.168.x, 100.64-100.127.x, 127.x, 169.254.x, `fd..`/`fe80..`
IPv6), for example `http://192.168.1.30`. A host name is refused over http even with the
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
      "name": "truenas",
      "command": "vigyl-mcp-truenas",
      "env": { "TRUENAS_URL": "https://nas.home.example", "TRUENAS_API_KEY": "${TRUENAS_API_KEY}" }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only. The scrub (`/pool/scrub/run`) and snapshot
(`/zfs/snapshot`) endpoints follow the v2.0 REST API; newer releases are moving
to a WebSocket API and may rename them.
