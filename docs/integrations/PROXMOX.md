# Proxmox VE MCP server

`vigyl-mcp-proxmox` reads nodes, VMs, containers and storage and, with your
approval, starts, shuts down, reboots and hard-stops guests and deletes
snapshots. It talks only to the Proxmox API at `PROXMOX_URL` (`/api2/json`).

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `pve_nodes` | read | Nodes: status, CPU, memory, disk, uptime |
| `pve_guests` | read | VMs (qemu) and LXC containers of one node |
| `pve_storage` | read | Storage of one node: type, used, total, available |
| `pve_start` | write | Start a stopped guest |
| `pve_shutdown` | write | Clean shutdown (the guest may refuse or take a while) |
| `pve_reboot` | write | Clean reboot |
| `pve_stop` | destructive | Hard stop, like pulling the plug: unsaved data can be lost |
| `pve_delete_snapshot` | destructive | Delete one snapshot. It cannot be brought back |

Arguments are checked before anything is sent: node names, `kind` is `qemu`
or `lxc`, `vmid` an integer from 100, snapshot names as Proxmox allows them.

## Token (least privilege)

Create an API token (Datacenter, Permissions, API Tokens) for a dedicated user
such as `vigyl@pve`, with **Privilege Separation** on, and give the token only
the roles it needs:

- `PVEAuditor` on `/` if Vigyl should only look. The write tools then fail
  with HTTP 403.
- To act, add `PVEVMUser` (power actions) on the pool or the guests Vigyl may
  touch, and `VM.Snapshot` for snapshot deletes. Never `Administrator`.

## Address and TLS

`PROXMOX_URL` must be `https://`. Plain `http://` is accepted only when you
also set `PROXMOX_ALLOW_PRIVATE_HTTP=true` **and** the address is a private IP
literal (10.x, 172.16-31.x, 192.168.x, 100.64-100.127.x, 127.x, 169.254.x, `fd..`/`fe80..`
IPv6), for example `http://192.168.1.20:8006`. A host name is refused over http even with the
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

Proxmox ships with a self-signed certificate on port 8006: use
`NODE_EXTRA_CA_CERTS` with `/etc/pve/pve-root-ca.pem` copied from the node.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "proxmox",
      "command": "vigyl-mcp-proxmox",
      "env": {
        "PROXMOX_URL": "https://pve.home.example:8006",
        "PROXMOX_TOKEN_ID": "vigyl@pve!ops",
        "PROXMOX_TOKEN_SECRET": "${PROXMOX_TOKEN_SECRET}"
      }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
