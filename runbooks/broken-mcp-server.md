---
id: broken-mcp-server
title: MCP server broken or missing tools
triggers: ["mcp server disconnected", "tool not found", "is not a tool this daemon knows about", "mcp error -32000", "failed to start: startup failed"]
owner: platform-team
service: vigyl
---
# MCP server broken or missing tools

A tool Vigyl used to offer is gone, or every call to one server fails. Usually
the server's binary is missing after an upgrade, a variable it needs is unset,
or its upstream rejects the token.

Change `github` to the server that is failing. Nothing here prints a token.
Step 7 assumes the daemon runs as a systemd unit named `vigyl`; otherwise
run `vigyl stop` and `vigyl start` in your own terminal.

1. [read] What Vigyl itself sees (servers, variables by name, connections): `vigyl doctor`
2. [read] The daemon's state and the servers it connected: `vigyl status`
3. [read] Is the server's binary on the PATH: `command -v vigyl-mcp-github`
4. [read] Which Node runs the servers (they need 20 or later): `node --version`
5. [read] The daemon's last errors about the server: `vigyl logs --tail 100`
6. [write] Reinstall the servers at the daemon's version: `npm install -g @vigylx/mcp-servers`
7. [write] Restart the daemon (run as the vigyl service) so it connects every server again: `systemctl restart vigyl`
8. [read] Confirm the tools are back: `vigyl doctor`

Afterwards: if the upstream rejected the token (HTTP 401 in the logs), make a
new token, put it in .env and restart again.
