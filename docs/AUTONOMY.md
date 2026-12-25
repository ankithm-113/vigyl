# Autonomy levels

> **Destructive actions always ask a person. At every level, L0 to L4, with no exception.**
> Deleting, stopping, killing, flushing, purging, rolling back, restoring: Vigyl asks first, every time.
> No setting, level, proposal or rule in this file changes that.

Each service and action type has an autonomy level. Everything starts at **L1**, which is
how Vigyl has always behaved: anything that is not a read asks you.

| Level | Name | What runs without asking |
|---|---|---|
| L0 | observe only | nothing; Vigyl proposes nothing for the service (your own requests still ask) |
| **L1** | **suggest (the default)** | reads only; every write asks |
| L2 | act on safe things | the safe list: `restart_stateless`, `cache_clear`, `log_rotate`, `ci_retry`, then it tells you |
| L3 | act and notify | L2, plus the action types in the service's `act_on` list (vigyl.config.json), then it tells you |
| L4 | full autonomy within limits | any non-destructive action, within the hourly limit, then it tells you |

## Action types

Vigyl works out the action type from the tool, never from what the model says about it:

- `destructive`: the tool declares itself destructive, or its name says delete, destroy, drop,
  flush, terminate, purge, wipe, truncate, remove, prune, revoke, rollback, restore, reset, kill,
  stop, shutdown, deallocate, abort, `*_all`, ...; or a command in its arguments is destructive.
  Over-matching is on purpose: it only ever means "ask".
- `read`: the tool says it is read-only, is not a plugin or remote tool, and is not one Vigyl always asks before.
- `restart_stateless` (a restart of a service you marked `stateless`), `restart`, `cache_clear`,
  `log_rotate`, `ci_retry`, `scale`, `deploy`, and `write` for everything else.

The service is the call's `service`, `deployment`, `container`, `app` or `workload` argument, or
else the MCP server's name. Approval cards show both.

## Where it is decided

There is one decision point: the tool path (`tryTool`), after every other check has run. A write
skips its approval only when **all** of these hold (`decideAutonomy` in `autonomy.ts`):

1. it is not destructive;
2. the level for the service and action type allows it;
3. the only reasons it was going to ask were "this is a write" (`the tool is not read-only`,
   `Vigyl always asks before this tool`). **Any** other reason keeps the approval: a policy
   `require_approval`, suspicious content (injection), low confidence, a guardrail, a second
   opinion's concerns, the error budget, a high change risk, your `hitl.require_for` keywords, an
   untrusted plugin;
4. no two-person rule matches it, and its action type is not in `autonomy.step_up_for`;
5. nothing in its arguments matches the command blocklist;
6. a person asked (not an API key, a webhook, a schedule, a workflow or another agent);
7. the model's confidence, when it gives one, is at least `autonomy.min_confidence`;
8. the service has had fewer than `autonomy.max_actions_per_hour` autonomous actions this hour.

Policy `deny`, `mcp_access` and the blocklist refuse before this point is reached, so no level
can get past them. Shell commands the model writes never run autonomously: autonomy only applies
to tool calls, where the action type is known.

Every approval card says the level and why it asked, for example
`autonomy: L1 suggest for web / restart (L1 suggest for web / restart)` or
`autonomy: L4 full autonomy within limits for web / write (another check asked for a person: ...)`.

## Autonomous actions are audited as autonomous

Each one writes an audit entry of type `autonomy` with `detail.step: "autonomous_action"`,
`detail.autonomous: true`, the level (`"L2"`), the rule that allowed it, the service and the
action type, and an info alert tells you what ran. A failed autonomous action lowers its level
at once ([earned trust](EARNED-TRUST.md)).

## Changing a level

```
/autonomy                              levels other than L1, and pending raises
/autonomy web                          one service
/autonomy set web cache_clear L2       ask for a raise (pending) or lower now
/autonomy approve au_1a2b3c4d          an admin applies a pending raise
/autonomy deny au_1a2b3c4d

vigyl autonomy show [service]
vigyl autonomy set web cache_clear L2
vigyl autonomy approve au_1a2b3c4d     at the machine's terminal: the machine owner
vigyl autonomy deny au_1a2b3c4d
```

- **Raising above L1 is itself an approval.** `set` only files a pending change; an admin
  applies it with `approve`. Members can ask; API keys, webhooks and other agents cannot approve.
- With `autonomy.step_up: true`, chat has no step-up, so raises can only be approved with
  `vigyl autonomy approve` at the machine (which counts as the owner and the step-up).
- Lowering, and going back to L1, apply at once: they only restrict.
- A pending raise expires after 24 hours, and is dropped when the level changes underneath it.
- No level above L1 can be stored for `destructive` (or `read`); the store refuses it and reads
  such a line as L1.

Levels live in `<workspace>/.vigyl/autonomy.json` (mode 0600). A file that does not parse reads
as "everything L1" and is never written over until you fix or remove it.

## The app

Approval cards in the app, Telegram, Slack, Discord, Teams and the dashboard show the autonomy
line. `/autonomy` works from the app's command bar. The app's server screen does not list levels
yet: its `/server` reply is checked key by key, so a new field would make older apps reject it.

## Configuration

```json
{
  "autonomy": {
    "max_actions_per_hour": 5,
    "min_confidence": 0.8,
    "step_up": false,
    "step_up_for": [],
    "services": {
      "web": { "stateless": true, "act_on": ["scale"] }
    }
  }
}
```

`act_on` may list `restart_stateless`, `restart`, `cache_clear`, `log_rotate`, `ci_retry`, `scale`,
`deploy` and `write`; never `read` or `destructive`. `max_actions_per_hour: 0` turns autonomous
actions off everywhere. See also [EARNED-TRUST.md](EARNED-TRUST.md), [INVESTIGATORS.md](INVESTIGATORS.md),
[PREDICTIONS.md](PREDICTIONS.md), [CHANGE-RISK.md](CHANGE-RISK.md) and [GAMEDAY.md](GAMEDAY.md).
