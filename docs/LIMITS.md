# Budget and loop limits

Every task (a command, a self-heal run, a runbook, a workflow, an investigation)
has hard caps. Hitting any of them stops the task cleanly, records why, and tells
you (an alert in the app and chats, and `task_limit` in the audit log). It never
continues past a cap.

```json
{
  "limits": {
    "retries": 3,
    "model_calls": 20,
    "tokens": 200000,
    "minutes": 15,
    "usd": 1,
    "per_kind": { "heal": { "model_calls": 10 }, "workflow": { "minutes": 60 } }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `retries` | 3 | Self-heal retries. The hard 3 in self-heal.ts stays: this can only lower it. |
| `model_calls` | 20 | Model calls per task. |
| `tokens` | 200000 | Tokens per task, as the provider reports them. |
| `minutes` | 15 | Wall time per task. |
| `usd` | 1 | Estimated dollars per task, priced like [the monthly budget](CONFIGURATION.md) (`llm.budget.prices` wins). |
| `per_kind` | none | Any of the above per `command`, `heal`, `runbook`, `workflow`, `investigation`. |

The `limits` block is optional; without it the defaults apply.

## How it stops

- Every model call made while a task runs is checked first and counted after. A
  call that crosses a cap runs (its cost is only known afterwards); nothing after
  it does. Later calls fail with a "stopped: ... limit" message.
- Self-heal checks before every run and after every model call, and stops with
  `limit_reached`.
- Runbooks and workflows check before every step; the step is not run.
- When the time is up, the task is marked at once (you are told then), and a
  running command of a command or self-heal task is stopped.

Tasks nest: a workflow's request step is a command inside the workflow, and counts
against both. The monthly spend cap ([llm-budget](CONFIGURATION.md), `vigyl llm
spend`) applies on top.
