# Safe SQL console

The Postgres MCP server (`vigyl-mcp-database`) is a SQL console you can use
from the phone or chat: reads go through without asking, writes are always
previewed with row counts, and nothing changes until a person approves.

Set it up once in `vigyl.config.json`:

```json
{
  "mcp_servers": [
    {
      "name": "database",
      "command": "vigyl-mcp-database",
      "env": { "DATABASE_URL": "${DATABASE_URL}" }
    }
  ]
}
```

Use a database user that can read what you want to ask about. Give it write
grants only if you want writes through Vigyl at all.

## Reads

| Tool | What it does |
|---|---|
| `sql_query` | One `SELECT`, `WITH`, `TABLE` or `VALUES`. Default 200 rows, at most 2000. Statement timeout 10 s by default, at most 30 s. |
| `sql_explain` | `EXPLAIN (VERBOSE, FORMAT JSON)` of one statement, without running it. `analyze: true` runs `EXPLAIN ANALYZE`, only for a read query. |
| `db_query`, `db_schema`, `db_health` | The original read tools (50 rows by default). |

How a read is kept a read:

1. It runs inside `BEGIN TRANSACTION READ ONLY` with `SET LOCAL statement_timeout`,
   and the transaction is always rolled back. Postgres enforces read-only
   itself; a data-modifying CTE (`WITH x AS (DELETE ...) SELECT ...`) fails
   with "cannot execute DELETE in a read-only transaction".
2. The row limit is enforced by the database: the query is sent as
   `SELECT * FROM (<your query>) AS vigyl_q LIMIT <limit + 1>`, so a
   `LIMIT 100000` in the text does not matter. The extra row tells Vigyl the
   result was cut short.
3. Before anything is sent, the statement is split with a quote- and
   dollar-quote-aware splitter: exactly one statement, balanced parentheses,
   no write keywords. These checks only give clearer errors; step 1 is the
   boundary.

## Writes: preview, then approve

A write is always two calls.

1. `sql_write_preview` (read, runs without asking) runs up to 20 statements
   inside `BEGIN ... ROLLBACK`. The rollback always happens, whether the
   statements succeed or fail. It sets `lock_timeout` to 5 s so a preview never
   waits long behind production locks. It returns:

   ```
   preview_id: 3f9c0a71d2e84b56
   preview_summary: 2 statements: #1 UPDATE 12 rows; #2 DELETE 3 rows
   ```

   For an `UPDATE`, `DELETE`, `DROP`, `TRUNCATE` or `ALTER TABLE` it also
   suggests taking a snapshot first (`db_snapshot`). That is a suggestion only.

2. `sql_write` (destructive, always asks) takes the same `sql` and `params`,
   the `preview_id` and the `preview_summary`. The approval message shows the
   summary, so you approve the row counts you saw. Then:
   - the SQL and params must hash the same as the preview's;
   - the preview id is used once and expires after 10 minutes;
   - the statements run in one transaction; if any statement now touches more
     rows than the preview showed (the data changed in between), everything is
     rolled back and nothing changes;
   - otherwise it commits and reports the counts.

Refused in writes: transaction control (`BEGIN`, `COMMIT`, `SAVEPOINT` ...),
`SET`, `COPY`, `VACUUM`, `ALTER SYSTEM`, database and role changes.

`CREATE INDEX CONCURRENTLY` (and `DROP INDEX CONCURRENTLY`) cannot run inside a
transaction, so the preview only checks it ("not dry-run") and `sql_write` runs
it on its own, outside a transaction.

## Slow queries and index advice

| Tool | What it does |
|---|---|
| `sql_slow_queries` | Top N (default 10, max 50) from `pg_stat_statements` by total time and by mean time, with calls and rows. If the extension is not installed it says how to add it. |
| `sql_index_advice` | `EXPLAIN` of one read query (not run). Each sequential scan on a table of at least 10,000 rows (`min_rows`) that keeps 5% of the rows or fewer becomes a `CREATE INDEX CONCURRENTLY` suggestion, columns from the plan's filter, equality columns first. |

Vigyl never creates an index on its own. To create a suggested one, send its
SQL through `sql_write_preview` and `sql_write`, which asks you.

## Snapshots and restores

| Tool | Risk | What it does |
|---|---|---|
| `db_snapshot` | write (asks) | `pg_dump -Fc` of `DATABASE_URL` into `<workspace>/.vigyl/backups/<db>-<YYYYMMDD-HHMMSS>.dump` (mode 0600), then `pg_restore --list` to check the archive is readable. The result says `verified: true` only when the listing has entries. |
| `db_snapshots` | read | The snapshots in that folder, newest first. |
| `db_restore` | destructive (asks) | `pg_restore --clean --if-exists --no-owner --no-privileges --exit-on-error` of a workspace snapshot into `target_database` on the same server, after `pg_restore --list` passes. |

`db_restore` only restores into a database whose name contains `scratch` or
`verify` (the same rule as [backup verification](BACKUP-VERIFY.md)), unless you
list the name in `VIGYL_DB_ALLOW_RESTORE_TO` on this server:

```json
{ "name": "database", "command": "vigyl-mcp-database",
  "env": { "DATABASE_URL": "${DATABASE_URL}", "VIGYL_DB_ALLOW_RESTORE_TO": "staging" } }
```

The target database name is an argument of the call, so the approval always
shows where the restore goes.

`pg_dump` and `pg_restore` run through `execFile` with an argument list (no
shell). The connection string is split into `PG*` variables for the child, so
the password never appears on a command line. They must be on the daemon's
PATH and should match the server's major version.

## Errors

Driver messages are never relayed (they can carry the connection string).
Each failure is one sentence of Vigyl's own, by Postgres error code.
