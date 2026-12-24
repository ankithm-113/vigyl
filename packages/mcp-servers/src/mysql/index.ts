#!/usr/bin/env node
/**
 * MySQL / MariaDB MCP server (feature 82), on mysql2 (pure JavaScript, no
 * install scripts; an optional dependency, so a missing driver is a clear
 * message, not a crash).
 *
 * Reads run in START TRANSACTION READ ONLY, always rolled back, with
 * MAX_EXECUTION_TIME set, and wrapped as SELECT * FROM (...) LIMIT n+1. The
 * wrapping matters on MySQL in particular: DDL commits implicitly and would
 * escape the transaction, but it cannot be written inside a subquery, so the
 * wrapped text can only ever be a read. multipleStatements stays off.
 *
 * Writes are two steps, as on Postgres: mysql_write_preview runs INSERT,
 * UPDATE, DELETE or REPLACE inside a transaction that is always rolled back
 * and reports affected rows; mysql_write (destructive) takes the same SQL,
 * preview id and summary within 10 minutes. DDL is refused in both because
 * MySQL commits it on the spot, so it cannot be previewed.
 */
import { createHash } from 'node:crypto';

import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { withRisks, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';
import { PreviewStore, isPreviewId } from '../shared/workspace-cli';
import { checkReadOnly } from '../database/sql';
import { normalized, parensBalanced, splitSql, type SqlStatement } from '../database/split';

const SERVER_NAME = 'vigyl-mysql';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  mysql_query: 'read',
  mysql_tables: 'read',
  mysql_write_preview: 'read',
  mysql_write: 'destructive',
});

export const MYSQL_DEFAULT_ROWS = 200;
export const MYSQL_MAX_ROWS = 2000;
export const MYSQL_TIMEOUT_MS = 10_000;
export const MYSQL_PREVIEW_TTL_MS = 10 * 60_000;

/** The slice of a mysql2/promise connection used here. */
export interface MyConnection {
  query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>;
  release(): void;
}

export interface MyPool {
  getConnection(): Promise<MyConnection>;
  end(): Promise<void>;
}

export class MysqlSetupError extends Error {}

/** A pool from MYSQL_URL; the driver is loaded only now. */
export async function createMysqlPool(env: Record<string, string | undefined> = process.env): Promise<MyPool> {
  const url = env.MYSQL_URL?.trim();
  if (!url) throw new MysqlSetupError('MYSQL_URL is not set. It should be a mysql:// connection string.');
  if (!new RegExp('^mysql://').test(url)) throw new MysqlSetupError('MYSQL_URL must be a mysql:// connection string.');
  let driver: { createPool(options: Record<string, unknown>): MyPool };
  try {
    driver = (await import('mysql2/promise')) as unknown as typeof driver;
  } catch {
    throw new MysqlSetupError('The mysql2 driver is not installed. It is an optional dependency of @vigylx/mcp-servers: reinstall without --omit=optional.');
  }
  return driver.createPool({
    uri: url,
    connectionLimit: 3,
    multipleStatements: false,
    connectTimeout: 10_000,
    ...(env.VIGYL_MYSQL_TLS === 'false' ? {} : { ssl: { rejectUnauthorized: env.VIGYL_MYSQL_TLS !== 'no-verify' } }),
  });
}

/** MySQL error numbers that matter, as our own sentences (driver messages can carry the host and the query). */
export function describeMysqlError(error: unknown): string {
  const errno = (error as { errno?: number }).errno;
  const code = (error as { code?: string }).code;
  switch (errno) {
    case 1146: return 'That table does not exist.';
    case 1054: return 'That column does not exist.';
    case 1064: return 'The SQL could not be parsed. Check the syntax.';
    case 1142: case 1143: case 1044: return 'The MySQL user is not allowed to do that.';
    case 1045: return 'MySQL rejected the credentials.';
    case 1049: return 'That database does not exist.';
    case 1792: return 'That statement tried to write inside a read-only transaction.';
    case 3024: return 'The query was stopped for running longer than ' + MYSQL_TIMEOUT_MS / 1000 + ' seconds.';
    default: break;
  }
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT') return 'Could not reach MySQL.';
  if (error instanceof MysqlSetupError) return error.message;
  return 'The MySQL query failed.';
}

function oneStatement(sql: string): SqlStatement | string {
  if (sql.trim() === '') return 'The query is empty.';
  if (sql.length > 20_000) return 'That query is too long.';
  const split = splitSql(sql);
  if (split.unterminated !== undefined || split.statements.length !== 1) return 'Exactly one complete statement, please.';
  return split.statements[0]!;
}

const WRITE_KINDS = ['insert', 'update', 'delete', 'replace'];

function writeStatements(sql: string, params: readonly unknown[]): SqlStatement[] | string {
  if (sql.trim() === '' || sql.length > 100_000) return 'The SQL is empty or too long.';
  const split = splitSql(sql);
  if (split.unterminated !== undefined) return 'The SQL ends inside an unterminated ' + split.unterminated + '.';
  if (split.statements.length === 0 || split.statements.length > 20) return 'Between 1 and 20 statements.';
  if (params.length > 0 && split.statements.length > 1) return 'params can only be used with a single statement.';
  for (const [i, statement] of split.statements.entries()) {
    const first = normalized(statement.bare).split(' ')[0] ?? '';
    if (!WRITE_KINDS.includes(first)) {
      return 'Statement #' + (i + 1) + ': only INSERT, UPDATE, DELETE and REPLACE. MySQL commits DDL on the spot, so it cannot be previewed; run migrations yourself.';
    }
    if (normalized(statement.bare).includes(' into outfile') || normalized(statement.bare).includes(' into dumpfile')) return 'Writing server files is refused.';
  }
  return split.statements;
}

function hash(sql: string, params: readonly unknown[]): string {
  return createHash('sha256').update(sql.trim()).update(String.fromCharCode(0)).update(JSON.stringify(params)).digest('hex');
}

function affected(result: unknown): number | null {
  const n = (result as { affectedRows?: unknown })?.affectedRows;
  return typeof n === 'number' ? n : null;
}

interface Preview {
  hash: string;
  summary: string;
  counts: Array<number | null>;
}

export function registerMysqlTools(server: McpServer, pools: () => Promise<MyPool>, now: () => number = Date.now): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);
  const previews = new PreviewStore<Preview>(MYSQL_PREVIEW_TTL_MS, now);

  const withConnection = async <T>(work: (connection: MyConnection) => Promise<T>): Promise<T> => {
    const connection = await (await pools()).getConnection();
    try {
      return await work(connection);
    } finally {
      connection.release();
    }
  };

  const readOnly = (sql: string, values: unknown[]): Promise<unknown> =>
    withConnection(async (connection) => {
      try {
        await connection.query('SET SESSION MAX_EXECUTION_TIME = ' + MYSQL_TIMEOUT_MS).catch(() => undefined);
        await connection.query('START TRANSACTION READ ONLY');
        const [rows] = await connection.query(sql, values);
        return rows;
      } finally {
        await connection.query('ROLLBACK').catch(() => undefined);
      }
    });

  registerTool('mysql_query', {
    title: 'Run a read query on MySQL',
    description: 'One SELECT or WITH query in a READ ONLY transaction (rolled back) with a ' + MYSQL_TIMEOUT_MS / 1000 + ' s limit; rows capped in the database (default ' +
      MYSQL_DEFAULT_ROWS + ', max ' + MYSQL_MAX_ROWS + ').',
    inputSchema: {
      sql: z.string(),
      params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional(),
      limit: z.number().int().min(1).max(MYSQL_MAX_ROWS).optional(),
    },
  }, async (raw: never) => {
    const args = raw as { sql: string; params?: unknown[]; limit?: number };
    const statement = oneStatement(args.sql ?? '');
    if (typeof statement === 'string') return errorResult(statement);
    const verdict = checkReadOnly(statement.text);
    if (!verdict.ok) return errorResult(verdict.reason ?? 'Only read queries.');
    const first = normalized(statement.bare).split(' ')[0];
    if (first !== 'select' && first !== 'with') return errorResult('Only SELECT or WITH queries.');
    if (!parensBalanced(statement.bare)) return errorResult('The parentheses in that query do not balance.');
    const limit = args.limit ?? MYSQL_DEFAULT_ROWS;
    try {
      const rows = (await readOnly('SELECT * FROM (' + statement.text + NL + ') AS vigyl_q LIMIT ' + (limit + 1), args.params ?? [])) as unknown[];
      const list = Array.isArray(rows) ? rows : [];
      return dataResult('mysql result', { returned: Math.min(list.length, limit), truncated: list.length > limit, rows: list.slice(0, limit) });
    } catch (error) {
      return errorResult(describeMysqlError(error));
    }
  });

  registerTool('mysql_tables', {
    title: 'List MySQL tables',
    description: 'Tables in the current database with engine and approximate rows (information_schema). Read-only.',
    inputSchema: {},
  }, async () => {
    try {
      const rows = await readOnly(
        'SELECT table_name, engine, table_rows, data_length FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name LIMIT 500',
        [],
      );
      return dataResult('mysql tables', { tables: rows });
    } catch (error) {
      return errorResult(describeMysqlError(error));
    }
  });

  registerTool('mysql_write_preview', {
    title: 'Preview a MySQL write',
    description: 'Run up to 20 INSERT/UPDATE/DELETE/REPLACE statements in a transaction that is ALWAYS rolled back and report affected rows. ' +
      'Returns preview_id and preview_summary for mysql_write (same SQL, within 10 minutes).',
    inputSchema: {
      sql: z.string(),
      params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional(),
    },
  }, async (raw: never) => {
    const args = raw as { sql: string; params?: unknown[] };
    const params = args.params ?? [];
    const statements = writeStatements(args.sql ?? '', params);
    if (typeof statements === 'string') return errorResult(statements);
    try {
      const counts = await withConnection(async (connection) => {
        const out: Array<number | null> = [];
        try {
          await connection.query('SET SESSION innodb_lock_wait_timeout = 5').catch(() => undefined);
          await connection.query('START TRANSACTION');
          for (const statement of statements) {
            const [result] = await connection.query(statement.text, statements.length === 1 ? params : []);
            out.push(affected(result));
          }
          return out;
        } finally {
          await connection.query('ROLLBACK').catch(() => undefined);
        }
      });
      const summary = statements.length + ' statement' + (statements.length === 1 ? '' : 's') + ': ' +
        statements.map((s, i) => '#' + (i + 1) + ' ' + (normalized(s.bare).split(' ')[0] ?? '').toUpperCase() + ' ' + (counts[i] === null ? 'done' : counts[i] + (counts[i] === 1 ? ' row' : ' rows'))).join('; ');
      const id = previews.put({ hash: hash(args.sql, params), summary, counts });
      return dataResult('mysql write preview (rolled back)', {
        rolledBack: true,
        preview_id: id,
        preview_summary: summary,
        next: 'To make this change, call mysql_write with the same sql and params, this preview_id and preview_summary exactly, within 10 minutes. It needs approval.',
      });
    } catch (error) {
      return errorResult(describeMysqlError(error) + ' Nothing was changed.');
    }
  });

  registerTool('mysql_write', {
    title: 'Run a previewed MySQL write',
    description: 'Run what mysql_write_preview showed, in one transaction, and COMMIT. sql, params, preview_id and preview_summary must match; ' +
      'a statement touching more rows than previewed rolls everything back. DESTRUCTIVE. Requires approval.',
    inputSchema: {
      sql: z.string(),
      params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional(),
      preview_id: z.string(),
      preview_summary: z.string().max(4000),
    },
  }, async (raw: never) => {
    const args = raw as { sql: string; params?: unknown[]; preview_id: string; preview_summary: string };
    const params = args.params ?? [];
    if (!isPreviewId(args.preview_id ?? '')) return errorResult('preview_id is not a preview id. Run mysql_write_preview first.');
    const preview = previews.take(args.preview_id);
    if (!preview) return errorResult('No such preview (each is used once and lasts 10 minutes).');
    if (preview.hash !== hash(args.sql ?? '', params)) return errorResult('The SQL or params differ from the preview; nothing was changed.');
    if (preview.summary !== args.preview_summary) return errorResult('preview_summary does not match the preview; nothing was changed.');
    const statements = writeStatements(args.sql, params);
    if (typeof statements === 'string') return errorResult(statements);
    try {
      return await withConnection(async (connection) => {
        let committed = false;
        try {
          await connection.query('START TRANSACTION');
          const done: Array<number | null> = [];
          for (const [i, statement] of statements.entries()) {
            const [result] = await connection.query(statement.text, statements.length === 1 ? params : []);
            const n = affected(result);
            const shown = preview.counts[i] ?? null;
            if (n !== null && shown !== null && n > shown) {
              return errorResult('Statement #' + (i + 1) + ' would now affect ' + n + ' rows; the preview showed ' + shown + '. Everything was rolled back.');
            }
            done.push(n);
          }
          await connection.query('COMMIT');
          committed = true;
          return dataResult('mysql write result', { committed: true, rows: done });
        } finally {
          if (!committed) await connection.query('ROLLBACK').catch(() => undefined);
        }
      });
    } catch (error) {
      return errorResult(describeMysqlError(error) + ' The transaction was rolled back.');
    }
  });
}

async function main(): Promise<void> {
  const pool = await createMysqlPool();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerMysqlTools(server, async () => pool);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + NL);
    process.exit(1);
  });
}
