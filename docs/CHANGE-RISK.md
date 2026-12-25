# Change risk scoring

Every deploy gets a risk score from 0 to 100. A high score **adds** an approval reason to the
deploy and suggests a canary. The score never removes an approval: a low score adds nothing,
and nothing is ever taken away.

```
high change risk (score 78/100): freeze (a deploy freeze is on); size (40 file(s), 2000 line(s) changed); components (checkout tier 1). Consider a canary first
```

## What goes into it

| Factor | Points |
|---|---|
| size: lines and files changed (when known) | up to 25 |
| components: the catalog tier of the touched service (tier 1 most) | 20 / 12 / 5 / 0 |
| past failures: incidents on the service in the last 30 days | 4 each, up to 20 |
| dependents: services that depend on it | 2 each, up to 10 |
| timing: the weekend, Friday afternoon, late at night | 8 to 10 |
| freeze: a deploy freeze is on | 25 |
| error budget: what the SLO budget leaves | up to 20 |
| open incidents | 8, plus 3 for each more, up to 15 |

`high` is 60 or more (`autonomy.change_risk.high`), `medium` 30 or more.

In the daemon, a deploy tool call is scored from the service it names, its catalog tier, its
incidents, the freeze calendar, the error budget and the open incidents. The diff size is only
known where a caller has diff stats (a pull request); a tool call has none, so it scores 0 there.
Investigator notes are not counted as incidents.

## Configuration

```json
{ "autonomy": { "change_risk": { "enabled": true, "high": 60 } } }
```
