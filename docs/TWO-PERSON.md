# Two-person approvals

Some actions should never rest on one person's yes. A two-person rule makes an
approval need two different approvers: neither of them the person who asked,
the same person never counted twice, each one passing the role and approver
checks. Everything no rule matches keeps the usual single-approver flow,
unchanged.

```json
{
  "two_person": {
    "timeout_minutes": 15,
    "environment": "production",
    "rules": [
      { "id": "prod-deletes", "commands": ["*kubectl delete*", "*terraform destroy*"], "approver_role": "admin" },
      { "id": "cluster-tools", "tools": ["k8s_*"], "environments": ["production"] },
      { "id": "anything-destructive", "min_risk": "destructive" }
    ]
  }
}
```

## Rules

A rule matches a request when:

- one of its `commands` globs matches the whole shell command (`*` is any text,
  `?` one character, case-insensitive, runs of spaces count as one). Start a
  glob with `*` to match the command anywhere: `*kubectl delete*` also matches
  `sudo kubectl delete pod x`;
- or one of its `tools` globs matches the MCP tool's name;
- or it says `"min_risk": "destructive"` and the request is destructive. Risk is
  read the same way the chat channels read it (the tool's annotations and name,
  the command's flags and words), never from the model's say-so alone.

With `environments`, the rule also needs this machine's `environment`, or an
environment named in the request itself (a whole word, such as `production` in
the command or the tool's arguments), to be one of them.

The first matching rule wins. `approver_role` (`member`, `admin` or `owner`)
is the least role each approver must have; without it, an approver must be one
the request may already be approved by (the app devices and the on-call device,
its delegates). A policy rule's own `approvers` (docs/POLICY.md) always apply on
top.

## How an approval goes

1. The request shows the reason: "two different approvers are needed
   (two-person rule "prod-deletes", each at least admin); the requester cannot
   be one of them, and it expires in 15 min".
2. The first approver presses Approve. Nothing runs. The approval stays
   pending and the answer says "first approval recorded (by ..., at ...)".
3. A second, different approver presses Approve. Now it runs, exactly as
   requested.

The two approvals may come from different places, but each follows the channel
rule on its own: a destructive request is approved only in the Vigyl app, so a
second yes from Telegram, Slack, Discord or Teams is refused there ("approve it
in the Vigyl app") and the approval stays pending.

The whole approval expires `timeout_minutes` (default 15) after the request,
whether or not it has its first yes. An approver who loses the right to approve
before the second yes (removed from the team, role lowered) no longer counts.
Denying works as before: any approver, or the requester, may deny.

## What is refused

- the requester, at either step;
- the first approver again ("You already approved this");
- an API key, a webhook, or a caller with no name;
- anyone failing `approver_role` or the policy's approvers.

A refused yes changes nothing: the approval stays as it was.

## The record

Every step is in the audit log (`vigyl audit list --type approval_granted`):

| Step | Outcome | Detail |
|---|---|---|
| first yes | `pending` | `twoPerson: first`, the rule, when, `approvalRef` |
| refused yes | `denied` | `twoPerson: refused`, why (`requester`, `same_approver`, `wrong_owner`), `approvalRef` |
| second yes | `success` | `twoPerson: complete`, both approvers with their times, `approvalRef` |

The actor of each entry is who pressed Approve. `approvalRef` ties all of them
to the request's own `approval_requested` entry.

## What it covers

Shell commands and MCP tool calls: routed requests, custom agents' tool calls,
Kubernetes playbook steps and proposed rollbacks. Runbook steps, workflow
steps, schedule confirmations, CI heals and grant requests have their own
approval stores and keep their own rules (a grant already needs an admin who is
not the requester); two-person rules do not reach them yet.

## Where it is enforced

`ApprovalStore.claim` in `packages/daemon/src/hitl.ts`: an approval created
with a two-person requirement can only be finished by `claimTwoPerson`, which
every approval path (the app, chats, the dashboard terminal, the API) goes
through. `two-person.ts` only decides which requests match.
