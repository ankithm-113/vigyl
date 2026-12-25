# Short-lived tokens

Use short-lived tokens instead of handing a standing API key to every job
(part 3, feature 136). A pipeline keeps its API key in one secret store. For
each job it trades the key for a token that lasts at most 15 minutes and can
do less than the key. If the token leaks, it stops working on its own.

Plain API keys keep working exactly as before ([API.md](API.md)). Short-lived
tokens are the preferred way.

## Getting one

```
curl -sS -X POST "$VIGYL_URL/v1/tokens" \
  -H "Authorization: Bearer $VIGYL_API_KEY" -H 'Content-Type: application/json' \
  --data-raw '{"scopes":["commands:run"],"ttl_seconds":300,"task":"deploy-1234"}'
```

```json
{ "token": "<a JWT>", "token_type": "Bearer", "expires_in": 300, "expires_at": "...", "scope": "commands:run", "task": "deploy-1234" }
```

| Field | Default | Rule |
|---|---|---|
| `scopes` | all of the key's scopes | must be a subset of the key's scopes; asking for more is refused (400) |
| `ttl_seconds` | 300 | 1 to 900 |
| `task` | none | optional, 1-128 of `A-Z a-z 0-9 . _ : -`, recorded in the token |

Send the token exactly where a key goes: `Authorization: Bearer <token>`. The
request is filed under the key's id, so it sees the same commands and shares
the same rate limit.

## When it stops working

- At `exp`. There is no refresh: mint another one.
- When its key is revoked (`vigyl api-key revoke`, `vigyl nhi revoke`) or
  expires. The key is looked up again on every request.
- If the key no longer has every scope the token names.

A token cannot mint another token (403). Only the key can.

## What it is

A JWT signed with the daemon's issuer key (`vigyl agents identities` shows the
public key), using `alg: "Ed25519"` (RFC 9864). The claims are:

| Claim | Value |
|---|---|
| `iss` | `vigyl:issuer` |
| `sub` | `api:<key id>` |
| `aud` | `vigyl` |
| `client_id` | the key id (RFC 8693) |
| `scope` | space-separated scopes (RFC 8693 / RFC 6749) |
| `iat`, `nbf`, `exp` | `exp - iat` is at most 900 |
| `jti` | `tok_...` |
| `task` | optional |

Every token minted is audit-logged as `agent_identity` with
`detail.step: token_minted`. The token itself is never logged.

## Delegation

When an agent acts after a person approved it, and the server it calls opted
in ([AGENT-IDENTITY.md](AGENT-IDENTITY.md#sending-the-identity-to-other-systems-opt-in)),
the call carries a delegation token in the RFC 8693 form:

```json
{ "iss": "vigyl:issuer", "sub": "<the person who approved>", "act": { "sub": "agent:mcp-guy" }, "aud": "mcp:<server>", "exp": "..." }
```

Delegation tokens are for third parties only. Vigyl's own API refuses them,
because they carry `act` and their audience is not `vigyl`. Vigyl never chains
actors: there is only ever one `act`.

## The gateway

The verifier (`ApiCredentials` in `agent-tokens.ts`) does not depend on the
REST server. The MCP gateway (feature 128) can accept the same tokens by
calling `authenticate()`.
