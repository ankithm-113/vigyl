# Drift: ports, firewall rules and config files

Three checks compare what is on the server now with something you approved,
and tell you once when it changes.

## Open ports

`vigyl ports baseline` (on the server) saves what listens now as the
approved baseline ([BUILT-IN-HEALTH.md](BUILT-IN-HEALTH.md)). With

```json
"drift": { "ports": { "enabled": true } }
```

the daemon compares the listeners with it every `interval_seconds` (300).
A new listener, or a baseline entry nothing listens on any more, is one
alert per change: it is not repeated while it lasts, and if it goes away
and comes back it is alerted again.

To accept the new state from a chat or the app: `/drift approve ports`. It
shows what would be added and removed, and is approved in the app by an
admin or the owner (a new baseline silences a security check, so it counts
as destructive).

## Firewall rules

`vigyl drift baseline firewall` saves the current rules as the approved
snapshot (`.vigyl/firewall-baseline.json`). With
`"drift": { "firewall": { "enabled": true } }` they are read again every
`interval_seconds` with one fixed command:

| OS | Command |
|---|---|
| Linux | `nft list ruleset` |
| macOS | `pfctl -sr` |
| Windows | `Get-NetFirewallRule` (name, direction, action, enabled, profile) |

What changes on its own is left out before comparing: packet and byte
counters, rule handles, the elements of every set (fail2ban and Vigyl's own
bans change those all day), Vigyl's own `inet vigyl` table, ufw rules Vigyl
added and Windows rules named `vigyl-ban-*`. A change is alerted once per
distinct ruleset, with the lines added and removed. `/drift approve
firewall` proposes the current rules as the new snapshot (app, admin).

Reading the rules usually needs root.

## Config files against git

```
vigyl drift add /etc/nginx/nginx.conf --repo /srv/infra --ref main --file nginx/nginx.conf
vigyl drift add app.yaml --repo https://git.example.com/ops/config.git --clone /srv/config --ref main --file app.yaml
```

- The live file must be inside the workspace or `analyze.paths`, by its
  real path, when it is added and on every check and restore.
- **Vigyl never clones or fetches.** It reads the expected file from a local
  clone you point to, with `git -C <clone> cat-file blob <ref>:<file>`. With
  a URL as `--repo`, `--clone` names the local clone and one of its remotes
  must be that URL. Keeping the clone up to date (`git fetch`) is yours.
- `--ref` is a branch, tag or commit name; `--file` a relative path inside
  the repository (no `..`, no leading `/` or `-`).

```
vigyl drift list
vigyl drift check        # all; exit 2 when one differs
vigyl drift check d1
vigyl drift remove d1
```

or `/drift` in a chat. The daemon checks the watched files every
`drift.config.interval_seconds` (900) and alerts once per distinct
difference. The diff is cut to 120 lines, and secrets are redacted: the
logger's token patterns, and the value of any `password`, `secret`,
`token`, `api_key`, `private_key`, `access_key` or `credential` setting.

### Restoring

`/drift restore d1` proposes writing the git version back. It is approved
in the app by an admin or the owner. When approved:

1. the git version is read again, and must still be the one the approval
   showed (its SHA-256); otherwise nothing is written;
2. the live path is checked against the allowed roots again;
3. a copy of the live file is saved in `.vigyl/drift-backups/` (mode 0600);
4. a checkpoint is recorded ([UNDO.md](UNDO.md)). For a file inside the
   workspace it holds a copy in `.vigyl/backups`, so `/undo` can put the
   drifted file back (that undo is its own approval, a write). For a file
   outside the workspace (an `analyze.paths` file such as one under `/etc`)
   `/undo` does not write there, so the checkpoint says so and names the
   drift backup to copy back by hand. If the checkpoint cannot be recorded,
   nothing is written;
5. the git version is written in place (same file mode), atomically.

The restore approval stays destructive (app only) for every file, inside the
workspace or not: it has been since feature 100, and a checkpoint does not
lower it. Undoing a restore outside the workspace would need Vigyl to write
outside it, which it does not do; that part is documented, not built.

Vigyl never restores on its own.

## Configuration

| Field | Default | Notes |
|---|---|---|
| `drift.ports.enabled` | `false` | needs a baseline |
| `drift.ports.interval_seconds` | `300` | |
| `drift.firewall.enabled` | `false` | needs a snapshot |
| `drift.firewall.interval_seconds` | `300` | |
| `drift.config.enabled` | `true` | only does anything once you `vigyl drift add` a file |
| `drift.config.interval_seconds` | `900` | |

Every drift and every approved baseline or restore is in the audit log as
`drift` (`detail.kind` is `ports`, `firewall` or `config`).
