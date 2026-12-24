# Second opinion

Before any destructive action is put to you for approval, a second,
independent model pass reviews the plan: your request, the command (or tool
call), the first model's description and why it needs approval, all fenced as
data. It uses its own prompt and, if you set `llm.agents.reviewer`, its own
model.

It answers `{ ok, concerns[], block }`, and what it can do is one-sided:

| Answer | What happens |
|---|---|
| `block: true` | the action is refused, with the concerns shown; nothing waits for approval |
| concerns, not blocking | the concerns are added to the approval card |
| `ok`, no concerns | the card says "no concerns found"; **you still approve or deny** |
| no answer, an error, or slower than `second_opinion.timeout_seconds` | the card says "second opinion unavailable" and the approval is still required |

It can block, never approve. There is no outcome that runs anything or skips
the approval: "no concerns" is not "go ahead", and a reviewer whose text says
"approved" changes nothing.

## What counts as destructive

Any of: the Supervisor's own flag, the runbook classifier (`rm`, `kubectl
delete`, `terraform destroy`, `DROP TABLE`, ...), or the policy's destructive
patterns. If the model said a command was harmless but Vigyl's own checks find
it destructive, it asks anyway, with the reason "Vigyl's own check finds it
destructive".

Reviewed: shell commands from a request, routed MCP tool calls whose tool
declares itself destructive, and a custom agent's destructive tool calls.
Runbook steps, workflow steps, CI heals and Kubernetes playbooks keep their
own approval paths and are not reviewed yet.

## Settings

```json
{
  "second_opinion": { "enabled": true, "timeout_seconds": 30 },
  "llm": { "agents": { "reviewer": "anthropic:claude-haiku-4-5" } }
}
```

`enabled: false` skips the review; the approval itself is unaffected. Without
`llm.agents.reviewer` the Supervisor's model is used, with the reviewer's
prompt. Every block and every unavailable review is in the audit log
(`second_opinion`).
