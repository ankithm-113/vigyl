# Step-up approvals

For the riskiest actions, one tap is not enough (part 3, feature 139). A step-up
rule makes a matching approval need, on top of the app's biometric prompt,
either a TOTP code or a second approver.

```json
{
  "step_up": {
    "timeout_minutes": 15,
    "rules": [
      { "id": "destructive", "min_risk": "destructive", "factor": "totp" },
      { "id": "prod-deploys", "commands": ["kubectl * --context prod*"], "factor": "either" },
      { "id": "db-writes", "tools": ["db_*"], "factor": "second_approver" }
    ]
  }
}
```

| `factor` | What approving needs |
|---|---|
| `totp` | a current code from the approving device's authenticator |
| `second_approver` | two different people, neither of them the requester (the [two-person](TWO-PERSON.md) path, unchanged) |
| `either` (default) | a code from someone allowed to approve, or else two people |

Rules match by risk (`min_risk: destructive`, using Vigyl's own reading of the
command), by command globs or by tool globs. The first matching rule applies.

## Setting up TOTP

```
vigyl device list
vigyl device totp enroll <deviceId>    # prints the secret and an otpauth:// URI, once
```

Add the secret to any authenticator app. Each paired device has its own
secret. A code is checked against the secret of the device that sends the
approval, never another device's.

## How the code is checked

RFC 6238 with HMAC-SHA1, 30-second steps and 6 digits, using `node:crypto`.
The current step and one step either side are accepted. A code can be used
only once: the last step used is stored for each device, and a code for that
step or an earlier one is refused, even within its 30 seconds. Secrets are in
`<workspace>/.vigyl/totp.json` (0600).

## Where it is enforced

In `ApprovalStore.claim` (`hitl.ts`), so every channel goes through it:

- A step-up approval claimed without its factor fails with `step_up`. It stays
  pending.
- The code is looked at only after the claimer is known to be allowed to
  approve, so nobody else can use it up.
- A code never replaces a two-person rule you configured yourself. It can
  stand in for the second person only when step-up alone asked for one
  (`either`). With `totp` on top of your own two-person rule, each of the two
  approvers needs their own code.
- API keys can never approve, with or without a code.

## The app

The `hitl_request` frame now carries `stepUp: { factor, rule }`. The `approve`
frame accepts `totp: "123456"` (exactly six digits; anything else is refused as
a bad frame). The app screen that asks for the code is **not built yet**, so it
is a follow-up. Until then, a `totp` approval can only be finished by a client
that sends the field, and an `either` approval falls back to two approvers.
Telegram, Slack and the dashboard have no code entry, so a `totp` approval
cannot be finished from them. That is deliberate.
