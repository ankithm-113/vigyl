# Backup verification

A backup nobody has restored is a hope. Vigyl checks your Postgres dumps every
day: the file is there, big enough, recent, readable, and (if you want)
restores cleanly into a scratch database.

```json
{
  "backup_verify": {
    "enabled": true,
    "jobs": [
      { "name": "main", "file": "backups/db-*.dump", "min_bytes": 1048576, "max_age_hours": 26 },
      {
        "name": "full",
        "dir": "backups/nightly",
        "restore": { "scratch_url_env": "BACKUP_SCRATCH_URL", "table": "public.users", "min_rows": 100 }
      }
    ]
  }
}
```

`enabled` only turns on the daily schedule; `vigyl backup verify [job]` runs
the jobs any time.

## The checks, in order

1. **exists**: `file` is a path or a glob (`*` and `?` in the file name only)
   inside the workspace, and the newest match is used; or `dir` is a workspace
   directory and its newest file is used. Symlinks are resolved, and anything
   that leads outside the workspace is ignored.
2. **size**: at least `min_bytes` (default 1024).
3. **age**: modified within `max_age_hours` (default 26, so a nightly dump that
   runs a little late still passes).
4. **archive**: `pg_restore --list <file>` reads it and lists at least one
   entry. This catches a truncated or corrupt dump. It needs a custom or tar
   format dump (`pg_dump -Fc` or `-Ft`); a plain `.sql` dump cannot be checked
   this way.
5. **restore** (only with `restore`): a full restore, then a row count.

A run passes when every step passes. A failure is an alert (the app's Alerts
list and the chats that sent `/monitor on`).

## The scratch restore, and why it refuses

```
pg_restore --clean --if-exists --no-owner --no-privileges --exit-on-error --dbname <name> <file>
```

`--clean` drops every object in the dump before recreating it. Pointed at the
wrong database, that deletes production. So:

- the URL is read from the environment variable named in `scratch_url_env`
  (put it in `.env`), never from the config file;
- it must be a `postgres://` or `postgresql://` URL;
- **the database name must contain `scratch` or `verify`** (for example
  `app_scratch`, `restore_verify`). Anything else is refused before pg_restore
  starts, and the run fails with the reason.

The URL is split into `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`,
`PGDATABASE` and `PGSSLMODE` for the child process, so the password is never on
a command line where `ps` could show it. The history never holds it.

After the restore, `psql` counts rows: `SELECT count(*)` from `table` (which
must have at least `min_rows`, default 1), or, without a table, the number of
user tables (at least 1).

Give the scratch database its own role that can do nothing else.

## History

Every run is in `.vigyl/backup-verify.json` (0600): job, time, pass/fail, the
file, its size and each step's detail. The last 200 runs are kept.

```
$ vigyl backup verify
PASS main (backups/db-2026-12-24.dump)
  ok   exists: backups/db-2026-12-24.dump
  ok   size: 52428800 bytes
  ok   age: 3.2 hours old
  ok   archive: 214 archive entries
```

Exit code 1 when any job fails; `--json` prints the runs.

## Not covered

S3, EBS, volume and other snapshot checks are out of scope: this feature checks
Postgres dump files only. To check a dump kept in S3, have the job that copies
it down also leave it in the workspace, and point a job at that copy.

`pg_restore` and `psql` are yours: Vigyl installs neither.
