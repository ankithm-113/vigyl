# Root-cause investigation

`/investigate` asks Vigyl why something broke. It gathers what it already
knows, has the model propose a few likely causes, tests each cause with
read-only checks at the same time, and sends back a ranked list. Each cause is
marked **validated**, **ruled out** or **inconclusive**, with a confidence and
the output lines it rests on.

An investigation only reads. It can not restart, scale, deploy, delete or
change anything. That rule is enforced by code, not by the prompt (see
[What may run](#what-may-run)).

## Asking

From the app or Telegram:

```
/investigate checkout returns 502
/investigate al-3f9c                 an alert id from /alerts: its title, text and time are used
/investigate api is slow --service api
```

From the server's own terminal:

```
vigyl investigate "checkout returns 502"
vigyl investigate "api is slow" --service api
vigyl investigate "api is slow" --json
```

`--service` names a systemd unit or pm2 process. With it, the log analyzer
reads that service's newest log lines as part of the evidence.

One investigation counts as one command against the free tier, like
`/analyze`. If the model fails, the command is given back. In the app's history
it is listed like an analysis, and `/repeat` never replays it.

## What it does

1. **Evidence.** Recent alerts (app, Telegram), a health snapshot (CPU,
   memory, disk), the log analyzer's summary of the service, and the changes
   made in the 30 minutes before the incident (below). A source that is
   missing or fails is skipped.
2. **Hypotheses.** One model call (temperature 0, schema-constrained, through
   the configured provider) returns up to five causes. For each cause it picks
   up to three checks from a menu: a read tool with its arguments, or a command
   name from the list below with its arguments. It never writes a command.
3. **Checks.** The checks run in parallel, at most four at once. Each one has
   its own time limit, and all of them share a total one. The same check asked
   for by two causes runs once.
4. **Verdicts.** A second model call judges each cause from the check output,
   citing the lines it used. Vigyl keeps a citation only if that line really is
   in that check's output. A verdict with no citation left, or a cause none of
   whose checks ran, is inconclusive whatever the model said.

Validated causes come first, then inconclusive, then ruled out, each by
confidence.

## What changed just before

The change correlator looks at the `window_minutes` (default 30) before the
incident:

- **Deploys** from the list tools named in `investigate.change_sources`, for
  example `vercel_deployments`, `railway_deployments`, `argocd_app_history`,
  `helm_history`.
- **Commits** from GitHub `recent_commits` (used by default when no sources
  are configured).
- **The audit log**: config changes, approved deploy and scale tool calls, and
  commands such as `kubectl scale` or `helm upgrade` run through Vigyl.

Changes are ranked by closeness to the incident and by blast radius (deploys
and scale actions above config changes, config changes above commits). Each
one cites where it came from: the tool and the id it returned, or
`audit:<seq>`. A source that is not connected, fails or is slow is skipped and
listed.

## What may run

**Tools.** A tool runs only if its server declared it `readOnlyHint: true`. A
tool is refused if it is:

- not known to the daemon,
- in Vigyl's always-ask list (deploys, restarts, scale, deletes and the rest),
- declared destructive,
- not declared read-only,
- from a plugin (even one in `trust_tools`).

**Commands.** Only these, built by Vigyl from validated arguments, quoted, and
run through the normal executor and sandbox:

| Name | Runs | Arguments |
|---|---|---|
| `disk_usage` | `df -h` | none |
| `memory` | `free -m` | none |
| `uptime` | `uptime` | none |
| `processes` | `ps aux` | none |
| `listening_ports` | `ss -tln` (Linux), `netstat -an` (macOS) | none |
| `service_status` | `systemctl status <unit> --no-pager` | `unit` |
| `journal` | `journalctl -u <unit> --no-pager -n <lines>` | `unit`, `lines` 1-500 |
| `tail_file` | `tail -n <lines> <path>` | `path`, `lines` 1-500 |
| `grep_count` | `grep -c -F -e <pattern> <path>` | `path`, `pattern` (a fixed string) |

`path` must be a file inside the workspace or an `analyze.paths` entry, by its
real path (symlinks are followed before the check). Command checks need a
POSIX shell: on Windows they are refused and the cause is left inconclusive.

Every refusal is written to the audit log as `investigation_refused`, with who
asked, the tool or command, and why:

```
vigyl audit list --type investigation_refused
```

Everything that came from outside (the incident text, alerts, logs, tool and
command output, change titles) is fenced as untrusted data when it goes to the
model, and secrets are redacted from it.

## Settings

See the `investigate` section in [CONFIGURATION.md](CONFIGURATION.md#investigation).

## Limits

- The model can still be wrong. A validated cause means the cited lines support
  it, not that it is proven. Read the citations.
- Only what the connected MCP servers and the command list can see is checked.
  A cause that needs another view comes back inconclusive.
- Several causes can be validated at once when they are links in one chain (a
  deploy that raised memory use that got pods killed).
