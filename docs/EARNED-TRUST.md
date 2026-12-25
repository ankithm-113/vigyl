# Earned trust

Earned trust watches how Vigyl's actions turn out, per service and action type, and **proposes**
raising an [autonomy level](AUTONOMY.md). It never raises one itself: a person approves every
raise. One bad outcome lowers the level automatically.

## What counts

Every finished write tool call (approved or autonomous) is an outcome:

| Outcome | From |
|---|---|
| success | the tool call returned without an error |
| failure | the tool call returned an error, or threw |
| rollback | a rollback tool ran successfully on the service (counted against `deploy` there) |
| incident | an incident was opened on the service within `window_minutes` after the action |

Reads and destructive actions are not tracked: neither ever has a level above L1. Notes opened
by the [investigators](INVESTIGATORS.md) do not count as incidents.

## Proposing a raise

After `successes_to_propose` successes in a row (default 10) since the last bad outcome or level
change, with no rollback, failure or incident, earned trust files a pending raise by one level
(at most L4) and sends a proposal:

```
Earned trust proposes raising web / cache_clear from L1 to L2.
Evidence: 10 successes in a row since 2026-12-01T09:00:00.000Z, no rollbacks, no failures, no incidents.
Recent: ...
Nothing changes unless an admin approves: /autonomy approve au_1a2b3c4d (or /autonomy deny au_1a2b3c4d).
```

The proposal is audited (`autonomy`, `raise_proposed`, with the evidence). Only an admin's
`/autonomy approve` (or `vigyl autonomy approve`) applies it. Nothing is proposed for a level
set to L0, and only one proposal per service and action type is pending at a time.

## Lowering

One bad outcome lowers the level by one, **at once**, with a warning alert, and drops any
pending raise. It never goes below L1 on its own: L0 is only ever a person's choice. Raising it
again needs an admin, as always.

## Configuration

```json
{ "autonomy": { "earned_trust": { "enabled": true, "successes_to_propose": 10, "window_minutes": 60 } } }
```

Outcomes are kept in `.vigyl/autonomy.json` (the last 2000).
