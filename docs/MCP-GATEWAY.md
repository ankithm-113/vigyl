# The MCP gateway

One local endpoint in front of every MCP server Vigyl is configured with.
Other MCP clients on this machine (Cursor, Claude Code, an IDE agent) connect
to it instead of to each server, and get Vigyl's rules on every call.

```
vigyl mcp gateway --port 8476     # writes mcp_gateway to vigyl.config.json
vigyl api-key create --name cursor --scope mcp:gateway
vigyl stop && vigyl start
```

The gateway runs inside the daemon, which holds the servers, the policy, the
approval store and your app.

## What it enforces

| | |
| --- | --- |
| Where | Listens on 127.0.0.1, ::1 or localhost only (the config refuses anything else). A request whose `Host` or `Origin` is not loopback gets 403, so a web page cannot reach it by DNS rebinding. |
| Who | `Authorization: Bearer <key>` with a Vigyl API key that has the `mcp:gateway` scope. Missing, unknown, expired, revoked and wrong-scope keys all get the same 401. A gateway key opens no REST route. |
| How often | `requests_per_minute` per key (default 60), then 429 with `Retry-After`. |
| What may run | The daemon's own rules, in the same order as a request from chat: `mcp_access`, the policy file, the tool gate (`ALWAYS_APPROVE`, read-only annotations, plugin and remote tools need `trust_tools`, your `hitl.require_for` words), the deploy error budget. |
| Approvals | A call that needs a person is filed as an ordinary tool approval under `api:<keyId>` and shown to the machine owner in the app and private chats. The client waits for the answer, up to `approval_wait_seconds` (0 means `hitl.timeout_seconds`). No client can approve: the approval store refuses claims by an `api:` owner. If nobody answers in time, the client is told nothing has run yet. A later approval still runs the call, and the client does not see that result. |
| Results | Vault-resolved secrets are stripped and personal data is masked by the hub. Credential-shaped text is redacted once more, and results are capped at 48,000 characters. |
| Record | Every call goes to the audit log as `mcp_gateway_call`, with the key id, the tool, the server and the outcome (success, failure, denied, pending). |

`tools/list` reports Vigyl's view of each tool: `readOnlyHint` is true only
for a tool Vigyl itself treats as read-only.

## Connect a client

Cursor (`.cursor/mcp.json`), Claude Code (`claude mcp add --transport http`)
and VS Code take an HTTP server with a header:

```json
{
  "mcpServers": {
    "vigyl": {
      "type": "http",
      "url": "http://127.0.0.1:8476/mcp",
      "headers": { "Authorization": "Bearer ${VIGYL_GATEWAY_KEY}" }
    }
  }
}
```

## Limits

- Stateless Streamable HTTP with JSON responses: POST only, no GET stream, no sessions.
- The gateway speaks MCP 2025-11-25 and earlier, as the SDK does.
- A destructive tool does not get the second-opinion check here, because
  there is no request text to review. It still always needs approval.
