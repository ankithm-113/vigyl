# Undo last action

Before a risky action, Vigyl records a restore point where one exists, in
`<workspace>/.vigyl/checkpoints/` (mode 0600):

| Action | Restore point |
|---|---|
| A self-heal patch, a clone-and-test fix | the backup of every file it overwrote (`.vigyl/backups`) |
| A deploy tool (Vercel, Helm, Kubernetes, ArgoCD) | the rollback [deploy watch](DEPLOY-WATCH.md) finds: the last good Vercel deployment it knows, `helm_rollback` to the previous revision, `k8s_rollout_undo`, an ArgoCD history id |
| An approved `sql_write` | a `db_snapshot` taken just before it, when the database server offers one |
| An approved config drift restore ([DRIFT.md](DRIFT.md)) | a copy of the drifted file in `.vigyl/backups`, when it is inside the workspace; outside it, a note naming the drift backup (undo does not write outside the workspace) |
| Any other write or destructive tool call, or a shell command that is not read-only | nothing: recorded so undo can say so |

## Honest labels

Every result with a restore point carries `undo: { checkpointId, label, level }`,
and `/undo list` shows them. The label says exactly what is covered:

- `can be undone: restores 3 files`
- `can be undone: roll back helm release api to its previous revision`
- `partly: the database snapshot .vigyl/backups/app-20261225.dump covers it but sent emails cannot be unsent`
- `cannot be undone: a shell command ran, and Vigyl keeps no restore point for what a command changes`
- `cannot be undone: Vigyl cannot roll back this deploy itself (Roll back in Railway ...)`

A message, email, page or webhook that left the machine is listed as what cannot
be undone. Nothing is promised that is not there.

## Undoing

```
/undo                 the last action of yours that can be undone
/undo <checkpoint id> one action
/undo list            your recorded actions and their labels
vigyl undo [id]       from a terminal: file restores only (asks here)
vigyl undo --list
```

Undo is itself an action and always takes an approval: **write** for files and
deploy rollbacks, **destructive** for a database restore (it replaces the
database's contents). File restores check every target is inside the workspace
and every backup is in `.vigyl/backups`, and back up what is there now first, so
an undo can itself be undone. A database restore uses `db_restore`, which only
restores into a database allowed by `VIGYL_DB_ALLOW_RESTORE_TO` (or one named
`*scratch*` / `*verify*`); otherwise it fails and says so, and you restore the
snapshot by hand with `pg_restore`.

At most 200 checkpoints are kept.
