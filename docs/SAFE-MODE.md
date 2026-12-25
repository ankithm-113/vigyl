# Safe mode for juniors and contractors

Give a person the role `junior` or `contractor` and they can run read-only
actions, and whatever else you allow, on their own. Everything else is not
refused: it waits for an admin to approve it.

## Giving the role

In `.vigyl/policy.json`, by owner key (a device id, a Telegram chat id, or
`slack:<team>:<user>`):

```json
{
  "version": 1,
  "roles": { "a1b2c3d4": "junior", "slack:T012:U345": "contractor" },
  "rules": []
}
```

Check it with `vigyl policy validate`. The team list in the app still shows
them as members; the policy role is what counts.

## What they may run

```json
"safe_mode": {
  "allow": ["^npm (test|run lint)$", "^git (status|log)", "tool:db_list_users"],
  "allow_read": true,
  "escalate_to": ["role:admin"]
}
```

- Read-only actions (`allow_read`, on by default): commands Vigyl can see
  change nothing (`ls`, `df`, `git status`, ...) and tools that may be
  called by an investigation.
- Each `allow` entry: a regular expression over the command (the same
  checked patterns as policy.json), or `tool:<name>` for one MCP tool.
- Anything else becomes an **approval** whose reason says "safe mode", and
  only someone who meets `escalate_to` (an admin or the owner by default)
  may approve it. The junior cannot approve their own request, from any
  device.

An allowed action is not a pass: it still goes through the blocklist, the
approval rules, the tool gate and every rule in policy.json. A `deny` rule
still refuses it, and a destructive action still needs the app.

## How it works

Safe mode is two policy rules, `safe-mode-junior` and `safe-mode-contractor`,
put in front of your own. Each is an `allow_only` rule that, instead of
refusing what it does not allow, turns it into a `require_approval` with the
`escalate_to` approvers. A grant (`unless_grant`) cannot lift it. An
`allow` entry that does not compile, or an `escalate_to` entry a junior
could meet (`role:junior`, `role:viewer`), is ignored with a warning in the
log: safe mode only ever gets stricter.

It covers commands and MCP tool calls, which is what the policy layer sees.

## Configuration

| Field | Default | Notes |
|---|---|---|
| `safe_mode.allow` | `[]` | up to 100 patterns or `tool:<name>` |
| `safe_mode.allow_read` | `true` | |
| `safe_mode.escalate_to` | `["role:admin"]` | `role:owner`, `role:admin`, `role:member` or `user:<owner key>` |
