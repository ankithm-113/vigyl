---
id: postgres-pool-exhausted
title: Postgres connection pool exhausted
triggers: ["too many connections", "connection pool exhausted", "remaining connection slots are reserved", "sorry, too many clients"]
owner: backend-team
service: postgres
---
# Postgres connection pool exhausted

Applications start failing with "too many connections" or time out waiting for a
pooled connection. Usually one service leaks connections or holds idle ones open.

Needs the database MCP server (`db_query`) and, for step 4, the Kubernetes one.
Change `api` and `prod` to your own deployment and namespace.

1. [read] How close are we to the limit: `db_query {"sql":"SELECT count(*) AS used, current_setting('max_connections')::int AS max FROM pg_stat_activity"}`
2. [read] Who holds the connections: `db_query {"sql":"SELECT usename, application_name, state, count(*) FROM pg_stat_activity GROUP BY 1, 2, 3 ORDER BY 4 DESC","limit":20}`
3. [read] Long idle-in-transaction sessions: `db_query {"sql":"SELECT pid, application_name, now() - state_change AS idle_for FROM pg_stat_activity WHERE state = 'idle in transaction' ORDER BY idle_for DESC","limit":20}`
4. [write] Restart the service that holds the most connections: `k8s_restart {"deployment":"api","namespace":"prod"}`
5. [destructive] Terminate connections idle for over an hour: `psql -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle' AND state_change < now() - interval '1 hour'"`
6. [read] Confirm usage is back under 80%: `db_query {"sql":"SELECT round(100.0 * count(*) / current_setting('max_connections')::int) AS percent_used FROM pg_stat_activity"}`

Afterwards: find the leak. A pool size per instance times the number of instances
must stay below `max_connections` minus the reserved slots.
