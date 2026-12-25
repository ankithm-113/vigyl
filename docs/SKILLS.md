# Agent Skills: runbooks as SKILL.md

Vigyl reads and writes the open [Agent Skills](https://agentskills.io/specification) format: a folder holding a `SKILL.md` (YAML front matter with `name` and `description`, then Markdown).

## Export

```
vigyl skills export disk-almost-full --out ./skills
```

This writes `./skills/disk-almost-full/SKILL.md`, with:

- a `name` that follows the spec (a-z, 0-9 and single hyphens, matching the folder), a `description` of at most 1024 characters, `compatibility`, and `metadata.vigyl-runbook-id`;
- the steps, each with the risk Vigyl gives it (the higher of its tag and Vigyl's own check);
- the risks, and a plain statement that the steps run **through Vigyl** (`vigyl runbook run <id>` or `/runbook run <id>`), which asks a person before every write or destructive step. An agent using the skill cannot approve anything.

An existing folder is never overwritten.

## Import

```
vigyl skills import ./skills/clean-disk
```

This turns the skill into a **draft** runbook at `.vigyl/runbooks/<name>.md` (owner-only), marked:

```
reviewed: false
imported_from: "skill clean-disk"
```

- Only numbered lines with one backticked command or MCP call become steps. Prose is left out.
- The skill's own tags are ignored. Each step is tagged **at least [write]**. It is tagged [read] only when Vigyl's `assessStep` proves it only reads, and [destructive] when Vigyl sees that it is.
- **It never runs until you review it.** `loadRunbooks` skips it with the reason, and `runRunbook` refuses it, not even running the read steps. Read every step, raise any tag you disagree with, then change `reviewed: false` to `reviewed: true` by hand. No command sets the flag.
- The spec has no "reviewed" field. A SKILL.md that claims `reviewed: true` changes nothing, because the flag lives in Vigyl's draft, not in the skill.
- An existing runbook is never overwritten. Each import is in the audit log (`skill_import`).
