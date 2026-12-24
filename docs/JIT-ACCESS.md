# Just-in-time access

A grant is time-boxed permission to skip a **policy** approval: "prod writes
for 30 minutes, approved by an admin, fully audited".

## Asking, approving, revoking

```
/grant prod:write 30 hotfix for the checkout outage
/grant tool:k8s_restart 15 restart loop on api
/grant command:deploy 60 release 1.5.0
```

Scope is `prod:write`, `tool:<name>` or `command:<intent>`; minutes are 1 to
480; the reason is required. The request waits in the normal approval store.

- Only an **admin or the owner who is not the requester** can approve it:
  `/grant approve <approval id>` (or Approve in the app). The requester can never
  approve their own grant, and an API key can neither ask for nor approve one.
- `/grant deny <approval id>` refuses a request.
- `/grants` lists your grants (admins and the owner see everyone's).
- `/grant revoke <grant id>` ends one now (the holder, an admin or the owner).

Telegram has `/grant` and `/grants`; from the app or Slack, send the same text as
a command. All of them go through the daemon's one command path.

## What a grant does, and does not do

A grant does exactly one thing: a policy rule with `unless_grant` naming its scope
is skipped while the requester holds it.

```json
{
  "id": "prod-writes",
  "match": { "env": "production" },
  "action": "require_approval",
  "approvers": ["role:admin"],
  "unless_grant": "prod:write"
}
```

`unless_grant` is only allowed on `require_approval` rules; on a `deny` or
`allow_only` rule the policy file is invalid. A grant never skips:

- a deny rule, or an allow_only rule;
- the built-in blocklist;
- the approval rules: `hitl.require_for` keywords, the model's flag, and any
  destructive command (**destructive still asks every time**);
- the tool gate, including the always-ask list.

## Expiry and the audit trail

Expiry is checked every time a grant is used, against the clock: a grant past
its end time stops working at once, whether or not the background sweep (once a
minute, only to log the expiry) has run. Revocation is immediate too.

The audit log has a `grant` entry for every step: `requested`, `approved`,
`denied`, `created`, `used` (with the rule it lifted and what it was used on),
`revoked` and `expired`.

Grants are stored in `.vigyl/grants.json` (0600, in a 0700 directory). A file
edited by hand that does not validate gives no grants: it fails closed, so the
policy's approvals come back. Expired and revoked grants are kept 90 days for
the [compliance export](COMPLIANCE-EXPORT.md).
