# Reasoning trail

For each action the audit log records, the reasoning trail keeps what led to it: the inputs the
model saw, the tool calls made and what came back, the commands run, and a short summary of the
reasoning in the model's own words. The audit entry links to it by `detail.trailRef`.

On by default, kept 30 days (`governance.trail`, see [CONFIGURATION.md](CONFIGURATION.md)).

## What is kept

| Part | Content |
|---|---|
| request | the request as received (and who sent it) |
| inputs | the text each model call was given, as data |
| model calls | agent, feature, provider and model, and **only** the answer's `description`, `explanation`, `reason`, `rationale`, `summary` and `why` fields (top level and one level down) |
| tool calls | name, risk, outcome, the arguments, the tail of the result |
| commands | the command, its status and exit code |

**Never hidden chain-of-thought.** The summary is what the model wrote into fields the schema asked
for by name. A provider's internal reasoning (thinking blocks) never reaches a parsed answer, and
every other field of the answer is left out.

## Masked and scrubbed

Every string is scrubbed (registered secrets, token shapes, values under secret-named keys) and
masked (emails, cards, JWTs and your `data_mask.rules`) as it is collected, and again when the trail
is written, with the mask switched on even if `data_mask.enabled` is false. Inputs and results are
capped. Files are `.vigyl/trails/<ref>.json`, 0600, in a 0700 folder. The ref is random and says
nothing about the content.

## Which entries get one

Action entries written while a request is running: `command_run`, `approval_requested`,
`approval_granted`, `approval_denied`, `mcp_gateway_call`, `autonomy`, `guard_decision`,
`governance_decision`, `policy_decision`, `investigation_refused`, `runbook_step`, `workflow_step`,
`ci_heal`, `undo`, `second_opinion`, `task_limit`, `injection_suspected`, `a2a_task`, `delegation`,
`handoff`. Entries written outside a request (start-up, a device paired) have none.

The ref is added after the detail is capped, so a large detail never loses it. The hash chain covers
the ref: removing it from an entry shows up in `vigyl audit verify`.

## Reading it

```
vigyl audit list --type command_run
vigyl audit show 1234 --trail
```

On the dashboard (token session only): `/trail/<ref>`, with a link to the trace record of the same
request at `/why/<trace id>` when traces are on.

## Retention

Trails older than `governance.trail.retention_days` are removed when the daemon starts and once a
day after. The audit entry keeps its ref; `vigyl audit show --trail` then says the trail is gone.
Set the retention to match what you must keep (the EU AI Act asks deployers of high-risk systems to
keep logs for at least six months; see [AI-GOVERNANCE-STATUS.md](AI-GOVERNANCE-STATUS.md)).

## Where it is built

- `agent-observe.ts`: `currentTrail()`, filled by the same observers as trace records
  (`observedProvider`, `observeToolCall`, `observeCommand`).
- `reasoning-trail.ts`: `trailHook` (called by `AuditLog.append` through `setAuditTrailHook`),
  `TrailStore`, `startTrailPruning`, `formatTrail`.
