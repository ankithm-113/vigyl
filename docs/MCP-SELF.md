# Vigyl as an MCP server (`vigyl-mcp-self`)

`vigyl-mcp-self` lets Claude Desktop, Cursor, VS Code or any MCP client use
Vigyl: ask for things, check on them, run runbooks, see incidents. It talks
to the daemon's REST API, so every call meets the same policy file,
`mcp_access`, tool gate and approvals as a request from Telegram.

**It cannot approve anything.** It has no approve or deny tool, no tool takes
an approval id, and it refuses requests that start with `/`. The API files
every request under the key (`api:<keyId>`), and the approval store refuses
any approval claimed by a key. When something needs a person, the tool
answers `waiting_for_a_person`. The machine owner is asked in the app or the
chat, and the agent can check later with `vigyl_check_request`.

## Tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `vigyl_status` | read | Version, uptime, plan, busy, pending approvals |
| `vigyl_run_request` | write | A request in plain words; approval rules apply |
| `vigyl_check_request` | read | The state of an earlier request |
| `vigyl_list_runbooks` | read | Runbook ids |
| `vigyl_runbook_dry_run` | read | Walks a runbook without running anything |
| `vigyl_run_runbook` | write | Runs a runbook; each write step waits for approval |
| `vigyl_incidents` | read | Recent incidents |

## Set up

1. Turn on the API in `vigyl.config.json` (`"api": { "enabled": true }`) and restart the daemon.
2. Make a key: `vigyl api-key create --name claude-desktop --scope commands:run --scope status:read`
   (add `--scope commands:read` to see command output).
3. Add the server to the client, with the key in its environment.

### Claude Desktop

In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "vigyl": {
      "command": "npx",
      "args": ["-y", "-p", "@vigylx/mcp-servers", "vigyl-mcp-self"],
      "env": { "VIGYL_API_KEY": "<the key from step 2>", "VIGYL_API_URL": "http://127.0.0.1:8475" }
    }
  }
}
```

### Cursor

In `.cursor/mcp.json` (project) or `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "vigyl": {
      "command": "npx",
      "args": ["-y", "-p", "@vigylx/mcp-servers", "vigyl-mcp-self"],
      "env": { "VIGYL_API_KEY": "<the key>" }
    }
  }
}
```

VS Code (`.vscode/mcp.json`) takes the same `command`, `args` and `env` under
`"servers"`.

`VIGYL_API_URL` defaults to `http://127.0.0.1:8475`. It must be `https://`
unless it points at this machine, because the key goes with every request.
The key lives in the client's config file, so keep that file private, and
revoke the key (`vigyl api-key revoke <id>`) if it leaks.
