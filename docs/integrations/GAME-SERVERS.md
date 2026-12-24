# Game servers: Minecraft and Steam query

Two MCP servers for people who run game servers for friends or a community:

- `vigyl-mcp-minecraft` talks to a Minecraft server over **RCON**: who is
  online and the TPS, and, with your approval, broadcasts, saves, backups,
  kicks, bans and stopping the server.
- `vigyl-mcp-steamquery` asks **Valheim, Rust, ARK, Counter-Strike and other
  Source-query games** for their player count and map (the Steam A2S protocol
  over UDP). It only reads.

**Mod and plugin updates are out of scope.** They change code on the server
and work differently for every loader (Paper, Fabric, Forge, BepInEx); a bad
one can corrupt a world. Update mods yourself, after a backup.

## Minecraft tools

| Tool | Risk | What it does |
|---|---|---|
| `mc_players` | read | Who is online and the player limit (`list`) |
| `mc_tps` | read | Ticks per second over 1, 5, 15 minutes on Paper or Spigot (`tps`); vanilla has none |
| `mc_say` | write | Broadcast a chat message (`say`), 200 characters, never a command |
| `mc_save_all` | write | Write every loaded chunk to disk (`save-all`) |
| `mc_backup` | write | `save-off`, `save-all flush`, archive the world, `save-on` |
| `mc_kick` | destructive | Disconnect one player |
| `mc_ban` | destructive | Ban one player until pardoned |
| `mc_stop` | destructive | Save and shut the server down |

Only `read` tools run without a person; the daemon asks before every other one.
Player names are checked (3-16 letters, digits and `_`) before anything is sent.

### Backups

`mc_backup` takes the world directory **inside the Vigyl workspace** (for
example `server/world`) and writes
`backups/minecraft/<world>-<yyyymmdd-hhmmss>.tar.gz` in the workspace, with
its size and SHA-256. It runs `tar` without a shell; a path outside the
workspace, or a symlink pointing out, is refused. Autosave is turned back on
whatever happens, including when `tar` fails. The game keeps running.

### RCON setup

In `server.properties`:

```
enable-rcon=true
rcon.port=25575
rcon.password=<a long random password>
```

**RCON has no encryption**: the password and every command cross the network
in clear. So `MC_RCON_HOST` must be a private or loopback **IP address**
(`127.0.0.1`, `10.x`, `192.168.x`, ...), never a name. Do not open the RCON port
to the internet; for a remote server, run Vigyl on the same machine or use an
SSH tunnel (`ssh -L 25575:127.0.0.1:25575 you@server`) and point Vigyl at
`127.0.0.1`.

```json
{
  "mcp_servers": [
    {
      "name": "minecraft",
      "command": "vigyl-mcp-minecraft",
      "env": {
        "MC_RCON_HOST": "127.0.0.1",
        "MC_RCON_PORT": "25575",
        "MC_RCON_PASSWORD": "${MC_RCON_PASSWORD}"
      }
    }
  ]
}
```

## Steam query tools

| Tool | Risk | What it does |
|---|---|---|
| `a2s_servers` | read | The game servers you listed |
| `a2s_info` | read | Name, map, players, max players, bots, version |
| `a2s_players` | read | Who is playing: names (some games, like Valheim, leave them empty), score, minutes |

List the servers Vigyl may ask in `A2S_SERVERS`, as `name=host:port` pairs
separated by commas. The port is the **query port** (Valheim: the game port +
1, so usually 2457). A tool names a server from this list and never an
address, so nothing can make Vigyl query another host. A2S carries no
password. Answers split over several packets are refused, not reassembled.

```json
{ "name": "games", "command": "vigyl-mcp-steamquery",
  "env": { "A2S_SERVERS": "valheim=192.168.1.20:2457,rust=203.0.113.5:28015" } }
```

## Not proven yet

Tested against a fake RCON server (TCP) and a fake A2S server (UDP) only.
