# Code and repo graph

Which service owns which code, who changed it last and what depends on it,
from the workspace's own git repo. Read-only.

```
vigyl repo graph                     a summary: files, import edges, CODEOWNERS, history, services
vigyl repo graph --file src/db.ts    one file: owners, services, last change, imports, importers
```

## What goes into it

| Part | From | Bounds |
|---|---|---|
| Owners | `.github/CODEOWNERS`, `CODEOWNERS` or `docs/CODEOWNERS` (the first found) | gitignore-style globs, the last matching rule wins, an ownerless rule un-owns |
| History | `git log --no-merges --no-renames --since=90.days -n 2000 --format=... --name-only`, run with execFile (no shell) | 15 s, 16 MB of output; without git or a repo the graph works without history |
| Imports | `import ... from`, `import '...'`, `export ... from`, `require()` and `import()` for TS/JS; `import x` and `from x import y` for Python | regex only (no parser, no native dependency), at most 5,000 files of 512 KB; `node_modules`, `dist`, `build`, dot-folders and the like are skipped |
| Services | `paths` on each service in `.vigyl/catalog.json` | CODEOWNERS-style globs, for example `["services/api/", "libs/billing/**"]` |

Regexes can be fooled by an import written inside a comment or a string;
that only ever adds an edge.

## How it is used

- **Investigate** ranks suspect files from the check output and the incident's
  service and adds "Likely files and owners" to the report.
- **Self-heal**, when it gives up, names the likely files and their owners in
  one progress line.

Neither puts the graph into a model prompt. A file scores 6 when it is the
first file named in the error output and 5 for every other one named, 2 for
importing or being imported by a named file, 2 for being in the incident's
service, 2 for a change in the last 7 days (1 within 30), and up to 1 for how
often it changes. Each suspect lists why.
