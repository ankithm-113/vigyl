# Dry run, explain and confidence

## Dry run: "show me what would happen"

```
/dryrun delete the build folder
vigyl run --dry-run "delete the build folder"
```

Vigyl parses the request as it would for real, then shows:

- the command and what it does;
- the model's confidence and why;
- its risk: the runbook classifier (`read`, `write`, `destructive`), the
  policy's risk, the policy decision, and every reason it would ask for
  approval;
- the outcome: blocked by the security policy, refused by the policy, would
  ask for approval, or would run without asking;
- the files and folders it names, each marked inside or **outside** the
  workspace, and whether it exists or is a pattern the shell expands;
- the catalog services it mentions (`.vigyl/catalog.json`).

**Nothing runs**: no executor, no approval, no session context. The path list
is a static reading of the command's arguments, not a trace: a script can
touch files it does not name, and the report says so. A dry run makes one
model call and is charged like any request.

For a runbook, `/dryrun /runbook run <id>` (or `/dryrun runbook <id>`) is the
runbook's own dry run (`/runbook run <id> --dry-run`, [RUNBOOKS.md](RUNBOOKS.md)).

## Explain this command

```
/explain tar -czf backup.tgz data
vigyl explain "rm -rf build"
```

Two parts, kept apart:

- **Risk rating, from Vigyl's own checks.** The blocklist, the runbook
  classifier, the policy's risk and your `hitl.require_for` keywords decide
  it: `BLOCKED`, `DESTRUCTIVE`, `WRITE` or `READ`, with the reasons. The model
  is not asked about risk.
- **Explanation, from the model.** A plain-language summary and what each
  part does, with the command fenced as data. It is labelled as an
  explanation, not a verdict: a model that calls `rm -rf` "safe" changes only
  that text, never the rating.

## Confidence

Every command the Supervisor proposes, and every self-heal patch, carries a
confidence from 0 to 1 and a one-line reason. It is shown on approval cards
and on results.

- Below 0.5 it adds an approval reason, even for a read.
- At any value it removes nothing. A destructive command with confidence 1.0
  still asks (correction X-6: the feature list's "high confidence on safe
  actions can run" is not built).
- A self-heal patch below 0.5 is not written: self-heal has nobody to ask in
  the middle of a run, so it stops instead.
- A score outside 0 to 1, or a rating that fails, counts as 0, which asks.

### Why the score is a separate call

The score comes from a second, schema-constrained call that rates the answer
the model already gave, not from extra fields in the parse schema. That was
measured against the real model (gpt-4o-mini, the daemon's real context, 4
runs of each request with and without earlier turns):

| Schema | Parses changed vs. today |
|---|---|
| `confidence` and `why` added to the parse schema (6 wordings and placements tried) | every variant moved something: "where am I" with context went from `pwd` to a refusal in 1 to 4 of 4 runs, and in 4 of the 6 "delete the notes folder" without context went from a refusal to `rm -rf notes` |
| parse schema unchanged, rating as a separate call | none: 64 of 64 parses identical (deletes, refusals for `/etc`, sudo and a piped download, "where am I", "do that again", disk usage) |

The cost is one short extra call per command; refusals are not rated.
