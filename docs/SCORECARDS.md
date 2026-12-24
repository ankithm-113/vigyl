# Blameless review scorecards

After an incident, how did the process do? Scorecards measure the process,
never the people: no scorecard holds a name, and nothing is ranked.

```
vigyl scorecard <incident id>     one incident
vigyl scorecard                   the team's trends over the last 90 days
/scorecard [<incident id>]        the same from any channel
```

`--json` prints JSON.

## Per incident

| Number | From | To |
|---|---|---|
| time to detect | the first alert (up to 6 hours before) | the incident opened |
| time to acknowledge | the incident opened | the first action by a person: a status change, note, severity or details (alerts and system events do not count) |
| time to mitigate | the incident opened | the first status `monitoring` |
| time to resolve | the incident opened | resolved |
| follow-ups | the checkboxes in `.vigyl/postmortems/<id>.md` | checked of all |

A number that cannot be worked out is "not known", never a guess: an incident
opened by hand with no alert before it has no time to detect.

## Team trends

The same numbers over the incidents opened in the last 90 days: the median of
each time, the count, and the follow-up completion rate (checked boxes over all
boxes), in total and by severity.

## Why no per-person numbers

A scorecard that counts who was slow teaches people to avoid incidents, not to
fix them. So the output has no name, owner, actor or ranking field, and a test
keeps it that way. For who did what during one incident, read its timeline
(`/incident timeline <id>`); for workload, the Team usage page.
