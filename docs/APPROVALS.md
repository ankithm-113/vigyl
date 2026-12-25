# Approvals

Anything that is not read-only asks a person first (see
[SECURITY.md](SECURITY.md#the-approval-gate)). An approval is single use, expires
after `hitl.timeout_seconds`, and belongs to whoever asked: one chat or device
cannot approve another's request. This page is about where an approval can be
given.

## Approvals by channel

| Where | `write` requests | Destructive requests |
|---|---|---|
| Vigyl app (paired device, biometric check) | Approve or Deny | Approve or Deny |
| Telegram | Approve or Deny | Deny only |
| Slack | Approve or Deny | Deny only |
| Discord | Approve or Deny | Deny only |
| Microsoft Teams | Approve or Deny | Deny only |
| WhatsApp | Approve or Deny | Deny only |

A chat app has no biometric check, so a chat may approve only `write`
requests. Telegram and Slack approved destructive requests too until
2026-12-25; they now follow the same rule as the others.

What happens with a destructive request asked for in a chat:

1. The chat shows it with **Deny** only and the line "approve it in the Vigyl
   app".
2. The same request is sent to the owner's paired app devices (the devices you
   added with `vigyl device add`, not a teammate's; `ws.enabled` or the relay
   must be on). A phone that is offline
   sees it when it next connects, while it is still pending.
3. Approving it in the app runs it, after the app's biometric check. Denying
   it in the chat or in the app cancels it.
4. An Approve press in the chat (a forged button, an old message) is refused,
   and the request stays pending for the app.

A teammate's device, an API key and a webhook can never approve it. The app's
approval uses the device's signed connection and the approval store's owner
check, exactly as for a request made from the app.

**Which requests are destructive.** The risk is read from the pending approval
itself, never from the chat message: a command by the model's flag, its action
and its text (rm, kill, drop, delete, push --force, reset --hard and the like);
a tool call, a CI heal or a Kubernetes playbook step by the tool's annotations
and name; a ban, a config restore or a new ports or firewall baseline
([AUTO-BAN.md](AUTO-BAN.md), [DRIFT.md](DRIFT.md)) always; a runbook or workflow step by its own action and tag; a schedule by
the request it will send; a grant by its scope. Anything unclear, or an
approval that is no longer pending, counts as destructive.

## The way back

```jsonc
"channels": { "chat_destructive_approval": true }
```

lets every chat approve destructive requests again (Telegram and Slack as
before 2026-12-25, and Discord, Teams and WhatsApp too). Restart the daemon
after changing it. Leave it off unless you have decided chat identity is enough.
