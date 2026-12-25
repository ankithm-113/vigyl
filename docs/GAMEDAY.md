# Chaos game days

A game day is a planned failure drill, in **staging**, to prove that your alerts fire and your
runbooks match. Every step asks first, there is an abort that undoes what it can, and there is a
report.

```
vigyl gameday plan web-down      what each step would do, and how it is undone; runs nothing
vigyl gameday run web-down       each step needs its own typed "yes <step number>"
vigyl gameday abort              stop the drill and revert what it can (from any terminal)
vigyl gameday report             step by step: did an alert fire in time, did a runbook match
```

## A scenario

`<workspace>/.vigyl/gamedays/web-down.json`:

```json
{
  "name": "web-down",
  "environment": "staging",
  "expect": { "alert_within_seconds": 300, "runbook": "web-down" },
  "steps": [
    { "kind": "stop_service", "target": "web-staging", "manager": "docker" },
    { "kind": "add_latency", "interface": "eth0", "ms": 300 },
    { "kind": "fill_disk", "dir": "/var/tmp", "percent": 90 },
    { "kind": "kill_container", "target": "worker-staging" },
    { "kind": "kill_pod", "target": "api-7d9f", "namespace": "staging" }
  ]
}
```

| Step | Runs (execFile, never a shell) | Abort undoes it with |
|---|---|---|
| `kill_container` | `docker kill <target>` | `docker start <target>` |
| `kill_pod` | `kubectl delete pod <target> -n <namespace> --wait=false` | nothing: its controller recreates it |
| `add_latency` | `tc qdisc add dev <interface> root netem delay <ms>ms` (Linux only, up to 5000 ms) | `tc qdisc del dev <interface> root netem` |
| `fill_disk` | writes a temp file `vigyl-gameday-fill-*` in `dir` until the disk is at `percent` (at most 95%, at most 50 GB) | deletes that file (only files with that prefix) |
| `stop_service` | `systemctl stop <target>` (or `docker stop`) | `systemctl start <target>` (or `docker start`) |

## Safety

- **An environment is required.** A scenario without one is invalid.
- **Production is refused** (an environment that says prod, production, prd or live) unless
  `gameday.allow_production` is on **and** every step names a target in `gameday.blast_radius`.
  A step with no target (latency, disk) cannot run in production.
- **Every step is an approval.** Each one is destructive, so each one asks at the terminal and
  only `yes <step number>` runs it; anything else stops the drill. There is no flag that skips it.
- **Abort** writes a stop file the running drill checks before and after each step, and reverts
  every step done so far, newest first, including one that was running when the abort came. It
  is safe to run twice.
- Every approval and every abort is in the audit log (type `gameday`).

## The report

For each step that ran: the first alert after it (an alert on an incident's timeline, or an
incident opened), how many seconds it took, whether that was within `alert_within_seconds`, and
which runbooks its text matched. The drill passes when every step got an alert in time and the
expected runbook matched.

## Configuration

```json
{ "gameday": { "allow_production": false, "blast_radius": [] } }
```
