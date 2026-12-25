# Agent identities

Every Vigyl agent has its own identity, so the audit log says which agent did
what, and which person approved it (part 3, features 135 and 137).

## The ids

| Id | What it is |
|---|---|
| `agent:supervisor` | the model that turns a request into a command; also the second-opinion reviewer |
| `agent:executor` | the machine peer that runs shell commands |
| `agent:monitor` | health checks, deploy watch, certificate renewals, built-in health |
| `agent:mcp-guy` | routed MCP tool calls |
| `agent:investigate` | read-only investigations |
| `agent:schedules`, `agent:workflows` | unattended runs |
| `agent:playbooks` | runbooks and Kubernetes playbooks |
| `agent:ci-heal` | CI heals |
| `agent:gateway` | the MCP gateway (feature 128), when it exists |
| `agent:custom.<name>` | a custom agent from `.vigyl/agents/<name>.json` |

Custom agents have the `custom.` prefix, so a custom agent named `supervisor`
can never take the supervisor's id, key or passport.

### Schedules and workflows

A scheduled job's request is sent as `agent:schedules` and a workflow's request
step as `agent:workflows`, so their `command_run`, `policy_decision` and
approval entries name them, and an approval says "approved by <person> for
agent:schedules". Their own passport applies to them, and so does the
passport of the agent the path would otherwise use (`agent:executor` for a
shell command, `agent:mcp-guy` for a routed tool call): each passport can only
make the request stricter, so a narrow `agent:executor` passport still binds a
schedule, and a wide `agent:schedules` passport lifts nothing. The check runs
again when the approval is used. Unattended runs keep every rule they had:
no slash commands, nothing destructive, and anything that is not read-only
asks a person.

```
vigyl agents identities
```

This lists every id with its Ed25519 public key (raw, base64url) and key id. It
also lists the daemon's own issuer key (`vigyl:issuer`), which signs
short-lived tokens ([TOKENS.md](TOKENS.md)) and passports
([PASSPORTS.md](PASSPORTS.md)).

## The keys

Keys are created the first time they are needed, in
`<workspace>/.vigyl/agents/keys/<name>.json`. The directory is 0700 and each
file is 0600. A file is created with an exclusive link, so two processes never
end up with two keys. A key file is refused, never replaced, when:

- other users can read it (fix it with `chmod 600`),
- its public key does not match its private key, or
- it holds another agent's id.

No command prints a private key. Rotation is by hand: stop the daemon, move
the file away, start again. The new key is made on first use. Rotating the
issuer key invalidates every passport it signed, so issue them again.

## In the audit log

Every entry an agent causes has a top-level `agent` field beside the human
`actor`. A command that was approved and then run has `actor` = the person who
approved it and `agent` = `agent:executor`. When the caller does not name the
agent, the log works it out from the event type (`command_run` is
`agent:executor`, or `agent:mcp-guy` when the request was answered by a tool;
`ci_heal` is `agent:ci-heal`, and so on). Approvals, devices and config changes
are human events and have no agent.

The field is included in the entry's hash when it is present. Older entries
without it hash exactly as before, so `vigyl audit verify` still passes on
existing logs. CSV exports add an `agent` column at the end.

## "Approved by ... for agent:..."

When a person approves, the progress line and the `approval_granted` entry's
`detail.approved` say `approved by <who> for agent:<name>`.

## Sending the identity to other systems (opt-in)

Some APIs reject headers or fields they do not recognise, so nothing is sent
unless you turn it on for each server:

```json
{ "mcp_servers": [{ "name": "internal-tools", "command": "node", "args": ["server.js"], "agent_identity": true }] }
```

With `agent_identity: true`, each `tools/call` to that server carries in
`_meta`:

- `dev.vigyl/agent`: the agent id, and
- `dev.vigyl/delegation`, after a human approval: a delegation token
  ([TOKENS.md](TOKENS.md#delegation)) with `sub` = the person who approved,
  `act.sub` = the agent, `aud` = `mcp:<server>`, and at most 15 minutes of
  life.

For HTTP callers, the same facts go in the `X-Vigyl-Agent` and
`X-Vigyl-On-Behalf-Of` headers (`agentHeaders()` in `agent-identity.ts`). They
are sent only where the caller passes `optIn: true`.
