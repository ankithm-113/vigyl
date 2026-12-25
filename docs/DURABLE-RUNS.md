# Durable runs

Runbooks, workflows and self-heal runs that may write files keep their state, step
by step, in `<workspace>/.vigyl/runs/<id>.json` (written atomically, mode 0600, the
folder 0700). The file also keeps the exact definition that was started, so a
resumed run does what was shown even if the runbook file changed since.
Read-only commands are not recorded: re-running a read is harmless.

## After a restart or crash

When the daemon starts, every run left running or waiting is marked
**interrupted**, and each step is decided:

| Step | On resume |
|---|---|
| finished (done, skipped) | skipped: never run twice |
| the first unfinished step, read | runs again automatically |
| a write that was approved, or had started, but was not confirmed finished | **asks again**: whether it happened is unknown, so a person decides afresh |
| a write never approved | asks, as it would have |
| destructive | **always asks again**, whatever state it was in |
| later steps | read steps run, everything else asks, as usual |

A run whose next step is a read continues by itself. Any other is announced (an
alert in the app and chats) and waits for you:

```
/runs                      list your runs
/runs show <id>            steps, states, and how it would resume
/runs resume <id>          continue it; it asks before any write
/runs cancel <id>          stop it; a late approval for it is refused
```

From a terminal:

```
vigyl runs list
vigyl runs show <id>
vigyl runs resume <id>     runbooks only: asks here before every non-read step
vigyl runs cancel <id>
```

A workflow or self-heal run is resumed by the daemon (`/runs resume` in a chat),
where its approvals reach the right person. Resuming a self-heal run always asks:
it writes files.

Resuming never pre-approves anything: an approval is spent by the run it was
given to. Finished runs are removed after 30 days, and at most 500 are kept.
