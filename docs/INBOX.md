# Agent inbox

One feed of everything the agents need from a person, most urgent first. It
replaces hunting through notifications and chats.

```json
"inbox": { "enabled": true, "summary_days": 7, "max_items": 100 }
```

## What is in it

| Kind | From |
|---|---|
| **approval** | every pending approval in every store: commands, tool calls, CI heals, grants, schedules, runbook steps, handovers, security actions, dev-workflow steps |
| **question** | an input-required A2A or API task (an approval asked by an `api:` caller), a workflow waiting on a step |
| **decision** | a policy suggestion, the first step of a runbook (a playbook start) |
| **summary** | shift handovers and postmortem drafts from the last `summary_days` |

The CI healer's pending heals come from a read-only copy of its store (each
plan is copied, so nothing the inbox does can change what an approval runs).
Approve or Deny on one sends the ordinary frame with the approval id; the CI
healer's own approve and deny, with its owner check, decide it, and a chat
goes through the same channel rule as for the heal's card.

A policy suggestion's risk comes from what it would change: one that only adds
a deny rule ranks as a write; one that removes a rule would loosen the policy,
so it ranks as destructive and no chat can approve it (it still needs an owner
or admin).

## Ranking

The urgency score adds up these points:

- **Risk** of the approval, read with `daemon.approvalRisk`, the same reading
  the channel rules use. Destructive is 50, write 30, read 10. An unclear
  risk counts as destructive.
- **Kind**: approval 20, question 15, decision 10, summary 0.
- **Open incident**: the worst open incident adds SEV1 40, SEV2 25, SEV3 10.
  This applies to everything waiting on a person.
- **Expiring soon**: within 2 minutes, plus 20.
- **Age**: one point per 4 minutes, at most 15, so a stale write never
  outranks a fresh destructive request. Summaries get no age points, so they
  always sit below anything that waits on you.

Ties go to the oldest.

## Who sees what

A device sees an approval only when it is the approval's owner, a delegate
still allowed to act (the on-call device, or the owner's phone for a chat's
destructive request), or someone the approval's own approver check lets in.
Another device's requests are never listed. A handover is shown to its
outgoing and (once sent) incoming person. The dashboard's token session sees
everything, read-only. A SAML sign-in sees only its own.

## Acting on it

The inbox decides nothing.

- **App** (**AGENTS > INBOX**): **REVIEW TO APPROVE** brings that approval's
  card up on the command screen and starts its fingerprint prompt, the same
  path as **Approve on phone**. **DENY** is the card's ordinary deny frame.
  An item this phone holds no card for (asked in another session) can only be
  read here.
- **Protocol**: a client sends `{ "type": "inbox" }` and gets an `inbox`
  event. `/inbox` as a command gets a `success` reply. Either way the data is
  `{ status: "inbox", items }`. Each item names its `approvalId`, and Approve
  and Deny are the existing `approve` and `deny` frames. So the approval
  store's owner check, the biometric gate and the chat rules
  ([APPROVALS.md](APPROVALS.md)) apply unchanged. Words in a command never
  approve anything.
- **Dashboard**: `/inbox` is read-only (no form, no script).

## Where it lives

- `packages/daemon/src/inbox.ts`: building, ranking, visibility, dashboard
  HTML.
- `VigylDaemon.inboxSources()`: the stores, read on each call.
- `packages/daemon/src/ws-server.ts`: the `inbox` frame and `/inbox`.
- App: `lib/inboxProtocol.ts`, `stores/inboxStore.ts`,
  `screens/InboxScreen.tsx`.
- Tests: `inbox.test.ts` (ranking, visibility, routing over a live
  WebSocket), `interfaces.wiring.test.ts` (a real daemon),
  `dashboard-interfaces.test.ts`, `inboxProtocol.test.ts`,
  `InboxScreen.test.tsx`.
