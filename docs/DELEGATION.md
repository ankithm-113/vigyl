# Delegation contracts

Whenever Vigyl gives work to another agent (an A2A call with `vigyl a2a call`, or a hand-off with `/handoff`), it records a contract first:

| Field | Meaning |
|---|---|
| task | what was asked (up to 2000 characters) |
| allowed skills | for A2A, card skill ids (default: all the card lists; each must be on the card). For a hand-off, `open-pull-request` |
| time limit | minutes, 1 to 10080 (A2A: `--time-limit`, default 30. Hand-off: `handoff.time_limit_minutes`, default 1440) |
| cost cap | optional dollars (A2A: `--cost-cap`. Hand-off: `handoff.cost_cap_usd`) |

Contracts are kept in `.vigyl/delegations.json` (owner-only), each with an id `dl_` followed by 12 hex characters. Every step is audited (`delegation`, with `detail.step` of created, expired, cancelled, flagged, completed or failed).

```
vigyl delegations list
vigyl delegations cancel dl_0123456789ab
```

The contract is enforced on Vigyl's side, never left to the other agent:

- **Time limit.** Once it has passed, the delegation is expired. The A2A poller checks before and after every wait and stops, and the hand-off watcher stops looking.
- **Cancel.** A cancelled delegation stops the same way, even when it is polling in another process.
- **Allowed skills.** A2A 1.0 has no field for which skill handled a task. If a peer reports one in `metadata["vigyl.skillId"]` (Vigyl's convention) that is not in the contract, the delegation is flagged and stops.
- **Cost cap.** A2A 1.0 defines no cost field either. When a peer reports `metadata["vigyl.costUsd"]` above the cap, the delegation is flagged and stops. A peer that reports nothing is not checked, and Vigyl does not guess a cost.

For A2A, the contract also travels with the task, as `message.metadata["vigyl.delegation"]` (`id`, `allowedSkills`, `timeLimitSeconds`, `costCapUsd`), so a peer can honour it. Vigyl does not rely on it doing so.
