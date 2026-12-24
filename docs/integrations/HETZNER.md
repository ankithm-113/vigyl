# Hetzner Cloud MCP server

`vigyl-mcp-hetzner` reads servers and snapshot images and, with your approval,
creates snapshots, reboots, powers servers on or off and rebuilds them. It only
talks to `https://api.hetzner.cloud/v1`; the token goes in a header and
redirects are never followed.

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `hz_list_servers` | read | Servers, optionally by name or label selector |
| `hz_server` | read | One server: status, type, datacenter, IPs, protection, labels |
| `hz_list_images` | read | Snapshot images of one server or of the project |
| `hz_create_snapshot` | write | Create a snapshot, labelled `source=vigyl` |
| `hz_reboot` | write | Soft reboot (ACPI) |
| `hz_poweron` | write | Power on |
| `hz_poweroff` | destructive | Hard power off |
| `hz_rebuild` | destructive | Rebuild from an image. **This wipes the disk.** |

A rebuild reply contains the new root password; the server never returns it
to the model. Turn on Hetzner's rebuild and delete protection for servers that
must never be rebuilt: the API then refuses, whatever Vigyl asks.

Only `read` tools run without a person; the daemon asks before every other one.

## Token (least privilege)

Hetzner tokens belong to one project and are either **Read** or **Read &
Write** (Project, Security, API Tokens):

- Use a **Read** token if Vigyl should only look. The write tools then fail
  with HTTP 403.
- Use **Read & Write** only for a project that holds just the servers Vigyl
  may act on.

## Configuration

```json
{
  "mcp_servers": [
    {
      "name": "hetzner",
      "command": "vigyl-mcp-hetzner",
      "env": { "HCLOUD_TOKEN": "${HCLOUD_TOKEN}" }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
