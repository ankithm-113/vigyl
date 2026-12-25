# Sandbox for untrusted fixes

A self-heal patch is model output. With `self_heal.sandbox` set, Vigyl tests it
somewhere else first and writes it to your workspace only when it passes.

```json
{
  "self_heal": {
    "sandbox": {
      "mode": "docker",
      "image": "node:22-bookworm-slim",
      "cpus": 1,
      "memory_mb": 1024,
      "pids": 256,
      "timeout_seconds": 300,
      "exclude": [".git"]
    }
  }
}
```

## Modes

| Mode | What happens | Isolation |
|---|---|---|
| `off` (default) | The patch is written to the workspace (backed up first), then the command re-runs. As before. | none |
| `docker` | The workspace is **copied** into a new container (`docker create`, `docker cp`, `docker start --attach`), never bind-mounted. The failing command runs there with the patch applied. | `--network none`, `--cpus`, `--memory` (and the same swap, so no swap), `--pids-limit`, `--cap-drop ALL`, `no-new-privileges`, a timeout after which the container is killed. Removed afterwards. |
| `copy` | A temporary copy of the workspace on this machine; the same command runs in it. | **Weaker**: no network isolation and no resource limit. It protects your files from a bad patch, not the machine from a hostile command. |

Every docker call is `execFile` with an argument list: no shell on the host sees
the command or the paths. The command runs inside the container as `sh -c <command>`.

## The loop with a sandbox

1. The command fails in the real workspace (that is how the failure is seen).
2. The model proposes a patch. It goes through the same checks as always (inside
   the workspace, a file the model saw in full, the guard) but is **held**, not written.
3. The command runs in the sandbox with every held patch applied. The model's next
   look at that file is the held version.
4. Only when the sandbox passes are the held patches written (each backed up to
   `.vigyl/backups`, each checked to be unchanged since it was tested), and the
   command runs once more in the real workspace to confirm.

The hard limit of 3 retries still applies: sandbox runs count as attempts. If the
sandbox itself cannot run (no docker, image missing, copy failed) the loop stops
with `sandbox_unavailable` and nothing is written.

The copy leaves out `.vigyl` always (device secrets, approvals, backups) and the
top-level names in `exclude` (`.git` by default). `.env` files are copied: the
container has no network, and the copy folder is private (mode 0700) and removed
afterwards. Add `.env` to `exclude` if your tests do not need it.

## What you see

The progress feed says each sandbox run ("Testing in the docker sandbox ...",
passed or failed). The self-heal event (Slack, the app) carries `sandbox`: one
entry per run with `mode`, `passed`, `exitCode`, `timedOut`, `durationMs` and,
when it could not run, `unavailable`.

## Requirements

- docker mode: the docker CLI on PATH (or `docker` set to its path) and an image
  with what your command needs (node, npm, your build tool). The container has no
  network, so `npm install` inside it fails: the copy includes `node_modules`.
- Big workspaces take time to copy. Exclude what the command does not need.
