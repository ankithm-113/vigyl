# One-click templates

Ready setups for common stacks: catalog entries, health probes, two to four
runbooks with risk tags, and suggested alerts.

```bash
vigyl template list
vigyl template apply nextjs --dry-run      # every file it would write; writes nothing
vigyl template apply nextjs                # asks for each probe URL, shows the plan, asks for yes
vigyl template apply nextjs --yes --url nextjs-web=https://app.example.com/
```

| Template | Catalog | Probes | Runbooks |
|---|---|---|---|
| `wordpress` | wordpress-web, wordpress-db | home page URL, MySQL port 3306 | wp-site-down, wp-db-connection, wp-white-screen |
| `nextjs` | nextjs-web | http://127.0.0.1:3000/ | nextjs-down, nextjs-build-failed, nextjs-500-errors |
| `django` | django-web, django-db | gunicorn URL, PostgreSQL port 5432 | django-500-errors, django-migrations-pending, django-static-missing |
| `laravel` | laravel-web, laravel-queue, laravel-db | home page URL, MySQL port 3306 | laravel-500-errors, laravel-queue-stuck, laravel-cache-stale |
| `node-api` | node-api | http://127.0.0.1:3000/health | node-api-down, node-api-memory |
| `static-site` | static-site | home page URL | static-site-404, static-site-cert |

## What apply writes

| File | What |
|---|---|
| `.vigyl/catalog.json` | The template's services are **added**; your other services are kept. |
| `vigyl.config.json` | The probes are added to `monitor.services`; other settings and probes are kept, the file keeps its mode. No config file: nothing is created (it would hold keys) and the probes are listed for you to add. |
| `.vigyl/runbooks/<id>.md` | One file per runbook, 0600. |
| `.vigyl/templates/<name>.md` | Notes: the probes, what to check, and the **suggested alerts** (nothing in it is applied). |

## The rules

- **A plan first.** Every apply prints each file with `create`, `update` (adds to
  it) or `replace`, and what it adds. `--dry-run` stops there.
- **A typed yes.** Without `--yes`, nothing is written until you type `yes`.
- **Never overwrites.** A catalog service, a probe, a runbook or the notes file
  that already exists is listed as a conflict and the whole apply is refused.
  `--force` replaces only those entries, never anything else.
- **URLs are asked for or flagged.** Interactive applies ask for each probe URL
  with the template's default filled in. `--url name=URL` sets one. With
  `--yes`, an unconfirmed URL keeps the default and is listed under "Check
  these" and in the notes. Port probes are always flagged to check.
- **Alerts are suggestions.** They are written to the notes for you to set up
  the way you want; nothing is turned on.

The runbooks are ordinary runbooks ([RUNBOOKS.md](RUNBOOKS.md)): change the
unit names and paths in them to yours, and check each with
`vigyl runbook run <id> --dry-run`. Restart the daemon to start new probes.

## Adding a template

A template is data in `packages/cli/templates/<name>/`: `template.json` and
`runbooks/<id>.md`. The tests (`template.test.ts`) load every template: the
JSON validates, each runbook parses strictly and passes the command blocklist,
and the catalog has no problems (unknown dependencies, cycles, unknown
runbooks).
