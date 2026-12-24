# Home Assistant MCP server

`vigyl-mcp-homeassistant` reads entity states and history and, with your
approval, calls services such as `light.turn_on`, but only for the domains you
allow. It talks only to the Home Assistant API at `HA_URL` (`/api`).

## Tools

| Tool | Risk | What it does |
|---|---|---|
| `ha_states` | read | Entity states, optionally of one domain |
| `ha_history` | read | State changes of one entity, at most the last 24 hours |
| `ha_call_service` | write | Call `<domain>.<service>` on listed entities |

## The domain allow-list

`HA_ALLOWED_DOMAINS` is a comma-separated list; unset means `light,switch`.
A call to any other domain is refused before anything is sent. `lock` and
`alarm_control_panel` get their own refusal: they open doors and disarm a
home, so they are called only if you list them yourself, and even then every
call waits for your approval.

Targets go only through `entity_ids`, and each entity must belong to the
called domain, so `light.turn_on` cannot reach `lock.front_door`, and the
generic `homeassistant` domain is refused unless listed. `area_id`,
`device_id` and other targets in `data` are refused, since they would reach
entities of any domain.

## Token (least privilege)

Create a dedicated, **non-administrator** Home Assistant user for Vigyl and a
long-lived access token for it (its Profile, Security). Home Assistant tokens
cannot be scoped to entities, so the allow-list above is the real limit:
keep it short.

## Address and TLS

`HA_URL` must be `https://`. Plain `http://` is accepted only when you
also set `HA_ALLOW_PRIVATE_HTTP=true` **and** the address is a private IP
literal (10.x, 172.16-31.x, 192.168.x, 100.64-100.127.x, 127.x, 169.254.x, `fd..`/`fe80..`
IPv6), for example `http://192.168.1.40:8123`. A host name is refused over http even with the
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
      "name": "homeassistant",
      "command": "vigyl-mcp-homeassistant",
      "env": {
        "HA_URL": "https://ha.home.example",
        "HA_TOKEN": "${HA_TOKEN}",
        "HA_ALLOWED_DOMAINS": "light,switch,fan"
      }
    }
  ]
}
```

## Not proven yet

Tested against a fake API only.
