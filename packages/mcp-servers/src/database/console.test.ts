import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import { TOOL_RISKS, registerDatabaseTools, type DatabasePool, type QueryResult } from './index';
import {
  CONSOLE_DEFAULT_ROWS,
  CONSOLE_MAX_ROWS,
  PREVIEW_TTL_MS,
  adviseIndexes,
  cappedQuery,
  filterColumns,
  oneStatement,
  writePlan,
} from './console';
import { allowedRestoreTargets, pgEnvFromUrl, restoreRefusal } from './pg-env';
import type { CliOptions, CliRun } from '../shared/workspace-cli';

const NL = String.fromCharCode(10);

type Answer = (sql: string, values: unknown[]) => Partial<QueryResult> | Error | undefined;

interface Session {
  statements: string[];
  released: boolean;
}

/**
 * A fake Postgres: it records every statement per connection, knows whether a
 * READ ONLY transaction is open, and refuses a write inside one with 25006,
 * the way Postgres does.
 */
function fakePg(answer: Answer = () => undefined): { pool: DatabasePool; sessions: Session[]; all: () => string[] } {
  const sessions: Session[] = [];
  const pool = {
    connect: async () => {
      const session: Session = { statements: [], released: false };
      sessions.push(session);
      let readOnly = false;
      return {
        query: async (sql: string, values: unknown[] = []) => {
          session.statements.push(sql);
          const lower = sql.trim().toLowerCase();
          if (lower === 'begin transaction read only') readOnly = true;
          if (lower === 'rollback' || lower === 'commit') readOnly = false;
          const writes = new RegExp('(^|[ (])(insert|update|delete|create|drop|alter|truncate)[ ]', 'i');
          if (readOnly && !lower.startsWith('explain') && writes.test(lower)) {
            throw Object.assign(new Error('cannot execute in a read-only transaction'), { code: '25006' });
          }
          const out = answer(sql, values);
          if (out instanceof Error) throw out;
          return { rows: out?.rows ?? [], rowCount: out?.rowCount ?? out?.rows?.length ?? 0, fields: out?.fields };
        },
        release: () => {
          session.released = true;
        },
      };
    },
    query: async () => ({ rows: [], rowCount: 0 }),
    end: async () => undefined,
  } as unknown as DatabasePool;
  return { pool, sessions, all: () => sessions.flatMap((s) => s.statements) };
}

interface Tool {
  config: { description: string; annotations?: Record<string, unknown> };
  call: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

function tools(pool: DatabasePool, options: Parameters<typeof registerDatabaseTools>[2] = {}): Map<string, Tool> {
  const out = new Map<string, Tool>();
  const server = {
    registerTool(name: string, config: Tool['config'], handler: Tool['call']) {
      out.set(name, { config, call: handler });
    },
  };
  registerDatabaseTools(server as never, pool, options);
  return out;
}

const text = (r: { content: Array<{ text: string }> }): string => r.content.map((p) => p.text).join(NL);

/** The JSON inside a fenced result. */
function payload(r: { content: Array<{ text: string }> }): Record<string, unknown> {
  const body = text(r);
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  return JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
}

async function call(map: Map<string, Tool>, name: string, args: unknown): Promise<{ content: Array<{ text: string }>; isError?: boolean }> {
  const tool = map.get(name);
  assert.ok(tool, name);
  return tool.call(args);
}

describe('risk tags of the console tools', () => {
  it('reads are read, the write is destructive, the snapshot is a write', () => {
    for (const name of ['sql_query', 'sql_explain', 'sql_write_preview', 'sql_slow_queries', 'sql_index_advice', 'migration_check', 'db_snapshots']) {
      assert.equal(TOOL_RISKS[name], 'read', name);
    }
    assert.equal(TOOL_RISKS.sql_write, 'destructive');
    assert.equal(TOOL_RISKS.db_restore, 'destructive');
    assert.equal(TOOL_RISKS.db_snapshot, 'write');
  });
});

describe('sql_query', () => {
  it('runs in a READ ONLY transaction with a statement timeout, and always rolls back', async () => {
    const pg = fakePg(() => ({ rows: [{ id: 1 }] }));
    const result = await call(tools(pg.pool), 'sql_query', { sql: 'SELECT id FROM users' });
    assert.equal(result.isError, undefined, text(result));
    const s = pg.sessions[0]!.statements;
    assert.equal(s[0], 'BEGIN TRANSACTION READ ONLY');
    assert.equal(s[1], 'SET LOCAL statement_timeout = 10000');
    assert.equal(s[s.length - 1], 'ROLLBACK');
    assert.ok(pg.sessions[0]!.released);
  });

  it('caps rows in the database by wrapping the query, whatever LIMIT the text says', async () => {
    const pg = fakePg(() => ({ rows: Array.from({ length: 5000 }, (_, i) => ({ i })) }));
    const result = await call(tools(pg.pool), 'sql_query', { sql: 'SELECT i FROM big LIMIT 100000' });
    const sent = pg.sessions[0]!.statements[2]!;
    assert.ok(sent.startsWith('SELECT * FROM (SELECT i FROM big LIMIT 100000'), sent);
    assert.ok(sent.endsWith(') AS vigyl_q LIMIT ' + (CONSOLE_DEFAULT_ROWS + 1)), sent);
    const body = payload(result);
    assert.equal(body.returned, CONSOLE_DEFAULT_ROWS);
    assert.equal(body.truncated, true);
  });

  it('clamps the requested limit to the maximum', async () => {
    const pg = fakePg(() => ({ rows: [] }));
    await call(tools(pg.pool), 'sql_query', { sql: 'SELECT 1', limit: 999_999, timeout_ms: 999_999 });
    assert.ok(pg.sessions[0]!.statements[2]!.endsWith('LIMIT ' + (CONSOLE_MAX_ROWS + 1)));
    assert.equal(pg.sessions[0]!.statements[1], 'SET LOCAL statement_timeout = 30000');
  });

  it('a trailing line comment cannot swallow the closing parenthesis', () => {
    const statement = oneStatement('SELECT 1 -- note');
    assert.ok(typeof statement !== 'string');
    const sql = cappedQuery(statement, 10);
    assert.ok(sql.includes('-- note' + NL + ') AS vigyl_q'), sql);
  });

  it('refuses writes, several statements and unbalanced parentheses before the database sees them', async () => {
    const pg = fakePg();
    const t = tools(pg.pool);
    for (const sql of ['DELETE FROM users', 'SELECT 1; SELECT 2', 'SELECT 1) AS a, (SELECT 2', 'EXPLAIN SELECT 1', "SELECT 'open"]) {
      const result = await call(t, 'sql_query', { sql });
      assert.equal(result.isError, true, sql);
    }
    assert.equal(pg.sessions.length, 0);
  });

  it('a data-modifying CTE that slips past the filter is still stopped by the read-only transaction', async () => {
    const pg = fakePg();
    const statement = oneStatement('WITH x AS (SELECT 1) SELECT * FROM x');
    assert.ok(typeof statement !== 'string');
    // Straight to the database, as if the string check had missed it.
    const { readOnly } = await import('./console');
    await assert.rejects(readOnly(pg.pool, 'WITH gone AS (DELETE FROM users RETURNING *) SELECT * FROM gone', [], 1000), (err: { code?: string }) => err.code === '25006');
    assert.equal(pg.sessions[0]!.statements.at(-1), 'ROLLBACK');
  });
});

describe('sql_explain', () => {
  const plan = [{ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'users', Schema: 'public', 'Plan Rows': 10, Filter: "(users.email = 'x'::text)" } }];

  it('explains without ANALYZE by default, in a read-only transaction', async () => {
    const pg = fakePg((sql) => (sql.startsWith('EXPLAIN') ? { rows: [{ 'QUERY PLAN': plan }] } : undefined));
    const result = await call(tools(pg.pool), 'sql_explain', { sql: 'UPDATE users SET name = 1 WHERE id = 2' });
    assert.equal(result.isError, undefined, text(result));
    const sent = pg.sessions[0]!.statements[2]!;
    assert.ok(sent.startsWith('EXPLAIN (VERBOSE, FORMAT JSON) UPDATE'), sent);
    assert.equal(sent.includes('ANALYZE'), false);
    assert.equal(pg.sessions[0]!.statements[0], 'BEGIN TRANSACTION READ ONLY');
  });

  it('ANALYZE only for a read query', async () => {
    const pg = fakePg(() => ({ rows: [{ 'QUERY PLAN': plan }] }));
    const t = tools(pg.pool);
    const refused = await call(t, 'sql_explain', { sql: 'DELETE FROM users WHERE id = 1', analyze: true });
    assert.equal(refused.isError, true);
    assert.equal(pg.sessions.length, 0);
    const ok = await call(t, 'sql_explain', { sql: 'SELECT * FROM users', analyze: true });
    assert.equal(ok.isError, undefined, text(ok));
    assert.ok(pg.sessions[0]!.statements[2]!.startsWith('EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) SELECT'));
    assert.equal(pg.sessions[0]!.statements[0], 'BEGIN TRANSACTION READ ONLY');
  });
});

describe('sql_write_preview and sql_write', () => {
  const counts: Answer = (sql) => {
    if (sql.startsWith('UPDATE')) return { rowCount: 3 };
    if (sql.startsWith('DELETE')) return { rowCount: 1 };
    return undefined;
  };

  it('the preview always rolls back and reports rows per statement', async () => {
    const pg = fakePg(counts);
    const result = await call(tools(pg.pool), 'sql_write_preview', { sql: "UPDATE users SET plan = 'pro' WHERE id < 4; DELETE FROM carts WHERE id = 9;" });
    assert.equal(result.isError, undefined, text(result));
    const s = pg.sessions[0]!.statements;
    assert.equal(s[0], 'BEGIN');
    assert.ok(s.includes('SET LOCAL statement_timeout = 10000'));
    assert.ok(s.includes('SET LOCAL lock_timeout = 5000'));
    assert.equal(s.at(-1), 'ROLLBACK');
    assert.equal(s.includes('COMMIT'), false);
    const body = payload(result);
    assert.equal(body.rolledBack, true);
    assert.equal(body.preview_summary, '2 statements: #1 UPDATE 3 rows; #2 DELETE 1 row');
    assert.ok(typeof body.suggestion === 'string' && String(body.suggestion).includes('db_snapshot'));
  });

  it('rolls back when a statement fails, and returns no preview id', async () => {
    const pg = fakePg((sql) => (sql.startsWith('DELETE') ? Object.assign(new Error('x'), { code: '42P01' }) : undefined));
    const result = await call(tools(pg.pool), 'sql_write_preview', { sql: 'UPDATE a SET b = 1 WHERE c = 2; DELETE FROM missing WHERE d = 1' });
    assert.equal(result.isError, true);
    assert.ok(text(result).includes('#2'));
    assert.equal(pg.sessions[0]!.statements.at(-1), 'ROLLBACK');
  });

  it('a write runs only with the preview id, the same SQL and the same summary, once', async () => {
    const pg = fakePg(counts);
    const t = tools(pg.pool);
    const sql = 'UPDATE users SET plan = 1 WHERE id < 4';
    const preview = payload(await call(t, 'sql_write_preview', { sql }));
    const id = String(preview.preview_id);
    const summary = String(preview.preview_summary);

    const otherSql = await call(t, 'sql_write', { sql: sql + ' AND 1 = 1', preview_id: id, preview_summary: summary });
    assert.equal(otherSql.isError, true);
    assert.ok(text(otherSql).includes('differ'));
    // The id was used by that attempt: one use, whatever the outcome.
    const again = await call(t, 'sql_write', { sql, preview_id: id, preview_summary: summary });
    assert.equal(again.isError, true);
    assert.ok(text(again).includes('No such preview'));

    const fresh = payload(await call(t, 'sql_write_preview', { sql }));
    const wrongSummary = await call(t, 'sql_write', { sql, preview_id: fresh.preview_id, preview_summary: 'anything' });
    assert.equal(wrongSummary.isError, true);

    const third = payload(await call(t, 'sql_write_preview', { sql }));
    const before = pg.sessions.length;
    const ok = await call(t, 'sql_write', { sql, preview_id: third.preview_id, preview_summary: third.preview_summary });
    assert.equal(ok.isError, undefined, text(ok));
    const s = pg.sessions[before]!.statements;
    assert.equal(s[0], 'BEGIN');
    assert.equal(s.at(-1), 'COMMIT');
    assert.ok(pg.sessions[before]!.released);
  });

  it('a preview expires after 10 minutes', async () => {
    let clock = 1_000_000;
    const pg = fakePg(counts);
    const t = tools(pg.pool, { now: () => clock });
    const sql = 'DELETE FROM carts WHERE id = 9';
    const preview = payload(await call(t, 'sql_write_preview', { sql }));
    clock += PREVIEW_TTL_MS + 1;
    const late = await call(t, 'sql_write', { sql, preview_id: preview.preview_id, preview_summary: preview.preview_summary });
    assert.equal(late.isError, true);
  });

  it('rolls back when a statement now touches more rows than the preview showed', async () => {
    let rows = 3;
    const pg = fakePg((sql) => (sql.startsWith('UPDATE') ? { rowCount: rows } : undefined));
    const t = tools(pg.pool);
    const sql = 'UPDATE users SET a = 1 WHERE b = 2';
    const preview = payload(await call(t, 'sql_write_preview', { sql }));
    rows = 300;
    const before = pg.sessions.length;
    const result = await call(t, 'sql_write', { sql, preview_id: preview.preview_id, preview_summary: preview.preview_summary });
    assert.equal(result.isError, true);
    assert.ok(text(result).includes('300'));
    assert.ok(pg.sessions[before]!.statements.includes('ROLLBACK'));
    assert.equal(pg.sessions[before]!.statements.includes('COMMIT'), false);
  });

  it('refuses transaction control, COPY, SET and role changes', () => {
    for (const sql of ['BEGIN; UPDATE a SET b = 1', 'COMMIT', "COPY users FROM '/etc/passwd'", 'SET search_path = x', 'DROP DATABASE prod', 'ALTER SYSTEM SET x = 1', 'CREATE ROLE r']) {
      assert.equal(typeof writePlan(sql, []), 'string', sql);
    }
    assert.equal(typeof writePlan('UPDATE a SET b = 1; UPDATE c SET d = 1', [1]), 'string');
  });

  it('CREATE INDEX CONCURRENTLY is checked but not dry-run, and runs on its own without a transaction', async () => {
    const pg = fakePg();
    const t = tools(pg.pool);
    const sql = 'CREATE INDEX CONCURRENTLY idx_a ON orders (status)';
    assert.equal(typeof writePlan(sql + '; UPDATE a SET b = 1', []), 'string');
    const preview = payload(await call(t, 'sql_write_preview', { sql }));
    assert.equal(pg.sessions.length, 0, 'the preview does not build the index');
    assert.ok(String(preview.preview_summary).includes('not dry-run'));
    const ok = await call(t, 'sql_write', { sql, preview_id: preview.preview_id, preview_summary: preview.preview_summary });
    assert.equal(ok.isError, undefined, text(ok));
    const s = pg.sessions[0]!.statements;
    assert.equal(s.includes('BEGIN'), false);
    assert.ok(s.includes(sql));
    assert.equal(s.at(-1), 'RESET statement_timeout');
  });
});

describe('slow queries and index advice', () => {
  it('says clearly when pg_stat_statements is missing', async () => {
    const pg = fakePg(() => ({ rows: [] }));
    const result = await call(tools(pg.pool), 'sql_slow_queries', {});
    assert.equal(result.isError, true);
    assert.ok(text(result).includes('pg_stat_statements is not installed'));
  });

  it('falls back to the pre-13 column names', async () => {
    const pg = fakePg((sql) => {
      if (sql.includes('pg_extension')) return { rows: [{ ok: 1 }] };
      if (sql.includes('total_exec_time')) return Object.assign(new Error('no column'), { code: '42703' });
      if (sql.includes('pg_stat_statements')) return { rows: [{ queryid: '1', calls: 5, total_ms: 100, mean_ms: 20, query: 'SELECT 1' }] };
      return undefined;
    });
    const result = await call(tools(pg.pool), 'sql_slow_queries', { top: 5 });
    assert.equal(result.isError, undefined, text(result));
    assert.equal((payload(result).byTotalTime as unknown[]).length, 1);
  });

  it('suggests CREATE INDEX CONCURRENTLY for a selective seq scan on a big table, as text', () => {
    const plan = { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', Schema: 'public', 'Plan Rows': 40, Filter: "((orders.status = 'open'::text) AND (orders.created_at > now()))" };
    const advice = adviseIndexes(plan, new Map([['public.orders', 2_000_000]]));
    assert.equal(advice.length, 1);
    assert.equal(advice[0]!.sql, 'CREATE INDEX CONCURRENTLY "idx_orders_status_created_at" ON "public"."orders" ("status", "created_at")');
    assert.equal(adviseIndexes(plan, new Map([['public.orders', 500]])).length, 0, 'small tables are fine');
    assert.equal(adviseIndexes({ ...plan, 'Plan Rows': 1_500_000 }, new Map([['public.orders', 2_000_000]])).length, 0, 'not selective');
  });

  it('reads filter columns, equality first', () => {
    assert.deepEqual(filterColumns("((t.a > 5) AND (t.b = 'x'::text))"), ['b', 'a']);
    assert.deepEqual(filterColumns('(c IS NULL)'), ['c']);
  });

  it('never creates the index itself', async () => {
    const plan = [{ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', Schema: 'public', 'Plan Rows': 4, Filter: '(orders.status = 1)' } }];
    const pg = fakePg((sql) => {
      if (sql.startsWith('EXPLAIN')) return { rows: [{ 'QUERY PLAN': plan }] };
      if (sql.includes('pg_class')) return { rows: [{ name: 'public.orders', rows: 5_000_000, bytes: 1 }] };
      return undefined;
    });
    const result = await call(tools(pg.pool), 'sql_index_advice', { sql: 'SELECT * FROM orders WHERE status = 1' });
    assert.equal(result.isError, undefined, text(result));
    assert.equal(((payload(result).suggestions as unknown[]) ?? []).length, 1);
    assert.equal(pg.all().some((s) => s.toUpperCase().startsWith('CREATE')), false);
    for (const session of pg.sessions) assert.equal(session.statements[0], 'BEGIN TRANSACTION READ ONLY');
  });
});

describe('migration_check tool', () => {
  it('estimates sizes from pg_class.reltuples and warns on a blocking statement', async () => {
    const pg = fakePg((sql) => (sql.includes('pg_class') ? { rows: [{ name: 'public.orders', rows: 3_000_000, bytes: 9 }] } : undefined));
    const result = await call(tools(pg.pool), 'migration_check', { sql: 'CREATE INDEX idx ON orders (status);' });
    const body = payload(result);
    assert.equal(body.blocking, 1);
    assert.ok(String(body.text).includes('BLOCKS'));
  });
});

describe('snapshot and restore', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-ds-snap-')));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { VIGYL_WORKSPACE: root, DATABASE_URL: 'postgresql://app:pw-not-real@db.internal:5432/app' };

  function fakeRun(record: Array<{ bin: string; args: readonly string[]; env: NodeJS.ProcessEnv }>, listCode = 0) {
    return async (bin: string, args: readonly string[], options: CliOptions): Promise<CliRun> => {
      record.push({ bin, args, env: options.env });
      if (bin === 'pg_dump') {
        const file = args[args.indexOf('--file') + 1]!;
        fs.writeFileSync(file, 'PGDMP fake archive');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === '--list') return { code: listCode, stdout: listCode === 0 ? ';' + NL + '1; 2615 2200 SCHEMA - public' + NL : '', stderr: listCode === 0 ? '' : 'bad archive' };
      return { code: 0, stdout: '', stderr: '' };
    };
  }

  it('dumps into .vigyl/backups with the password in the environment, then verifies with pg_restore --list', async () => {
    const calls: Array<{ bin: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const t = tools(fakePg().pool, { env, run: fakeRun(calls), now: () => Date.UTC(2026, 11, 25, 10, 15, 0) });
    const result = await call(t, 'db_snapshot', {});
    assert.equal(result.isError, undefined, text(result));
    const body = payload(result);
    assert.equal(body.file, '.vigyl/backups/app-20261225-101500.dump');
    assert.equal(body.verified, true);
    assert.equal(calls[0]!.bin, 'pg_dump');
    assert.equal(calls[0]!.args.join(' ').includes('pw-not-real'), false, 'no password on the command line');
    assert.equal(calls[0]!.env.PGPASSWORD, 'pw-not-real');
    assert.equal(calls[0]!.env.PGDATABASE, 'app');
    assert.deepEqual(calls[1]!.args.slice(0, 1), ['--list']);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(root, '.vigyl', 'backups', 'app-20261225-101500.dump')).mode & 0o777, 0o600);
    }
  });

  it('reports a snapshot that fails pg_restore --list as not verified', async () => {
    const calls: Array<{ bin: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const t = tools(fakePg().pool, { env, run: fakeRun(calls, 1), now: () => Date.UTC(2026, 11, 25, 11, 0, 0) });
    const body = payload(await call(t, 'db_snapshot', {}));
    assert.equal(body.verified, false);
  });

  it('restores only into a scratch or verify database, or one the operator allows', async () => {
    assert.match(restoreRefusal('production', []) ?? '', new RegExp('refused'));
    assert.equal(restoreRefusal('app_scratch', []), undefined);
    assert.equal(restoreRefusal('VerifyRestore', []), undefined);
    assert.equal(restoreRefusal('staging', allowedRestoreTargets('staging, other')), undefined);
    assert.ok(restoreRefusal('-c', []));
    assert.ok(restoreRefusal('a;b', []));

    const calls: Array<{ bin: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const t = tools(fakePg().pool, { env, run: fakeRun(calls) });
    fs.mkdirSync(path.join(root, '.vigyl', 'backups'), { recursive: true });
    fs.writeFileSync(path.join(root, '.vigyl', 'backups', 'x.dump'), 'PGDMP');
    const refused = await call(t, 'db_restore', { file: '.vigyl/backups/x.dump', target_database: 'app' });
    assert.equal(refused.isError, true);
    assert.equal(calls.length, 0);

    const ok = await call(t, 'db_restore', { file: '.vigyl/backups/x.dump', target_database: 'app_scratch' });
    assert.equal(ok.isError, undefined, text(ok));
    assert.equal(calls[0]!.args[0], '--list');
    const restore = calls[1]!;
    assert.ok(restore.args.includes('--clean'));
    assert.equal(restore.args[restore.args.indexOf('--dbname') + 1], 'app_scratch');
    assert.equal(restore.env.PGDATABASE, 'app_scratch');
    assert.equal(payload(ok).target_database, 'app_scratch');

    const allowed = tools(fakePg().pool, { env: { ...env, VIGYL_DB_ALLOW_RESTORE_TO: 'staging' }, run: fakeRun([]) });
    assert.equal((await call(allowed, 'db_restore', { file: '.vigyl/backups/x.dump', target_database: 'staging' })).isError, undefined);
  });

  it('refuses a snapshot file outside the workspace', async () => {
    const t = tools(fakePg().pool, { env, run: fakeRun([]) });
    const result = await call(t, 'db_restore', { file: '/etc/hosts', target_database: 'app_scratch' });
    assert.equal(result.isError, true);
  });

  it('the restore description names the target rule, so the approval explains it', () => {
    const t = tools(fakePg().pool, { env });
    assert.ok(t.get('db_restore')!.config.description.includes('scratch'));
  });

  it('pgEnvFromUrl keeps the password out of the arguments and can point at another database', () => {
    const target = pgEnvFromUrl('postgres://u:p%40ss@[::1]:6543/main?sslmode=require', 'main_verify');
    assert.equal(target.env.PGHOST, '::1');
    assert.equal(target.env.PGPASSWORD, 'p@ss');
    assert.equal(target.env.PGDATABASE, 'main_verify');
    assert.equal(target.env.PGSSLMODE, 'require');
    assert.throws(() => pgEnvFromUrl('mysql://x/y'));
  });
});
