#!/usr/bin/env node
/**
 * ClickHouse MCP server (feature 82), over the HTTP interface.
 *
 * Reads go as GET (which ClickHouse itself runs read-only) with readonly=2 in
 * the URL: readonly=2 refuses every write and DDL exactly as readonly=1 does,
 * but still lets this request set the limits that bound it (max_execution_time,
 * max_result_rows), which readonly=1 would refuse. The row cap is enforced by
 * wrapping the query in SELECT * FROM (...) LIMIT n+1 and by slicing, never by
 * trusting a LIMIT in the text. The one destructive tool is a DELETE mutation
 * on one named table, sent as POST, approved by a person.
 */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { ServiceError, createJsonClient, parseServiceUrl, type JsonApi } from '../shared/http-json';
import { withRisks, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';
import { normalized, parensBalanced, splitSql } from '../database/split';

const SERVER_NAME = 'vigyl-clickhouse';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  ch_query: 'read',
  ch_tables: 'read',
  ch_count: 'read',
  ch_delete_rows: 'destructive',
});

export const CH_DEFAULT_ROWS = 200;
export const CH_MAX_ROWS = 2000;
export const CH_TIMEOUT_SECONDS = 10;

const TABLE = new RegExp('^[A-Za-z_][A-Za-z0-9_]{0,127}([.][A-Za-z_][A-Za-z0-9_]{0,127})?$');

export function createClickHouseApi(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): JsonApi {
  const raw = env.CLICKHOUSE_URL?.trim() ?? '';
  const base = raw ? parseServiceUrl('CLICKHOUSE_URL', raw) : '';
  const user = env.CLICKHOUSE_USER?.trim() ?? '';
  const password = env.CLICKHOUSE_PASSWORD ?? '';
  const headers: Record<string, string> = {};
  if (user) headers['X-ClickHouse-User'] = user;
  if (password) headers['X-ClickHouse-Key'] = password;
  return createJsonClient({
    service: 'ClickHouse',
    base,
    missingBase: 'CLICKHOUSE_URL is not set.',
    headers,
    secrets: [password],
    authHint: 'CLICKHOUSE_USER and CLICKHOUSE_PASSWORD',
    forbiddenHint: 'The ClickHouse user lacks the grant for that.',
    fetcher,
  });
}

/** One SELECT/WITH statement, or the reason it is refused. */
export function readQuery(sql: string): string | { text: string } {
  if (sql.trim() === '') return 'The query is empty.';
  if (sql.length > 20_000) return 'That query is too long.';
  const split = splitSql(sql);
  if (split.unterminated !== undefined || split.statements.length !== 1) return 'Exactly one complete statement, please.';
  const statement = split.statements[0]!;
  const lower = normalized(statement.bare);
  if (!new RegExp('^(select|with) ').test(lower + ' ')) return 'Only SELECT or WITH queries (ch_tables lists tables).';
  if (new RegExp('(^| )(format|settings|into outfile) ').test(lower + ' ')) return 'FORMAT, SETTINGS and INTO OUTFILE are set by Vigyl, not the query.';
  if (!parensBalanced(statement.bare)) return 'The parentheses in that query do not balance.';
  return { text: statement.text };
}

function readParams(limit: number): Record<string, string | number> {
  return {
    readonly: 2,
    max_execution_time: CH_TIMEOUT_SECONDS,
    max_result_rows: limit + 1,
    result_overflow_mode: 'break',
  };
}

interface ChJson {
  meta?: Array<{ name: string; type: string }>;
  data?: Array<Record<string, unknown>>;
  rows?: number;
  statistics?: Record<string, unknown>;
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof ServiceError ? error.message : 'The ClickHouse request failed.');
}

export function registerClickHouseTools(server: McpServer, api: JsonApi): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);

  registerTool('ch_query', {
    title: 'Run a read query on ClickHouse',
    description: 'One SELECT or WITH query, run read-only (GET, readonly=2) with a ' + CH_TIMEOUT_SECONDS + ' s limit; rows capped (default ' +
      CH_DEFAULT_ROWS + ', max ' + CH_MAX_ROWS + ').',
    inputSchema: {
      sql: z.string(),
      limit: z.number().int().min(1).max(CH_MAX_ROWS).optional(),
    },
  }, async (raw: never) => {
    const args = raw as { sql: string; limit?: number };
    const query = readQuery(args.sql ?? '');
    if (typeof query === 'string') return errorResult(query);
    const limit = args.limit ?? CH_DEFAULT_ROWS;
    const wrapped = 'SELECT * FROM (' + query.text + NL + ') LIMIT ' + (limit + 1) + ' FORMAT JSON';
    try {
      const result = await api<ChJson>('GET', '/', { ...readParams(limit), query: wrapped });
      const rows = (result.data ?? []).slice(0, limit);
      return dataResult('clickhouse result', {
        returned: rows.length,
        truncated: (result.data ?? []).length > limit,
        columns: result.meta?.map((column) => column.name + ' ' + column.type),
        rows,
      });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('ch_tables', {
    title: 'List ClickHouse tables',
    description: 'Tables with engine, rows and bytes from system.tables (one database, or all but the system ones). Read-only.',
    inputSchema: { database: z.string().regex(new RegExp('^[A-Za-z_][A-Za-z0-9_]{0,127}$')).optional() },
  }, async (raw: never) => {
    const args = raw as { database?: string };
    const where = args.database ? "database = '" + args.database + "'" : "database NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')";
    const sql = 'SELECT database, name, engine, total_rows, total_bytes FROM system.tables WHERE ' + where + ' ORDER BY database, name LIMIT 500 FORMAT JSON';
    try {
      const result = await api<ChJson>('GET', '/', { ...readParams(500), query: sql });
      return dataResult('clickhouse tables', { tables: result.data ?? [] });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('ch_count', {
    title: 'Count rows a condition matches',
    description: 'SELECT count() FROM table WHERE condition, read-only: run it before ch_delete_rows to see how many rows a delete would remove.',
    inputSchema: { table: z.string().regex(TABLE), where: z.string().min(1).max(4000) },
  }, async (raw: never) => {
    const args = raw as { table: string; where: string };
    const query = readQuery('SELECT count() AS rows FROM ' + args.table + ' WHERE ' + args.where);
    if (typeof query === 'string') return errorResult(query);
    try {
      const result = await api<ChJson>('GET', '/', { ...readParams(1), query: query.text + ' FORMAT JSON' });
      return dataResult('clickhouse count', { table: args.table, rows: result.data?.[0]?.rows ?? null });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('ch_delete_rows', {
    title: 'Delete rows from one table',
    description: 'ALTER TABLE table DELETE WHERE condition (a mutation; it runs in the background on ClickHouse). DESTRUCTIVE. ' +
      'Run ch_count with the same condition first. Requires approval.',
    inputSchema: { table: z.string().regex(TABLE), where: z.string().min(1).max(4000) },
  }, async (raw: never) => {
    const args = raw as { table: string; where: string };
    // The condition must be one expression: checked as if it were a read, so no second statement rides along.
    const check = readQuery('SELECT 1 FROM ' + args.table + ' WHERE ' + args.where);
    if (typeof check === 'string') return errorResult(check);
    const lower = normalized(args.where);
    if (lower === '1' || lower === 'true' || lower === '1 = 1' || lower === '1=1') {
      return errorResult('A condition that matches every row is refused; use TRUNCATE yourself if that is really meant.');
    }
    try {
      await api<ChJson>('POST', '/', { query: 'ALTER TABLE ' + args.table + ' DELETE WHERE ' + args.where });
      return dataResult('clickhouse delete', { table: args.table, submitted: true, note: 'ClickHouse applies the mutation in the background; check system.mutations.' });
    } catch (error) {
      return failure(error);
    }
  });
}

async function main(): Promise<void> {
  const api = createClickHouseApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerClickHouseTools(server, api);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + NL);
    process.exit(1);
  });
}
