# Community runbook hub

Shared runbooks, like the plugin registry: a static file in this repository,
`runbooks/registry.json`, beside the runbook files it lists, bundled with the
CLI. Nothing is fetched.

```bash
vigyl runbook search disk
vigyl runbook install disk-almost-full --unreviewed
vigyl runbook list          # with local run counts
```

## An entry

```json
{
  "name": "nginx-502",
  "title": "nginx returns 502 Bad Gateway",
  "description": "nginx is up but cannot reach the app behind it.",
  "author": "github-login",
  "version": "1.0.0",
  "file": "nginx-502.md",
  "sha256": "<hex sha256 of the file>",
  "rating": null,
  "reviewed": false,
  "tags": ["nginx", "web"]
}
```

| Field | Rule |
|---|---|
| `name` | The runbook id (the file's front matter `id` must match). |
| `author` | A GitHub login. |
| `version` | An exact version. |
| `file` | A file name beside `registry.json`. |
| `sha256` | The hex sha256 of that file. |
| `rating` | The hub's published rating, 0-5, or `null` until there is one. |
| `reviewed` | `true` only after a Vigyl maintainer has read every step; then `reviewed_by` names them. |

## Installing

`vigyl runbook install <name>`:

1. Checks the file's sha256 against the registry **before anything else**. A
   mismatch installs nothing.
2. Parses it strictly ([RUNBOOKS.md](RUNBOOKS.md)) and checks its id.
3. Prints every step with its **effective risk** (a tag can only raise it; the
   blocklist, the read-only list and your `hitl.require_for` words can raise it
   further). MCP tools are not started for this preview, so a tool step shows as
   not connected and is treated as a write.
4. Needs a typed `yes` (or `--yes`).
5. Writes `.vigyl/runbooks/<name>.md`, 0600, with a provenance line under the
   front matter. It never replaces a file without `--force`.

**Unreviewed runbooks** install only with `--unreviewed`, and the installed
file carries a banner: `WARNING: UNREVIEWED COMMUNITY RUNBOOK. Nobody at Vigyl
has read these steps.` `vigyl runbook list` marks them. Installing a runbook
never makes a step run on its own: write and destructive steps still ask a
person, every time.

The runbooks the hub starts with are the four examples from `docs/runbooks/`,
listed as **unreviewed** until a maintainer reviews them and sets `reviewed`.

## Ratings and run counts: local only

`vigyl runbook list` shows, for each runbook, how many times it ran **on this
server** and how many runs finished with every step ok, counted from this
server's own audit log (`runbook_step` entries). Nothing is sent anywhere; there
is no telemetry. The `rating` in the registry is the hub's own published value
and is shown by `search`.

## Adding a runbook to the hub

Open a pull request that adds the `.md` file to `runbooks/` and an entry to
`runbooks/registry.json` with its sha256 (`shasum -a 256 runbooks/<file>`), with
`"reviewed": false`. The tests (`runbook-hub.test.ts`) check every entry: the
registry validates, each checksum matches its file, and each file parses with
the right id. A maintainer reviews it before flipping `reviewed`.
