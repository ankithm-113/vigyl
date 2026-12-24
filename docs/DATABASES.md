# More databases

Besides Postgres ([SQL-CONSOLE.md](SQL-CONSOLE.md)), `@vigylx/mcp-servers`
ships servers for Redis, ClickHouse, Elasticsearch/OpenSearch, MySQL/MariaDB
and MongoDB. Every tool carries a risk tag: `read` runs without asking,
`write` and `destructive` always ask (and every one of them is also in the
daemon's always-approve list, whatever a server claims). Every result is fenced
as untrusted data, capped in size, and masked ([DATA-MASKING.md](DATA-MASKING.md)).

No native dependencies were added. Redis is spoken directly (RESP over
`node:net`/`node:tls`), ClickHouse and Elasticsearch over HTTP, and MySQL and
MongoDB use their pure-JavaScript drivers (`mysql2`, `mongodb` 6), installed
as optional dependencies without install scripts.

```json
{
  "mcp_servers": [
    { "name": "redis", "command": "vigyl-mcp-redis", "env": { "REDIS_URL": "${REDIS_URL}" } },
    { "name": "clickhouse", "command": "vigyl-mcp-clickhouse",
      "env": { "CLICKHOUSE_URL": "${CLICKHOUSE_URL}", "CLICKHOUSE_USER": "${CLICKHOUSE_USER}", "CLICKHOUSE_PASSWORD": "${CLICKHOUSE_PASSWORD}" } },
    { "name": "elasticsearch", "command": "vigyl-mcp-elasticsearch",
      "env": { "ELASTICSEARCH_URL": "${ELASTICSEARCH_URL}", "ELASTICSEARCH_API_KEY": "${ELASTICSEARCH_API_KEY}" } },
    { "name": "mysql", "command": "vigyl-mcp-mysql", "env": { "MYSQL_URL": "${MYSQL_URL}" } },
    { "name": "mongodb", "command": "vigyl-mcp-mongodb", "env": { "MONGODB_URL": "${MONGODB_URL}" } }
  ]
}
```

## Redis (`vigyl-mcp-redis`)

`REDIS_URL` is `rediss://[user:password@]host:port/db`. Plain `redis://` is
accepted only for `127.0.0.1` and `::1`, or with `VIGYL_REDIS_ALLOW_PLAINTEXT=true`.
`REDIS_PASSWORD` is used when the URL has none.

| Tool | Risk | |
|---|---|---|
| `redis_info` | read | INFO for one section, parsed |
| `redis_dbsize`, `redis_type`, `redis_ttl` | read | |
| `redis_scan` | read | SCAN with MATCH, up to 1000 keys |
| `redis_keys` | read | KEYS only when the database has at most 1000 keys (KEYS blocks the server) |
| `redis_get` | read | string values up to 64 KB, checked with STRLEN first |
| `redis_set`, `redis_expire` | write | |
| `redis_del` | destructive | up to 100 named keys, no patterns |
| `redis_flushdb` | destructive | the configured database only; `confirm_db` must be its number. Never FLUSHALL. |

The client sends only an allow-list of commands. `CONFIG`, `MODULE`, `EVAL`,
`EVALSHA`, `FUNCTION`, `SCRIPT`, `DEBUG`, `FLUSHALL`, `SHUTDOWN`, `ACL`,
`CLIENT`, `MONITOR`, `MIGRATE`, `REPLICAOF` and anything else not on the list
are refused before a byte is sent. One connection per call, a 10 s timeout, a
1 MB reply cap and nesting and array-length caps.

## ClickHouse (`vigyl-mcp-clickhouse`)

`CLICKHOUSE_URL` (https, or http to 127.0.0.1), `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`.

| Tool | Risk | |
|---|---|---|
| `ch_query` | read | one SELECT/WITH; default 200 rows, max 2000 |
| `ch_tables` | read | system.tables |
| `ch_count` | read | `count()` for a table and condition: run it before a delete |
| `ch_delete_rows` | destructive | `ALTER TABLE t DELETE WHERE ...` on one named table; a condition matching everything is refused |

Reads are sent as GET (ClickHouse runs GET read-only) with `readonly=2`,
`max_execution_time=10`, `max_result_rows` and `result_overflow_mode=break`,
and the query is wrapped as `SELECT * FROM (...) LIMIT n+1`. `readonly=2`
refuses writes and DDL like `readonly=1` does, but lets the request set those
limits, which `readonly=1` would reject. `SETTINGS`, `FORMAT` and `INTO OUTFILE`
in the query are refused: Vigyl sets them.

## Elasticsearch / OpenSearch (`vigyl-mcp-elasticsearch`)

`ELASTICSEARCH_URL` (https, or http to 127.0.0.1) and either
`ELASTICSEARCH_API_KEY` or `ELASTICSEARCH_USERNAME` + `ELASTICSEARCH_PASSWORD`.
OpenSearch speaks the same API.

| Tool | Risk | |
|---|---|---|
| `es_health` | read | `_cluster/health` |
| `es_indices` | read | `_cat/indices` |
| `es_search` | read | at most 100 hits, `timeout: 10s` |
| `es_count` | read | run it before a delete |
| `es_delete_by_query` | destructive | one named index, a real query (`match_all` refused), started as a task |
| `es_delete_index` | destructive | one concrete index: never a wildcard, a list, `_all` or a dot (system) index |

Scripts (`script`, `script_fields`, `runtime_mappings`, `scripted_metric`) are
refused anywhere in a query: they run code on the cluster.

## MySQL / MariaDB (`vigyl-mcp-mysql`)

`MYSQL_URL` is `mysql://user:password@host:3306/db`. TLS is on and verified by
default; `VIGYL_MYSQL_TLS=no-verify` skips verification, `false` turns TLS off
(local only).

| Tool | Risk | |
|---|---|---|
| `mysql_query` | read | one SELECT/WITH in `START TRANSACTION READ ONLY` (rolled back), `MAX_EXECUTION_TIME` 10 s, rows capped by wrapping |
| `mysql_tables` | read | information_schema.tables |
| `mysql_write_preview` | read | INSERT/UPDATE/DELETE/REPLACE in a transaction that is always rolled back; affected rows; preview id |
| `mysql_write` | destructive | the previewed statements with the same id, summary and SQL hash; rolls back if more rows are affected than previewed |

MySQL commits DDL on the spot, so it cannot be previewed or rolled back: DDL is
refused in both write tools. The read wrapping also protects against it: DDL
cannot be written inside `SELECT * FROM (...)`. `multipleStatements` is off.

## MongoDB (`vigyl-mcp-mongodb`)

`MONGODB_URL` is `mongodb://` or `mongodb+srv://`, naming the database. The
driver is `mongodb` 6 (version 7 needs Node 20.19 or newer); its native
add-ons (kerberos, snappy, zstd, client-side encryption) are optional peers and
are not installed.

| Tool | Risk | |
|---|---|---|
| `mongo_collections` | read | |
| `mongo_find` | read | filter, projection, sort; at most 500 documents; `maxTimeMS` 10 s |
| `mongo_count` | read | |
| `mongo_aggregate` | read | up to 20 stages, `$limit` appended, no disk use |
| `mongo_delete_preview` | read | counts the matches; preview id and summary |
| `mongo_delete_many` | destructive | needs the preview; if more documents match now than were counted, nothing is deleted |

MongoDB has no read-only transaction, so give Vigyl a user with a read role
(plus delete on the collections you want to clean up, if any). Vigyl also
refuses `$where`, `$function` and `$accumulator` anywhere (they run JavaScript
on the server), the `$out` and `$merge` stages, `system.*` collections and an
empty delete filter.

## Driver not installed

`mysql2` and `mongodb` are optional dependencies. If an install skipped them
(`--omit=optional`), the server starts but each tool answers "The mysql2
driver is not installed ..." instead of failing obscurely.
