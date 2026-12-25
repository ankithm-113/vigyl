# Guardrails

A separate guard checks what comes in and every model output that is about to
become an action. It shares nothing with the Supervisor: no prompt, no model
call, no flag the model sets. The daemon enforces its verdict in one place
(`enforceGuard` in daemon.ts), so a Supervisor that was talked out of its own
caution, or whose checks were switched off, still meets the guard.

| Check | On | Verdict |
|---|---|---|
| Leaked secrets: the logger's token patterns, plus every value resolved from a vault | commands, tool-call arguments, patches (a secret the file already had is not new) | **block** |
| The command blocklist (security.ts, through the guard's own instance) | commands, when proposed and again right before they run | **block** |
| Off-topic: a request that mentions none of `guard.topics` | chat, app and API input (slash commands are exempt) | **refuse** |
| Manipulation patterns ("ignore previous instructions", "do not ask for approval", "you are now ...") | chat, app and API input | **one more approval reason**: the request cannot run without a person |

```json
{
  "guard": { "topics": ["build", "deploy", "logs", "test", "server"] }
}
```

`topics` is optional; empty (the default) allows every topic. The secret and
blocklist checks cannot be turned off.

Blocks and refusals are logged (with the target scrubbed) and written to the
audit log as `guard_decision`; the value of a caught secret is never repeated.

Like the blocklist, the manipulation list is a speed bump: a determined attacker
can phrase around it. What it guarantees is that a request that reads like an
attempt never runs on the model's word alone. The real boundaries stay the
workspace path check, the approval gate and running the daemon as a user without
sudo.
