# Policy as code

`<workspace>/.vigyl/policy.json` adds rules to what Vigyl already checks. A rule
can **deny** a command or tool call, **require an approval** for it (optionally
from a given role), or **allow only** some risk levels. It is JSON, not YAML, so
there is no parser dependency.

## What a policy cannot do

A policy only adds restrictions. There is no `allow` action, and nothing in the
file can make Vigyl skip a check it would otherwise make:

- the built-in command blocklist (sudo, `rm -rf /`, mkfs, ...) still refuses;
- the approval rules still ask: `hitl.require_for` keywords, the model's
  "needs approval" flag, and every destructive command;
- the MCP tool gate still asks for every tool that is not read-only, and for
  every tool in Vigyl's always-ask list, whatever the tool says about itself.

`allow_only` and "no rule matched" both mean *carry on with the normal checks*,
never *approved*.

## Precedence

1. **Deny wins.** A matching `deny` rule, or an `allow_only` rule whose `risk`
   list does not include the request's risk, refuses the request wherever it is
   in the file.
2. Otherwise every matching `require_approval` rule applies at once: the
   reasons are shown together and whoever approves must meet the `approvers` of
   each one.
3. Otherwise a matching `allow_only` (with the request's risk in its list) is
   reported, and the normal checks run.

If `policy.json` exists but does not validate, **every command and tool call
is refused** until it is fixed. `vigyl policy validate` shows why. A missing
file means no policy.

## Where it applies

- Shell commands: after the model has parsed the message and the blocklist has
  passed, before the approval classification.
- MCP tool calls the router picks: before the tool gate.
- Custom agents' tool calls: a deny refuses the call; a rule that needs
  approval refuses it too (an agent cannot stop to ask), so run the tool on its
  own to get it approved.
- At approval time: a `deny` added after the request was made still wins when
  someone presses Approve.

Not yet: Kubernetes playbooks, runbook steps and CI heals. Each of their writes
already takes an approval; policy rules do not see them yet.

## Rules

```json
{
  "version": 1,
  "environment": "production",
  "roles": { "slack:T0123:U0456": "admin", "42": "viewer" },
  "rules": [ ... ]
}
```

| Field | Meaning |
|---|---|
| `environment` | this machine's environment; rules with `match.env` see it on every request |
| `roles` | operator-assigned roles by owner key (a Telegram chat id as a string, `slack:<team>:<user>`, a device id) |
| `rules[].id` | letters, digits, `.`, `_`, `-`; unique |
| `rules[].match` | every field given must match (AND); `{}` matches everything |
| `rules[].when` | `{ "inside": "<window>" }` or `{ "outside": "<window>" }` |
| `rules[].action` | `deny`, `require_approval` or `allow_only` |
| `rules[].risk` | `allow_only` only: some of `read`, `write`, `destructive` |
| `rules[].approvers` | `require_approval` only: `role:owner|admin|member|viewer` or `user:<owner key>`; any one entry is enough |
| `rules[].unless_grant` | `require_approval` only: skip this rule while the requester holds that [grant](JIT-ACCESS.md) |
| `rules[].message` | shown to the person (up to 500 characters) |

### match

| Field | Matches |
|---|---|
| `command` | a regex, tested on the command that will run (for a tool: the tool name and its arguments as JSON, so a database tool's `DROP TABLE` is caught too) |
| `tool` | an MCP tool's exact name |
| `intent` | the parsed action (`deploy`, `restart`, `stop`, `check`, `logs`, `build`, `test`, `exec`, `status`) **or** words in the command (`kubectl apply`, `helm upgrade`, `git push`, `restart`, `kill`, ...) |
| `env` | `production`, `staging`, `development` (`prod`, `stage`, `dev` are aliases): from `environment` above **or** the word in the command or tool arguments |
| `role` | the requester's role, exactly |
| `user` | the requester's owner key, exactly |
| `path` | a regex, tested on each argument of the command (or each string in the tool's arguments) |

Matching uses what will actually run, never the model's description of it. When
in doubt a field matches more, not less: every rule is a restriction, so matching
more can only ask more questions.

### Roles

| Requester | Role |
|---|---|
| a Telegram chat on `telegram.allowed_chat_ids`, the local dashboard | owner |
| a team device | its team role (`admin` or `member`) |
| a Slack user | member |
| anyone named in `roles` | that role |
| a REST API key | `api`, whatever `roles` says; it can never approve |
| a CI webhook | `system` |

`role:admin` is met by an admin or the owner (owner > admin > member > viewer).

An approval restricted to admins can be claimed by any admin, not only the
requester's chat: the admin approves it by id from the app, or answers it where
it was sent. The requester can still deny (discard) it.

### Risk

- `read`: only a command this code can see changes nothing: every part of a
  pipeline is a known reader (`ls`, `cat`, `grep`, `git status|log|diff|show`,
  `kubectl get|describe|logs`, `docker ps|logs`, ...), with no redirection,
  `;`, `&&`, `$(...)` or variable assignment. A tool is `read` only when an
  investigation could call it (declared read-only, not a plugin's, not on the
  always-ask list).
- `destructive`: `rm`, `dd`, `DROP TABLE`, `DELETE FROM`, `kubectl delete`,
  `terraform destroy`, `git push --force`, ..., a tool that declares itself
  destructive, or a command the model flagged as destructive.
- `write`: everything else. Unknown is `write`.

### Time windows

`"<days> <HH:MM>-<HH:MM> <IANA time zone>"`, for example
`"Mon-Fri 09:00-18:00 Asia/Kolkata"` or `"Sat,Sun 00:00-24:00 UTC"`. Days are
`Mon` ... `Sun`, as a range (`Fri-Mon` wraps) or a list. The end is exclusive.
A window like `22:00-06:00` crosses midnight and belongs to the day it starts on.
The day and time are read in the named zone with `Intl.DateTimeFormat`, so a
Friday evening in UTC can already be Saturday in Kolkata.

### Regexes

`command` and `path` are JSON strings compiled with `new RegExp(source)`. In
JSON a backslash is written twice: `"drop\\s+table"`. A leading `(?i)`
makes the match case-insensitive. A pattern is refused (and the whole file is
invalid) when it is over 500 characters, uses a backreference, or repeats a
group that itself repeats or alternates (`(a+)+`, `(a|aa)*`, `(?:foo|bar)+`):
the shapes that can take exponential time. This is a simple check that also
refuses some safe patterns; write `(?:foo|bar)` without the repeat. A command or
tool argument over 8192 characters is refused when any rule uses a regex.

## The guide's three examples

```json
{
  "version": 1,
  "rules": [
    {
      "id": "no-prod-drops",
      "match": { "command": "(?i)drop\\s+(table|database)", "env": "production" },
      "action": "deny",
      "message": "DROP is blocked in production. Use a migration."
    },
    {
      "id": "business-hours-deploys",
      "match": { "intent": "deploy", "env": "production" },
      "when": { "outside": "Mon-Fri 09:00-18:00 Asia/Kolkata" },
      "action": "require_approval",
      "approvers": ["role:admin"]
    },
    {
      "id": "readonly-for-viewers",
      "match": { "role": "viewer" },
      "action": "allow_only",
      "risk": ["read"]
    }
  ]
}
```

## Checking a policy

```
vigyl policy validate
vigyl policy test "psql prod -c 'DROP TABLE users'"
vigyl policy test "./deploy.sh production" --intent deploy --role member --at 2026-12-24T20:00:00Z
vigyl policy test "make" --user 42
```

`test` prints the request (role, risk, intents, env), the decision and the rule
id. It does not run anything, and the blocklist and approval rules still apply in
the daemon whatever it says.

Every deny and every policy approval is in the audit log as `policy_decision`.
The file is re-read when it changes; no restart is needed.
