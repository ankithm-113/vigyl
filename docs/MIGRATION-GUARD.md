# Migration guard

Before a migration runs, check which statements lock which tables, how hard,
and whether that would block a big production table.

```
vigyl migration check migrations/20261225_orders.sql
vigyl migration check migrations/20261225_orders.sql --json
vigyl migration check m.sql --database-url-env PROD_READONLY_URL
```

The same check is the `migration_check` tool on the database MCP server (give
it a workspace `file` or the `sql` text), so the phone and the CLI give the same
answer. Nothing is run: the guard only reads the file and, when a database is
configured, `pg_class`.

Exit codes: `0` nothing high risk, `2` something is high risk or would block a
big table, `1` an error. That makes it usable as a CI step.

## Example

```
m.sql: 3 statements, 2 high risk, 0 medium, 1 would block a big table (over 100.0k rows)
BLOCKS #2 line 2 CREATE INDEX public.orders [SHARE, ~5.0M rows, ~10 s]
        CREATE INDEX orders_status ON orders (status)
        - CREATE INDEX without CONCURRENTLY blocks every write to the table for the whole build.
        safer: Use CREATE INDEX CONCURRENTLY, outside a transaction.
HIGH   #3 line 3 ALTER TABLE public.small [ACCESS EXCLUSIVE, ~40 rows, ~1 s]
        ALTER TABLE small ALTER COLUMN x SET NOT NULL
        - SET NOT NULL scans the whole table under ACCESS EXCLUSIVE.
        safer: Add CHECK (col IS NOT NULL) NOT VALID, VALIDATE CONSTRAINT, then SET NOT NULL (Postgres 12+ skips the scan).
```

## How statements are read

The file is split with a careful splitter: a semicolon ends a statement only at
the top level, not inside `'strings'` (with `''` escapes), `E'strings'` (with
backslash escapes), `"quoted identifiers"`, `$$ dollar quotes $$` or
`$tag$ ... $tag$` (function bodies), `-- line` or nested `/* block */`
comments, or a `BEGIN ATOMIC ... END` body. `$1` is a parameter, not a dollar
quote. Each statement is then classified from its text with comments and string
contents removed, so a keyword inside a function body or a comment never raises
a warning. A file that ends inside an unterminated string or comment is
reported.

## What is flagged

| Statement | Lock | Risk |
|---|---|---|
| `CREATE INDEX` without `CONCURRENTLY` | SHARE (blocks writes for the build) | high |
| `CREATE INDEX CONCURRENTLY` | SHARE UPDATE EXCLUSIVE | low (cannot run in a transaction; flagged if the file opens one) |
| `ALTER TABLE ... ADD COLUMN ... DEFAULT <volatile>` (`gen_random_uuid()`, `random()`, `clock_timestamp()`, `nextval()` ...) | ACCESS EXCLUSIVE, rewrites every row | high |
| `ADD COLUMN` with a constant default or none | ACCESS EXCLUSIVE, brief | low |
| `ALTER COLUMN ... SET NOT NULL` | ACCESS EXCLUSIVE, full scan | high |
| `ALTER COLUMN ... TYPE` | ACCESS EXCLUSIVE, usually a rewrite | high |
| `ADD CONSTRAINT ... FOREIGN KEY` / `CHECK` without `NOT VALID` | SHARE ROW EXCLUSIVE / ACCESS EXCLUSIVE, full scan | high |
| the same with `NOT VALID`, then `VALIDATE CONSTRAINT` | brief, then SHARE UPDATE EXCLUSIVE | low |
| `ADD PRIMARY KEY` / `UNIQUE` without `USING INDEX` | ACCESS EXCLUSIVE, index build | high |
| `DROP TABLE`, `DROP COLUMN`, `TRUNCATE` | ACCESS EXCLUSIVE, data loss | high |
| `RENAME` | ACCESS EXCLUSIVE, brief, but breaks running code | medium |
| `DROP INDEX` without `CONCURRENTLY` | ACCESS EXCLUSIVE | medium |
| `VACUUM FULL`, `CLUSTER`, `SET TABLESPACE` | ACCESS EXCLUSIVE, rewrite | high |
| `UPDATE` / `DELETE` without `WHERE` | row locks on every row | high |
| anything not recognised | | medium, "review it by hand" |

Several actions in one `ALTER TABLE` are read one by one; the statement takes
the worst.

## Table sizes and blocking

With a database (`DATABASE_URL`, or the variable `--database-url-env` names),
each table's size is read from `pg_class.reltuples` (the planner's estimate,
never a `count(*)` that would itself scan) and `pg_total_relation_size`, in a
read-only transaction. A statement that takes ACCESS EXCLUSIVE, EXCLUSIVE,
SHARE ROW EXCLUSIVE or SHARE on a table of 100,000 rows or more
(`big_table_rows` on the tool) and scans, rewrites or is already high risk is
marked `BLOCKS`. Scans and rewrites also get a deliberately rough time
estimate (500,000 rows a second). A table never analysed has no estimate.

Without a database the risks are still reported; nothing is called blocking.

## Requirements

`vigyl migration check` runs the database server's `migration-check` mode
(`@vigylx/mcp-servers`): the copy next to the CLI when it is installed,
otherwise `vigyl-mcp-database` on the PATH.
