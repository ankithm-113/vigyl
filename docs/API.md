# REST API

Vigyl's REST API lets a CI pipeline, a cron job or a script talk to the daemon
over HTTP: run a request, poll for its result, read the server's status and its
metrics. It authenticates with **API keys** you create on the server.

An API key can run requests. **It can never approve one.** A command that needs
approval waits for a person, exactly as it does from Telegram.

## Turn it on

The API is **off by default**. In `vigyl.config.json`:

```json
"api": {
  "enabled": true,
  "host": "127.0.0.1",
  "port": 8475,
  "requests_per_minute": 60
}
```

Then restart: `vigyl stop && vigyl start`. `vigyl api status` shows whether it
is on, where it listens, the rate limit and how many keys exist. If the port is
taken the daemon logs a warning and runs without the API. (Port 8474 is the
webhook server's; the dashboard is on 8473.)

## Keys

Keys are made, listed and revoked with the CLI, on the server. No HTTP endpoint
creates or lists keys.

```sh
vigyl api-key create "github actions" --scope commands:run --scope commands:read --expires 90
vigyl api-key list            # id, name, scopes, created, last used, expiry; never the keys
vigyl api-key revoke key_XXXXXXXXXXXX
```

`create` prints the key **once**. It looks like `vgk_` followed by 43
characters. Only its SHA-256 is stored, in `.vigyl/api-keys.json` (owner-only,
0600, replaced atomically). When each key was last used is kept in
`.vigyl/api-key-usage.json`. The daemon reads the key file on every request,
so a revoked key gets `401` on its next request, with no restart. A key with
`--expires <days>` stops working after that many days; without it, it works
until revoked.

Treat a key like a password: store it in your CI's secret store, never in a
repository.

### Scopes

| Scope | Allows |
|---|---|
| `commands:run` | `POST /v1/commands`, and polling and listing that key's own commands |
| `commands:read` | Polling and listing that key's own commands, **with their output**; `POST /v1/commands/explain` (runs nothing) |
| `status:read` | `GET /v1/status` |
| `metrics:read` | `GET /v1/metrics` |

Any key may also call `POST /v1/tokens` for a short-lived token with a subset of
its scopes. Tokens are the preferred way to give a job access ([TOKENS.md](TOKENS.md)).

There is no `*` or admin scope. Command output appears in a response only for a
key that has `commands:read`; without it the response says `"outputOmitted": true`.
A CI key usually wants `--scope commands:run --scope commands:read`.

## Authentication

Send the key in the `Authorization` header, and only there:

```
Authorization: Bearer vgk_...
```

A key in the query string (`?api_key=...`) is ignored: URLs end up in proxy
logs and shell history. A missing, malformed, unknown, expired or revoked key
all get the same answer, `401` with `WWW-Authenticate: Bearer`, which does not
say which. A key without the scope a request needs gets `403`.

## Endpoints

All responses are JSON with `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`. No CORS header is ever sent, so a web page in
a browser cannot call the API. An unknown path is `404`; a known path with the
wrong method is `405` with an `Allow` header. Each key may make
`requests_per_minute` requests a minute (default 60); then `429` with
`Retry-After`.

In the examples the key is in a variable, never typed inline:

```sh
export VIGYL_API_KEY='<your key>'
BASE=http://127.0.0.1:8475/v1
```

### POST /v1/commands

Scope `commands:run`. Body: `{"command": "..."}`, `Content-Type: application/json`
(otherwise `415`), at most 16 KB (otherwise `413`). `command` is 1-2000
characters on one line; no other key is accepted (`400`). There is no
`approved` or `skipHITL` field.

```sh
curl -sS -X POST "$BASE/commands" \
  -H "Authorization: Bearer $VIGYL_API_KEY" \
  -H 'Content-Type: application/json' \
  --data-raw '{"command":"run the tests"}'
```

The request goes through the daemon's normal entry point: the command policy,
`hitl.require_for`, the self-heal loop, history and the free-tier limit apply
as they do from Telegram (each request counts as a command). Its owner is
`api:<keyId>`.

| Answer | When |
|---|---|
| `200` | Finished: `status` is `completed`, `failed` or `tool_result` |
| `202` `"status": "running"` | Still running after 25 seconds; poll its `id` |
| `202` `"status": "approval_required"` | Needs a person's approval (below) |
| `402` | Over the plan's monthly limit (`upgradeUrl` included) |
| `409` | Another API command, or a command from elsewhere, is running |
| `422` | The command policy refused it; nothing ran |
| `500` | Something broke on the server (the model was unreachable, for example) |

A finished answer:

```json
{
  "id": "cmd_3bQx0hS8mY2kzP1a",
  "status": "completed",
  "request": "run the tests",
  "createdAt": "2026-12-24T10:00:00.000Z",
  "finishedAt": "2026-12-24T10:00:04.000Z",
  "success": true,
  "command": "npm test",
  "exitCode": 0,
  "attempts": 1,
  "output": "..."
}
```

Output is stripped of terminal escapes, redacted like the daemon log (API keys
of other services, bot tokens, webhook secrets), and capped to its last 32 KB
(`"outputTruncated": true` when cut).

### GET /v1/commands/&lt;id&gt;

Scope `commands:run` or `commands:read`. The command's current state, in the
same shape. A key sees only its own commands: another key's id is `404`, the
same as an id that never existed. Commands are kept in memory, the last 50 per
key, and are gone after a daemon restart (the history in `vigyl dashboard`
keeps them).

```sh
curl -sS "$BASE/commands/cmd_3bQx0hS8mY2kzP1a" -H "Authorization: Bearer $VIGYL_API_KEY"
```

`status` is `running`, `approval_required`, `denied`, `expired`, or the
finished status (`completed`, `failed`, `tool_result`, `rejected`,
`limit_reached`, `busy`, `error`).

### POST /v1/commands/explain

Scope `commands:read` (part 2, features 106 and 107). Explains a failed shell
command or a piece of selected text; **nothing is run** and nothing is kept.
The body is strict JSON:

| Field | Meaning |
|---|---|
| `command` | The command that failed (up to 2,000 characters) |
| `exit_code` | 0 to 255 |
| `output` | The last lines it printed, only when the shell's capture is on (up to 8,000 characters) |
| `text` | Selected text, from the browser extension (up to 12,000 characters) |
| `source` | Where the text came from: an http(s) URL with **no query string, fragment or credentials** (refused otherwise) |
| `client` | `zsh`, `bash`, `fish` or `browser` |

`command` or `text` is required; any other field is a `400`. The answer is
`{"status": "explained", "failureType": "...", "explanation": "...", "ran": false}`:
Vigyl's own classification (monitor rules) and, for a command, the risk rating
from code; then the model's explanation, labelled as suggestions. `503` when the
daemon has no explainer. Used by `vigyl shell` ([SHELL.md](SHELL.md)) and the
browser extension ([BROWSER-EXTENSION.md](BROWSER-EXTENSION.md)).

```sh
curl -sS -X POST "$BASE/commands/explain" -H "Authorization: Bearer $VIGYL_API_KEY" \
  -H 'Content-Type: application/json' --data-raw '{"command":"npm test","exit_code":1}'
```

### GET /v1/commands

Scope `commands:run` or `commands:read`. `{"commands": [...]}`: this key's
recent commands, newest first. Output only with `commands:read`.

### GET /v1/status

Scope `status:read`.

```json
{ "version": "0.7.0", "uptimeSeconds": 3600, "plan": "pro", "busy": false,
  "pendingApprovals": 0,
  "agents": { "supervisor": "idle", "machinePeer": "idle", "monitor": "idle", "mcpGuy": "idle" } }
```

No paths, model keys or other settings.

### GET /v1/metrics

Scope `metrics:read`. The same Datadog snapshot the app's metrics widget shows
(a Datadog MCP server must be configured; see `metrics` in
[CONFIGURATION.md](CONFIGURATION.md)). Without one, `503` with
`"error": "not_configured"`; when Datadog cannot be reached, `503` with
`"error": "unavailable"`.

## Approvals: an API key cannot approve

An API key has no person behind it, so it may never say yes, not even to its
own request:

1. When the daemon decides a command needs approval (the model flags it, it is
   destructive, or it matches `hitl.require_for`), nothing runs. The answer is
   `202` with `"status": "approval_required"`, the `approvalId`, the exact
   command and the reasons.
2. The approval is sent to the machine owner's **private** Telegram chats (the
   positive ids in `telegram.allowed_chat_ids`) with the usual Approve / Deny
   buttons, marked with the key's name. Group chats are not asked.
3. The key polls `GET /v1/commands/<id>`. When a person approves, the status
   becomes the result (`completed`, `failed`, ...); when they deny, `denied`;
   when nobody answers within `hitl.timeout_seconds`, `expired`. Nothing runs
   unless a person pressed Approve.

There is no approve endpoint, and the approval store refuses any claim made as
an `api:` owner (the daemon answers that the approval belongs to someone else),
so a stolen key can run only what would run without approval. If no private
Telegram chat is configured, the answer says so and the approval expires.

## Exposure

The API speaks plain HTTP. Keep `api.host` at `127.0.0.1` unless something off
the machine needs it, and then put a **TLS reverse proxy** in front of it
rather than exposing the port:

```
# Caddyfile
vigyl-api.example.com {
    reverse_proxy 127.0.0.1:8475
}
```

nginx works the same way (`proxy_pass http://127.0.0.1:8475;` in a `server`
block with TLS). A tunnel (cloudflared, Tailscale) pointed at the port also
works. Setting `api.host` to anything other than loopback (`0.0.0.0`, a LAN
address) is allowed and logged as a warning when the server starts, because the
key and every command's output then cross the network unencrypted.

The rate limit is per key. Behind a proxy, consider limiting requests per
client address there as well.
