/**
 * The safe SQL console, slow-query detective, migration guard and one-tap
 * snapshot/restore (features 79, 80, 81, 83) on the Postgres server.
 *
 * Reads run in BEGIN TRANSACTION READ ONLY with a LOCAL statement_timeout,
 * which Postgres enforces itself; the string checks only give clearer errors.
 * The row cap is enforced by wrapping the query (SELECT * FROM (...) LIMIT n+1)
 * and slicing what comes back, never by trusting a LIMIT in the text.
 *
 * A write is two steps. sql_write_preview runs the statements inside BEGIN
 * and ALWAYS rolls back, reporting the rows each statement touched; it returns
 * a preview id and a summary. sql_write (destructive, so a person approves it)
 * takes the same SQL, the id and the summary within 10 minutes: the SQL must
 * hash the same, the id is used once, and if any statement would now touch
 * more rows than the preview showed, it rolls back and changes nothing. The
 * approval shows the summary, so the person sees the counts they approve.
 *
 * db_snapshot runs pg_dump -Fc into <workspace>/.vigyl/backups through
 * execFile (no shell, password in PGPASSWORD, never on the command line) and
 * verifies it with pg_restore --list. db_restore only targets a database named
 * for it (scratch/verify) unless the operator allows the name.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

import { dataResult, errorResult } from '../shared/untrusted';
import {
  CLI_CHANGE_TIMEOUT_MS,
  CLI_READ_TIMEOUT_MS,
  CliError,
  PreviewStore,
  childEnv,
  cliFailure,
  confinePath,
  isPreviewId,
  resolveWorkspace,
  runCli,
  shown,
  type CliOptions,
  type CliRun,
} from '../shared/workspace-cli';
import { describeDatabaseError, type DatabasePool, type PoolClient, type QueryResult } from './index';
import { checkMigration, formatMigrationReport, type TableSize } from './migration';
import { allowedRestoreTargets, pgEnvFromUrl, restoreRefusal } from './pg-env';
import { checkReadOnly } from './sql';
import { normalized, parensBalanced, splitSql, type SqlStatement } from './split';

const NL = String.fromCharCode(10);

export type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
export type Register = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

export const CONSOLE_DEFAULT_ROWS = 200;
export const CONSOLE_MAX_ROWS = 2000;
export const CONSOLE_TIMEOUT_MS = 10_000;
/** Under the daemon's 35 s tool timeout. */
export const CONSOLE_MAX_TIMEOUT_MS = 30_000;
export const PREVIEW_TTL_MS = 10 * 60_000;
export const MAX_WRITE_STATEMENTS = 20;
/** A preview must not queue behind production locks for long. */
export const PREVIEW_LOCK_TIMEOUT_MS = 5_000;
export const WRITE_LOCK_TIMEOUT_MS = 10_000;
export const WRITE_MAX_TIMEOUT_MS = 10 * 60_000;
export const INDEX_ADVICE_MIN_ROWS = 10_000;

export interface ConsoleOptions {
  env?: NodeJS.ProcessEnv;
  run?: (bin: string, args: readonly string[], options: CliOptions) => Promise<CliRun>;
  now?: () => number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** BEGIN READ ONLY, LOCAL timeout, the statement, ROLLBACK always. */
export async function readOnly(pool: DatabasePool, sql: string, values: unknown[], timeoutMs: number): Promise<QueryResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query('SET LOCAL statement_timeout = ' + Math.floor(timeoutMs));
    return await client.query(sql, values);
  } finally {
    try {
      await client.query('ROLLBACK');
    } catch {
      // A dead connection cannot roll back; releasing it is what matters.
    }
    client.release();
  }
}

/** One statement from the text, or the reason there is not exactly one. */
export function oneStatement(sql: string): SqlStatement | string {
  if (sql.trim() === '') return 'The query is empty.';
  if (sql.length > 20_000) return 'That query is too long.';
  const split = splitSql(sql);
  if (split.unterminated !== undefined) return 'The SQL ends inside an unterminated ' + split.unterminated + '.';
  if (split.statements.length !== 1) return 'Exactly one statement, please (found ' + split.statements.length + ').';
  return split.statements[0]!;
}

/** The query wrapped so the database itself stops at limit+1 rows. */
export function cappedQuery(statement: SqlStatement, limit: number): string {
  // The newline keeps a trailing -- comment from swallowing the closing parenthesis.
  return 'SELECT * FROM (' + statement.text + NL + ') AS vigyl_q LIMIT ' + (limit + 1);
}

const TX_CONTROL = ['begin', 'start', 'commit', 'end', 'rollback', 'abort', 'savepoint', 'release', 'prepare', 'set', 'reset',
  'discard', 'listen', 'unlisten', 'notify', 'load', 'checkpoint', 'copy', 'vacuum', 'security'];

/** Statements that cannot run inside a transaction block. */
export function needsNoTransaction(statement: SqlStatement): boolean {
  const lower = normalized(statement.bare);
  return new RegExp('^(create (unique )?index concurrently|drop index concurrently|reindex .*concurrently)').test(lower);
}

/** Why a write statement is refused outright, or undefined. */
export function writeRefusal(statement: SqlStatement): string | undefined {
  const lower = normalized(statement.bare);
  const first = lower.split(' ')[0] ?? '';
  if (TX_CONTROL.includes(first)) {
    return first.toUpperCase() + ' is not allowed here: Vigyl runs the transaction itself' +
      (first === 'copy' || first === 'vacuum' || first === 'load' ? ' and does not touch server files or run maintenance through this tool.' : '.');
  }
  if (lower.startsWith('alter system') || lower.startsWith('create database') || lower.startsWith('drop database') ||
      lower.startsWith('alter database') || lower.startsWith('create role') || lower.startsWith('alter role') ||
      lower.startsWith('drop role') || lower.startsWith('create user') || lower.startsWith('alter user') || lower.startsWith('drop user')) {
    return 'Server, database and role changes are not done through sql_write.';
  }
  if (lower.includes(' program ')) return 'COPY ... PROGRAM is refused.';
  return undefined;
}

function sqlHash(sql: string, params: readonly unknown[]): string {
  return createHash('sha256').update(sql.trim()).update(String.fromCharCode(0)).update(JSON.stringify(params)).digest('hex');
}

interface WritePreview {
  hash: string;
  summary: string;
  counts: Array<number | null>;
  noTransaction: boolean;
}

function kindOf(statement: SqlStatement): string {
  const words = normalized(statement.bare).split(' ');
  const two = ['create', 'drop', 'alter'].includes(words[0] ?? '');
  return (two ? words.slice(0, words[1] === 'unique' ? 3 : 2) : words.slice(0, 1)).join(' ').toUpperCase();
}

function countText(n: number | null): string {
  if (n === null) return 'done';
  return n === 1 ? '1 row' : n + ' rows';
}

const RISKY_KINDS = ['UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'DROP TABLE', 'DROP COLUMN', 'ALTER TABLE', 'DROP SCHEMA', 'DROP INDEX'];

/** Walk an EXPLAIN (FORMAT JSON) plan. */
interface PlanNode {
  'Node Type'?: string;
  'Relation Name'?: string;
  Schema?: string;
  Alias?: string;
  'Plan Rows'?: number;
  'Total Cost'?: number;
  Filter?: string;
  Plans?: PlanNode[];
}

export function planNodes(plan: PlanNode | undefined, out: PlanNode[] = [], depth = 0): PlanNode[] {
  if (!plan || depth > 64) return out;
  out.push(plan);
  for (const child of plan.Plans ?? []) planNodes(child, out, depth + 1);
  return out;
}

/** The plan object out of an EXPLAIN (FORMAT JSON) result row. */
export function explainPlan(result: QueryResult): PlanNode | undefined {
  const row = result.rows[0];
  if (!row) return undefined;
  let value = row['QUERY PLAN'] ?? Object.values(row)[0];
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const top = Array.isArray(value) ? (value[0] as { Plan?: PlanNode } | undefined) : undefined;
  return top?.Plan;
}

/** Columns compared in a plan Filter, equality first: "(orders.status = 'open'::text)" gives status. */
export function filterColumns(filter: string): string[] {
  const equal: string[] = [];
  const other: string[] = [];
  const pattern = new RegExp('(?:^|[( ])(?:[A-Za-z_][A-Za-z0-9_]*[.])?([A-Za-z_][A-Za-z0-9_]*) (=|<>|<=|>=|<|>|~~|IS |= ANY)', 'g');
  for (const match of filter.matchAll(pattern)) {
    const column = match[1]!;
    if (['and', 'or', 'not', 'true', 'false', 'null'].includes(column.toLowerCase())) continue;
    const target = match[2] === '=' || match[2] === '= ANY' ? equal : other;
    if (!equal.includes(column) && !other.includes(column)) target.push(column);
  }
  return [...equal, ...other].slice(0, 3);
}

function quoteIdent(name: string): string {
  return '"' + name.split('"').join('""') + '"';
}

export interface IndexSuggestion {
  table: string;
  columns: string[];
  estimatedRows: number;
  tableRows: number;
  sql: string;
  why: string;
}

/** Seq scans over big tables that keep a small share of rows: each is a CREATE INDEX CONCURRENTLY suggestion (text only). */
export function adviseIndexes(plan: PlanNode | undefined, tableRows: ReadonlyMap<string, number>, minRows = INDEX_ADVICE_MIN_ROWS): IndexSuggestion[] {
  const out: IndexSuggestion[] = [];
  for (const node of planNodes(plan)) {
    if (node['Node Type'] !== 'Seq Scan' || !node['Relation Name'] || !node.Filter) continue;
    const table = (node.Schema ?? 'public') + '.' + node['Relation Name'];
    const total = tableRows.get(table);
    if (total === undefined || total < minRows) continue;
    const kept = node['Plan Rows'] ?? total;
    const share = kept / total;
    if (share > 0.05) continue;
    const columns = filterColumns(node.Filter);
    if (columns.length === 0) continue;
    const name = ('idx_' + node['Relation Name'] + '_' + columns.join('_')).toLowerCase().slice(0, 63);
    out.push({
      table,
      columns,
      estimatedRows: Math.round(kept),
      tableRows: Math.round(total),
      sql: 'CREATE INDEX CONCURRENTLY ' + quoteIdent(name) + ' ON ' + quoteIdent(node.Schema ?? 'public') + '.' +
        quoteIdent(node['Relation Name']) + ' (' + columns.map(quoteIdent).join(', ') + ')',
      why: 'A sequential scan reads all ~' + Math.round(total) + ' rows of ' + table + ' to keep ~' + Math.round(kept) +
        ' (' + (share * 100).toFixed(2) + '%) by ' + node.Filter.slice(0, 200) + '.',
    });
  }
  return out;
}

/** reltuples (and total size) for schema.table names, read in a read-only transaction. */
export async function tableSizes(pool: DatabasePool, tables: readonly string[]): Promise<Map<string, TableSize>> {
  const sizes = new Map<string, TableSize>();
  if (tables.length === 0) return sizes;
  const result = await readOnly(
    pool,
    "SELECT n.nspname || '.' || c.relname AS name, c.reltuples::float8 AS rows, pg_total_relation_size(c.oid)::float8 AS bytes " +
      'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ' +
      "WHERE c.relkind IN ('r', 'p', 'm') AND n.nspname || '.' || c.relname = ANY($1)",
    [tables.slice(0, 200)],
    CONSOLE_TIMEOUT_MS,
  );
  for (const row of result.rows) {
    const rows = Number(row.rows);
    const bytes = Number(row.bytes);
    sizes.set(String(row.name), { rows, ...(Number.isFinite(bytes) ? { bytes } : {}) });
  }
  return sizes;
}

function snapshotStamp(ms: number): string {
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 10).split('-').join('') + '-' + iso.slice(11, 19).split(':').join('');
}

export const BACKUP_DIR = path.join('.vigyl', 'backups');

/** Register the console tools on the database server. */
export function registerConsoleTools(registerTool: Register, pool: DatabasePool, options: ConsoleOptions = {}): void {
  const env = options.env ?? process.env;
  const run = options.run ?? runCli;
  const now = options.now ?? Date.now;
  const previews = new PreviewStore<WritePreview>(PREVIEW_TTL_MS, now);

  registerTool(
    'sql_query',
    {
      title: 'Safe SQL console: run a read query',
      description:
        'Run one read query (SELECT, WITH, TABLE or VALUES) in a READ ONLY transaction with a statement timeout ' +
        '(default 10 s, max 30 s). The database stops at the row limit (default ' + CONSOLE_DEFAULT_ROWS + ', max ' + CONSOLE_MAX_ROWS + ').',
      inputSchema: {
        sql: z.string().describe('One read-only statement.'),
        params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional().describe('Values for $1, $2 ...'),
        limit: z.number().int().optional().describe('Rows to return, 1 to ' + CONSOLE_MAX_ROWS + '.'),
        timeout_ms: z.number().int().optional().describe('Statement timeout in ms, 100 to 30000.'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { sql?: string; params?: unknown[]; limit?: number; timeout_ms?: number };
      const statement = oneStatement(args.sql ?? '');
      if (typeof statement === 'string') return errorResult(statement);
      const verdict = checkReadOnly(statement.text);
      if (!verdict.ok) return errorResult(verdict.reason ?? 'That query was refused.');
      const first = normalized(statement.bare).split(' ')[0];
      if (first === 'show' || first === 'explain') return errorResult('Use sql_explain for EXPLAIN, and db_query for SHOW.');
      if (!parensBalanced(statement.bare)) return errorResult('The parentheses in that query do not balance.');
      const limit = clampInt(args.limit, CONSOLE_DEFAULT_ROWS, 1, CONSOLE_MAX_ROWS);
      const timeoutMs = clampInt(args.timeout_ms, CONSOLE_TIMEOUT_MS, 100, CONSOLE_MAX_TIMEOUT_MS);
      try {
        const result = await readOnly(pool, cappedQuery(statement, limit), args.params ?? [], timeoutMs);
        const rows = result.rows.slice(0, limit);
        return dataResult('sql result', {
          returned: rows.length,
          truncated: result.rows.length > limit,
          limit,
          columns: result.fields?.map((field) => field.name),
          rows,
        });
      } catch (error) {
        return errorResult(describeDatabaseError(error));
      }
    },
  );

  registerTool(
    'sql_explain',
    {
      title: 'Show a query plan',
      description:
        'EXPLAIN (FORMAT JSON) for one statement, without running it. analyze: true runs EXPLAIN ANALYZE, only for a ' +
        'read query and only inside a READ ONLY transaction with the statement timeout.',
      inputSchema: {
        sql: z.string().describe('One statement.'),
        params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional(),
        analyze: z.boolean().optional().describe('Run it to get real timings (read queries only).'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { sql?: string; params?: unknown[]; analyze?: boolean };
      const statement = oneStatement(args.sql ?? '');
      if (typeof statement === 'string') return errorResult(statement);
      const first = normalized(statement.bare).split(' ')[0] ?? '';
      if (!['select', 'with', 'table', 'values', 'insert', 'update', 'delete', 'merge'].includes(first)) {
        return errorResult('EXPLAIN works on SELECT, WITH, TABLE, VALUES, INSERT, UPDATE, DELETE or MERGE.');
      }
      if (args.analyze === true) {
        const verdict = checkReadOnly(statement.text);
        if (!verdict.ok || !['select', 'with', 'table', 'values'].includes(first)) {
          return errorResult('EXPLAIN ANALYZE runs the statement, so it is only allowed for a read query. Leave analyze off.');
        }
      }
      const prefix = args.analyze === true ? 'EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) ' : 'EXPLAIN (VERBOSE, FORMAT JSON) ';
      try {
        // Even without ANALYZE the plan is taken in a read-only transaction: EXPLAIN alone never executes.
        const result = await readOnly(pool, prefix + statement.text, args.params ?? [], CONSOLE_TIMEOUT_MS);
        const plan = explainPlan(result);
        if (!plan) return errorResult('The database returned no plan.');
        const nodes = planNodes(plan).map((node) => ({
          node: node['Node Type'],
          relation: node['Relation Name'] === undefined ? undefined : (node.Schema ?? 'public') + '.' + node['Relation Name'],
          rows: node['Plan Rows'],
          cost: node['Total Cost'],
          filter: node.Filter,
        }));
        return dataResult('query plan', { analyzed: args.analyze === true, nodes: nodes.slice(0, 200), plan });
      } catch (error) {
        return errorResult(describeDatabaseError(error));
      }
    },
  );

  registerTool(
    'sql_write_preview',
    {
      title: 'Preview a write',
      description:
        'Run up to ' + MAX_WRITE_STATEMENTS + ' write statements inside a transaction that is ALWAYS rolled back, and report the rows ' +
        'each one touched. Changes nothing. Returns preview_id and preview_summary; sql_write needs both, with the same SQL, within 10 minutes.',
      inputSchema: {
        sql: z.string().describe('The statements, separated by semicolons.'),
        params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional().describe('Only with a single statement.'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { sql?: string; params?: unknown[] };
      const sql = args.sql ?? '';
      const params = args.params ?? [];
      const plan = writePlan(sql, params);
      if (typeof plan === 'string') return errorResult(plan);
      const counts: Array<number | null> = [];
      const lines: string[] = [];
      if (plan.noTransaction) {
        counts.push(null);
        lines.push('#1 ' + kindOf(plan.statements[0]!) + ' (not dry-run: it cannot run inside a transaction, so it was only checked)');
      } else {
        let client: PoolClient | undefined;
        try {
          client = await pool.connect();
          await client.query('BEGIN');
          await client.query('SET LOCAL statement_timeout = ' + CONSOLE_TIMEOUT_MS);
          await client.query('SET LOCAL lock_timeout = ' + PREVIEW_LOCK_TIMEOUT_MS);
          for (const [i, statement] of plan.statements.entries()) {
            let result: QueryResult;
            try {
              result = await client.query(statement.text, plan.statements.length === 1 ? params : []);
            } catch (error) {
              return errorResult('Statement #' + (i + 1) + ' (' + kindOf(statement) + ') failed in the preview: ' + describeDatabaseError(error) + ' Nothing was changed.');
            }
            const n = typeof result.rowCount === 'number' ? result.rowCount : null;
            counts.push(n);
            lines.push('#' + (i + 1) + ' ' + kindOf(statement) + ' ' + countText(n));
          }
        } catch (error) {
          return errorResult(describeDatabaseError(error));
        } finally {
          if (client) {
            try {
              await client.query('ROLLBACK');
            } catch {
              // A dead connection's transaction is gone with it.
            }
            client.release();
          }
        }
      }
      const summary = plan.statements.length + ' statement' + (plan.statements.length === 1 ? '' : 's') + ': ' + lines.join('; ');
      const previewId = previews.put({ hash: sqlHash(sql, params), summary, counts, noTransaction: plan.noTransaction });
      const risky = plan.statements.some((s) => RISKY_KINDS.some((kind) => kindOf(s).startsWith(kind)));
      return dataResult('write preview (rolled back)', {
        rolledBack: true,
        statements: plan.statements.map((s, i) => ({ index: i + 1, kind: kindOf(s), rows: counts[i] ?? null })),
        preview_id: previewId,
        preview_summary: summary,
        next: 'To make this change, call sql_write with the same sql and params, this preview_id and preview_summary exactly, within 10 minutes. It needs approval.',
        ...(risky ? { suggestion: 'Consider db_snapshot first: a verified pg_dump you can restore from. Optional.' } : {}),
      });
    },
  );

  registerTool(
    'sql_write',
    {
      title: 'Run a previewed write',
      description:
        'Run the statements a sql_write_preview showed, in one transaction, and COMMIT. sql, params, preview_id and ' +
        'preview_summary must match the preview exactly (each preview is used once and lasts 10 minutes). If a statement ' +
        'would now touch more rows than the preview showed, everything is rolled back. Requires approval.',
      inputSchema: {
        sql: z.string(),
        params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional(),
        preview_id: z.string().describe('From sql_write_preview.'),
        preview_summary: z.string().max(4000).describe('From sql_write_preview, exactly: the row counts being approved.'),
        timeout_ms: z.number().int().optional().describe('Statement timeout, default 30000, max 600000.'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { sql?: string; params?: unknown[]; preview_id?: string; preview_summary?: string; timeout_ms?: number };
      const sql = args.sql ?? '';
      const params = args.params ?? [];
      if (!isPreviewId(args.preview_id ?? '')) return errorResult('preview_id is not a preview id. Run sql_write_preview first.');
      const preview = previews.take(args.preview_id!);
      if (!preview) return errorResult('No such preview (each is used once and lasts 10 minutes). Run sql_write_preview again.');
      if (preview.hash !== sqlHash(sql, params)) return errorResult('The SQL or params differ from the preview; nothing was changed. Run sql_write_preview again.');
      if (preview.summary !== args.preview_summary) return errorResult('preview_summary does not match the preview; nothing was changed. Run sql_write_preview again.');
      const plan = writePlan(sql, params);
      if (typeof plan === 'string') return errorResult(plan);
      const timeoutMs = clampInt(args.timeout_ms, CONSOLE_MAX_TIMEOUT_MS, 100, WRITE_MAX_TIMEOUT_MS);

      let client: PoolClient | undefined;
      try {
        client = await pool.connect();
        if (plan.noTransaction) {
          await client.query('SET statement_timeout = ' + timeoutMs);
          try {
            await client.query(plan.statements[0]!.text);
          } finally {
            await client.query('RESET statement_timeout').catch(() => undefined);
          }
          return dataResult('write result', { committed: true, statements: [{ index: 1, kind: kindOf(plan.statements[0]!), rows: null }] });
        }
        await client.query('BEGIN');
        await client.query('SET LOCAL statement_timeout = ' + timeoutMs);
        await client.query('SET LOCAL lock_timeout = ' + WRITE_LOCK_TIMEOUT_MS);
        const done: Array<{ index: number; kind: string; rows: number | null }> = [];
        for (const [i, statement] of plan.statements.entries()) {
          const result = await client.query(statement.text, plan.statements.length === 1 ? params : []);
          const n = typeof result.rowCount === 'number' ? result.rowCount : null;
          const shownCount = preview.counts[i] ?? null;
          if (n !== null && shownCount !== null && n > shownCount) {
            await client.query('ROLLBACK');
            client.release();
            client = undefined;
            return errorResult('Statement #' + (i + 1) + ' would now touch ' + n + ' rows; the preview showed ' + shownCount +
              '. The data changed since the preview, so everything was rolled back and nothing was changed.');
          }
          done.push({ index: i + 1, kind: kindOf(statement), rows: n });
        }
        await client.query('COMMIT');
        return dataResult('write result', { committed: true, statements: done });
      } catch (error) {
        if (client && !plan.noTransaction) await client.query('ROLLBACK').catch(() => undefined);
        return errorResult(describeDatabaseError(error) + ' The transaction was rolled back.');
      } finally {
        client?.release();
      }
    },
  );

  registerTool(
    'sql_slow_queries',
    {
      title: 'Find the heaviest queries',
      description: 'Top queries from pg_stat_statements, by total time and by mean time, with calls and rows. Read-only.',
      inputSchema: { top: z.number().int().optional().describe('How many of each, 1 to 50 (default 10).') },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { top?: number };
      const top = clampInt(args.top, 10, 1, 50);
      try {
        const installed = await readOnly(pool, "SELECT 1 AS ok FROM pg_extension WHERE extname = 'pg_stat_statements'", [], CONSOLE_TIMEOUT_MS);
        if (installed.rows.length === 0) {
          return errorResult('pg_stat_statements is not installed in this database. Add it to shared_preload_libraries, restart, ' +
            'then CREATE EXTENSION pg_stat_statements (an operator change, not done by Vigyl).');
        }
        const query = (total: string, mean: string, order: string): string =>
          'SELECT queryid::text AS queryid, calls, ' + total + ' AS total_ms, ' + mean + ' AS mean_ms, rows, left(query, 500) AS query ' +
          'FROM pg_stat_statements ORDER BY ' + order + ' DESC LIMIT $1';
        let byTotal: QueryResult;
        let byMean: QueryResult;
        try {
          byTotal = await readOnly(pool, query('total_exec_time', 'mean_exec_time', 'total_exec_time'), [top], CONSOLE_TIMEOUT_MS);
          byMean = await readOnly(pool, query('total_exec_time', 'mean_exec_time', 'mean_exec_time'), [top], CONSOLE_TIMEOUT_MS);
        } catch (error) {
          // Postgres 12 and older call the columns total_time and mean_time.
          if ((error as { code?: string }).code !== '42703') throw error;
          byTotal = await readOnly(pool, query('total_time', 'mean_time', 'total_time'), [top], CONSOLE_TIMEOUT_MS);
          byMean = await readOnly(pool, query('total_time', 'mean_time', 'mean_time'), [top], CONSOLE_TIMEOUT_MS);
        }
        return dataResult('slow queries', {
          byTotalTime: byTotal.rows,
          byMeanTime: byMean.rows,
          next: 'sql_index_advice explains one of these and suggests an index; creating it goes through sql_write and its approval.',
        });
      } catch (error) {
        return errorResult(describeDatabaseError(error));
      }
    },
  );

  registerTool(
    'sql_index_advice',
    {
      title: 'Suggest indexes for a query',
      description:
        'EXPLAIN one read query (not run) and look for sequential scans on big tables that keep few rows. Suggests ' +
        'CREATE INDEX CONCURRENTLY as text only: Vigyl never creates an index itself (use sql_write_preview and sql_write).',
      inputSchema: {
        sql: z.string(),
        params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional(),
        min_rows: z.number().int().optional().describe('Only tables with at least this many rows (default 10000).'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { sql?: string; params?: unknown[]; min_rows?: number };
      const statement = oneStatement(args.sql ?? '');
      if (typeof statement === 'string') return errorResult(statement);
      const verdict = checkReadOnly(statement.text);
      if (!verdict.ok) return errorResult(verdict.reason ?? 'Only read queries.');
      try {
        const result = await readOnly(pool, 'EXPLAIN (VERBOSE, FORMAT JSON) ' + statement.text, args.params ?? [], CONSOLE_TIMEOUT_MS);
        const plan = explainPlan(result);
        if (!plan) return errorResult('The database returned no plan.');
        const scanned = planNodes(plan)
          .filter((node) => node['Node Type'] === 'Seq Scan' && node['Relation Name'])
          .map((node) => (node.Schema ?? 'public') + '.' + node['Relation Name']);
        const sizes = await tableSizes(pool, [...new Set(scanned)]);
        const rowsByTable = new Map([...sizes].map(([name, size]) => [name, size.rows]));
        const suggestions = adviseIndexes(plan, rowsByTable, clampInt(args.min_rows, INDEX_ADVICE_MIN_ROWS, 1, 1_000_000_000));
        return dataResult('index advice', {
          seqScans: scanned,
          suggestions,
          note: suggestions.length === 0
            ? 'No sequential scan over a big table that keeps a small share of rows. The plan may already be fine.'
            : 'Suggestions only. To create one, run its sql through sql_write_preview and sql_write (approval). CONCURRENTLY does not block writes.',
        });
      } catch (error) {
        return errorResult(describeDatabaseError(error));
      }
    },
  );

  registerTool(
    'migration_check',
    {
      title: 'Check a migration for lock risk',
      description:
        'Read a .sql migration in the workspace (or given as text) and report, per statement, the lock it takes, whether it ' +
        'scans or rewrites the table, the table size from pg_class.reltuples, and a warning when it would block a big table. Runs nothing.',
      inputSchema: {
        file: z.string().optional().describe('A .sql file in the workspace.'),
        sql: z.string().max(2_000_000).optional().describe('Or the migration text.'),
        big_table_rows: z.number().int().optional().describe('Rows from which a table counts as big (default 100000).'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { file?: string; sql?: string; big_table_rows?: number };
      if ((args.file === undefined) === (args.sql === undefined)) return errorResult('Give exactly one of file or sql.');
      let text = args.sql ?? '';
      let name = 'migration';
      if (args.file !== undefined) {
        try {
          const workspace = resolveWorkspace(env);
          const real = confinePath(workspace, args.file, 'file', 'file');
          if (fs.statSync(real).size > 2_000_000) return errorResult('That file is over 2 MB.');
          text = fs.readFileSync(real, 'utf8');
          name = shown(workspace, real);
        } catch (error) {
          return errorResult(error instanceof CliError ? error.message : 'Could not read that file.');
        }
      }
      const report = await migrationReport(pool, text, args.big_table_rows);
      return dataResult('migration check', { ...report, text: formatMigrationReport(report, name) });
    },
  );

  registerTool(
    'db_snapshot',
    {
      title: 'Take a verified snapshot',
      description:
        'pg_dump -Fc of the configured database into <workspace>/.vigyl/backups, then pg_restore --list to check the archive is ' +
        'readable. Reads the database; writes one file. Requires approval.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        const target = pgEnvFromUrl(env.DATABASE_URL);
        const workspace = resolveWorkspace(env);
        const dir = path.join(workspace, BACKUP_DIR);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const safeName = target.database.replace(new RegExp('[^A-Za-z0-9_-]', 'g'), '_').slice(0, 40) || 'db';
        const file = path.join(dir, safeName + '-' + snapshotStamp(now()) + '.dump');
        const childOptions = { cwd: workspace, env: childEnv(env, target.env), timeoutMs: CLI_CHANGE_TIMEOUT_MS };
        const dumped = await run('pg_dump', ['--format=custom', '--no-password', '--file', file], childOptions);
        if (dumped.code !== 0) {
          fs.rmSync(file, { force: true });
          return errorResult(cliFailure('pg_dump', dumped));
        }
        try {
          fs.chmodSync(file, 0o600);
        } catch {
          // Best effort on filesystems without modes.
        }
        const listed = await run('pg_restore', ['--list', file], { ...childOptions, timeoutMs: CLI_READ_TIMEOUT_MS });
        const entries = listed.code === 0 ? listed.stdout.split(NL).filter((line) => line.trim() !== '' && !line.startsWith(';')).length : 0;
        const bytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
        return dataResult('snapshot', {
          file: shown(workspace, file),
          database: target.database,
          bytes,
          verified: listed.code === 0 && entries > 0,
          archiveEntries: entries,
          ...(listed.code === 0 ? {} : { verifyError: cliFailure('pg_restore', listed) }),
        });
      } catch (error) {
        if (error instanceof CliError || error instanceof Error) return errorResult(error.message);
        return errorResult('The snapshot failed.');
      }
    },
  );

  registerTool(
    'db_snapshots',
    {
      title: 'List snapshots',
      description: 'The snapshots in <workspace>/.vigyl/backups, newest first. Read-only.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        const workspace = resolveWorkspace(env);
        const dir = path.join(workspace, BACKUP_DIR);
        if (!fs.existsSync(dir)) return dataResult('snapshots', { snapshots: [] });
        const files = fs.readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith('.dump'))
          .map((entry) => {
            const stat = fs.statSync(path.join(dir, entry.name));
            return { file: BACKUP_DIR.split(path.sep).join('/') + '/' + entry.name, bytes: stat.size, at: new Date(stat.mtimeMs).toISOString(), ms: stat.mtimeMs };
          })
          .sort((a, b) => b.ms - a.ms)
          .slice(0, 100)
          .map(({ ms: _ms, ...rest }) => rest);
        return dataResult('snapshots', { snapshots: files });
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : 'Could not list snapshots.');
      }
    },
  );

  registerTool(
    'db_restore',
    {
      title: 'Restore a snapshot into a database',
      description:
        'pg_restore --clean a snapshot into target_database on the same server. DESTRUCTIVE: it drops and recreates what is in ' +
        'the target. Only a database whose name contains "scratch" or "verify", or one listed in VIGYL_DB_ALLOW_RESTORE_TO. ' +
        'The archive is checked with pg_restore --list first. Requires approval; the target is shown in it.',
      inputSchema: {
        file: z.string().describe('The snapshot, e.g. .vigyl/backups/app-20261225-101500.dump.'),
        target_database: z.string().describe('The database to restore INTO. Shown in the approval.'),
      },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { file?: string; target_database?: string };
      const targetName = args.target_database ?? '';
      const refusal = restoreRefusal(targetName, allowedRestoreTargets(env.VIGYL_DB_ALLOW_RESTORE_TO));
      if (refusal !== undefined) return errorResult(refusal);
      try {
        const workspace = resolveWorkspace(env);
        const file = confinePath(workspace, args.file ?? '', 'file', 'file');
        const target = pgEnvFromUrl(env.DATABASE_URL, targetName);
        const childOptions = { cwd: workspace, env: childEnv(env, target.env), timeoutMs: CLI_READ_TIMEOUT_MS };
        const listed = await run('pg_restore', ['--list', file], childOptions);
        if (listed.code !== 0) return errorResult('The archive did not pass pg_restore --list, so nothing was restored. ' + cliFailure('pg_restore', listed));
        const restored = await run(
          'pg_restore',
          ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error', '--no-password', '--dbname', target.database, file],
          { ...childOptions, timeoutMs: CLI_CHANGE_TIMEOUT_MS },
        );
        if (restored.code !== 0) return errorResult('The restore into ' + target.database + ' failed. ' + cliFailure('pg_restore', restored));
        return dataResult('restore', { restored: true, file: shown(workspace, file), target_database: target.database });
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : 'The restore failed.');
      }
    },
  );
}

interface WritePlan {
  statements: SqlStatement[];
  noTransaction: boolean;
}

/** The statements of a write, or why it is refused. */
export function writePlan(sql: string, params: readonly unknown[]): WritePlan | string {
  if (sql.trim() === '') return 'The SQL is empty.';
  if (sql.length > 100_000) return 'That SQL is too long.';
  const split = splitSql(sql);
  if (split.unterminated !== undefined) return 'The SQL ends inside an unterminated ' + split.unterminated + '.';
  if (split.statements.length === 0) return 'No statements.';
  if (split.statements.length > MAX_WRITE_STATEMENTS) return 'At most ' + MAX_WRITE_STATEMENTS + ' statements at once.';
  if (params.length > 0 && split.statements.length > 1) return 'params can only be used with a single statement.';
  for (const [i, statement] of split.statements.entries()) {
    const why = writeRefusal(statement);
    if (why !== undefined) return 'Statement #' + (i + 1) + ': ' + why;
  }
  const noTx = split.statements.filter(needsNoTransaction);
  if (noTx.length > 0 && split.statements.length > 1) {
    return 'A CONCURRENTLY statement cannot run inside a transaction, so it must be sent on its own.';
  }
  return { statements: split.statements, noTransaction: noTx.length === 1 };
}

/** The migration report with sizes when the database answers; without them when it does not. */
export async function migrationReport(pool: DatabasePool | undefined, text: string, bigTableRows?: number): Promise<ReturnType<typeof checkMigration> & { sizeError?: string }> {
  const first = checkMigration(text, bigTableRows === undefined ? {} : { bigTableRows });
  if (!pool || first.tables.length === 0) return first;
  try {
    const sizes = await tableSizes(pool, first.tables);
    return checkMigration(text, { sizes, ...(bigTableRows === undefined ? {} : { bigTableRows }) });
  } catch (error) {
    return { ...first, sizeError: describeDatabaseError(error) };
  }
}
