# A2A: Vigyl and other agents

Vigyl speaks the Agent2Agent protocol, version 1.0 over JSON-RPC (see [A2A-STATUS.md](A2A-STATUS.md) for what the spec says). It works in two directions:

- **As a server**, other agents send Vigyl tasks. Off by default.
- **As a client**, `vigyl a2a call` sends a task to another agent, after you say yes.

## Vigyl as an A2A server

Turn it on in `vigyl.config.json`. The endpoint lives on the REST API listener, so `api.enabled` must be on too:

```json
{
  "api": { "enabled": true },
  "a2a": { "enabled": true, "public_url": "https://vigyl.example.com" }
}
```

- `GET /.well-known/agent-card.json` is the public card. It holds the name, the four skills (status, run a request, runbooks, investigate), the Bearer scheme and `<public_url>/a2a`. Nothing about the host is in it beyond the URL you configured. Without `public_url` no card is served. `vigyl a2a card` prints exactly what is published.
- `POST /a2a` is JSON-RPC 2.0 and needs the header `A2A-Version: 1.0`.

### Credentials

A remote agent is an **API key**: `vigyl api-key create "peer" --scope a2a:call --scope commands:run`. `a2a:call` lets the key use the endpoint at all. After that, each skill needs its own scope: `commands:run` to run a request, `status:read` for `status`, and `commands:read` to see command output in results.

### Tasks

`SendMessage` with one text part is a Vigyl request. It runs through the same path as `POST /v1/commands`, under the owner `api:<keyId>`. The task states:

| Vigyl | A2A |
|---|---|
| running | `TASK_STATE_WORKING` |
| needs approval | `TASK_STATE_INPUT_REQUIRED` (the approval goes to the owner's Telegram) |
| approved and finished | `TASK_STATE_COMPLETED` / `TASK_STATE_FAILED` |
| denied | `TASK_STATE_REJECTED` |
| nobody approved in time | `TASK_STATE_FAILED` |

Poll with `GetTask`. `CancelTask` answers TaskNotCancelable. Streaming, push notifications and `ListTasks` are not offered.

### A remote agent can never approve

- The input an INPUT_REQUIRED task waits for is a person's, on Vigyl's side. A message sent back into that task (`message.taskId`) is refused.
- `/approve`, `/deny`, `/yes`, `/no` and `/reject` as a request are refused before they reach the daemon.
- `a2a-server.ts` has no approval store, no `approve()` and no delegate list (a test checks the source).
- Even if a request got past all that, `hitl.ts` refuses every approval claimed by an `api:` owner.

Every task received is in the audit log (`a2a_task`).

## Calling another agent

```
vigyl a2a call https://peer.example.com "triage the 502s on api" --skill triage --time-limit 15 --cost-cap 2 --token-env PEER_TOKEN
```

1. The card is fetched over https only. Redirects are not followed and the size is capped. The card's JSON-RPC interface must be https **on the card's own origin**, or the call is refused, so a card cannot send your token to another host.
2. You see the agent, its skills, the auth it asks for, where the task goes and the contract. Nothing is sent until you answer yes at the terminal. There is no flag that answers for you, and with no terminal the command stops.
3. The task goes out with a delegation contract ([DELEGATION.md](DELEGATION.md)). Vigyl polls until the task finishes, the time limit runs out, or you run `vigyl delegations cancel <id>`.
4. The answer is printed **fenced as untrusted data**. Nothing in it runs. To act on it, ask Vigyl, and Vigyl's approvals apply. If the remote asks for input, Vigyl stops and does not answer for you.

`--token-env` takes the *name* of an environment variable. The token is sent as `Authorization: Bearer` and never printed.
