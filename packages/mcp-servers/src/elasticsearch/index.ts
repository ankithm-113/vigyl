#!/usr/bin/env node
/**
 * Elasticsearch / OpenSearch MCP server (feature 82), over the REST API.
 *
 * Read: cluster health, _cat/indices, _search and _count with a size cap and a
 * search timeout. Scripts are refused anywhere in a query (they run code on
 * the cluster). Destructive: delete-by-query and deleting one named index,
 * never a wildcard, _all or a system (dot) index.
 */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { ServiceError, basicAuth, createJsonClient, parseServiceUrl, type JsonApi } from '../shared/http-json';
import { withRisks, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-elasticsearch';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  es_health: 'read',
  es_indices: 'read',
  es_search: 'read',
  es_count: 'read',
  es_delete_by_query: 'destructive',
  es_delete_index: 'destructive',
});

export const ES_MAX_SIZE = 100;
export const ES_TIMEOUT = '10s';

/** A pattern for reads: names, wildcards and commas allowed; never a leading - or +, never _all. */
export function isSearchTarget(value: string): boolean {
  if (value.length === 0 || value.length > 255 || value === '_all') return false;
  return new RegExp('^[a-z0-9*][a-z0-9*._,-]*$').test(value) && !value.split(',').some((part) => part === '_all' || part === '');
}

/** One concrete index for a delete: no wildcard, comma, _all or leading dot. */
export function isDeleteTarget(value: string): boolean {
  return value.length > 0 && value.length <= 255 && new RegExp('^[a-z0-9][a-z0-9._-]*$').test(value);
}

/** True when any key in the object, at any depth, is a script. */
export function hasScript(value: unknown, depth = 0): boolean {
  if (depth > 40) return true;
  if (Array.isArray(value)) return value.some((item) => hasScript(item, depth + 1));
  if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'script' || key === 'script_fields' || key === 'runtime_mappings' || key === 'scripted_metric') return true;
      if (hasScript(inner, depth + 1)) return true;
    }
  }
  return false;
}

export function createElasticApi(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): JsonApi {
  const raw = env.ELASTICSEARCH_URL?.trim() ?? '';
  const base = raw ? parseServiceUrl('ELASTICSEARCH_URL', raw) : '';
  const apiKey = env.ELASTICSEARCH_API_KEY?.trim() ?? '';
  const user = env.ELASTICSEARCH_USERNAME?.trim() ?? '';
  const password = env.ELASTICSEARCH_PASSWORD ?? '';
  if (apiKey && user) throw new Error('ELASTICSEARCH_API_KEY and ELASTICSEARCH_USERNAME are both set; use one.');
  const headers: Record<string, string> = {};
  const secrets: string[] = [];
  if (apiKey) {
    headers.Authorization = 'ApiKey ' + apiKey;
    secrets.push(apiKey);
  } else if (user) {
    headers.Authorization = basicAuth(user, password);
    secrets.push(password);
  }
  return createJsonClient({
    service: 'Elasticsearch',
    base,
    missingBase: 'ELASTICSEARCH_URL is not set.',
    headers,
    secrets,
    authHint: 'ELASTICSEARCH_API_KEY (or ELASTICSEARCH_USERNAME and ELASTICSEARCH_PASSWORD)',
    forbiddenHint: 'The credentials lack the privilege for that index.',
    fetcher,
  });
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof ServiceError ? error.message : 'The Elasticsearch request failed.');
}

const queryObject = z.record(z.string(), z.unknown());

export function registerElasticTools(server: McpServer, api: JsonApi): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);

  registerTool('es_health', {
    title: 'Cluster health',
    description: 'GET /_cluster/health. Read-only.',
    inputSchema: {},
  }, async () => {
    try {
      return dataResult('cluster health', await api('GET', '/_cluster/health'));
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('es_indices', {
    title: 'List indices',
    description: '_cat/indices: health, status, docs and size per index (up to 500). Read-only.',
    inputSchema: { pattern: z.string().refine(isSearchTarget).optional() },
  }, async (raw: never) => {
    const args = raw as { pattern?: string };
    try {
      const rows = await api<Array<Record<string, unknown>>>('GET', '/_cat/indices' + (args.pattern ? '/' + args.pattern : ''), {
        format: 'json', bytes: 'b', h: 'index,health,status,docs.count,store.size',
      });
      return dataResult('indices', { indices: Array.isArray(rows) ? rows.slice(0, 500) : [] });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('es_search', {
    title: 'Search an index',
    description: 'POST /<index>/_search with a query, at most ' + ES_MAX_SIZE + ' hits and a ' + ES_TIMEOUT + ' timeout. Scripts are refused. Read-only.',
    inputSchema: {
      index: z.string().refine(isSearchTarget, 'an index name or pattern'),
      query: queryObject.optional().describe('The Query DSL object, e.g. {"match": {"level": "error"}}.'),
      size: z.number().int().min(0).max(ES_MAX_SIZE).optional(),
      sort: z.array(z.unknown()).max(5).optional(),
      source: z.array(z.string().max(200)).max(50).optional().describe('Fields to return.'),
      aggs: queryObject.optional(),
    },
  }, async (raw: never) => {
    const args = raw as { index: string; query?: Record<string, unknown>; size?: number; sort?: unknown[]; source?: string[]; aggs?: Record<string, unknown> };
    if (hasScript(args.query) || hasScript(args.aggs) || hasScript(args.sort)) return errorResult('Scripts are refused in queries.');
    const body: Record<string, unknown> = { size: args.size ?? 10, timeout: ES_TIMEOUT, track_total_hits: 10_000 };
    if (args.query) body.query = args.query;
    if (args.sort) body.sort = args.sort;
    if (args.source) body._source = args.source;
    if (args.aggs) body.aggs = args.aggs;
    try {
      const result = await api<{ took?: number; timed_out?: boolean; hits?: { total?: unknown; hits?: unknown[] }; aggregations?: unknown }>(
        'POST', '/' + args.index + '/_search', { allow_partial_search_results: 'true' }, body);
      return dataResult('search result', {
        took: result.took,
        timedOut: result.timed_out,
        total: result.hits?.total,
        hits: (result.hits?.hits ?? []).slice(0, ES_MAX_SIZE),
        ...(result.aggregations ? { aggregations: result.aggregations } : {}),
      });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('es_count', {
    title: 'Count matching documents',
    description: 'POST /<index>/_count. Run it before es_delete_by_query with the same query. Read-only.',
    inputSchema: { index: z.string().refine(isSearchTarget), query: queryObject.optional() },
  }, async (raw: never) => {
    const args = raw as { index: string; query?: Record<string, unknown> };
    if (hasScript(args.query)) return errorResult('Scripts are refused in queries.');
    try {
      const result = await api<{ count?: number }>('POST', '/' + args.index + '/_count', {}, args.query ? { query: args.query } : {});
      return dataResult('count', { index: args.index, count: result.count ?? null });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('es_delete_by_query', {
    title: 'Delete documents matching a query',
    description: 'POST /<index>/_delete_by_query on one named index (no wildcards), started as a task. A query is required. ' +
      'DESTRUCTIVE. Run es_count first. Requires approval.',
    inputSchema: { index: z.string().refine(isDeleteTarget, 'one index name, no wildcards'), query: queryObject },
  }, async (raw: never) => {
    const args = raw as { index: string; query: Record<string, unknown> };
    if (!args.query || Object.keys(args.query).length === 0) return errorResult('A query is required.');
    if (Object.prototype.hasOwnProperty.call(args.query, 'match_all')) return errorResult('match_all is refused; delete the index instead if that is meant.');
    if (hasScript(args.query)) return errorResult('Scripts are refused in queries.');
    try {
      const result = await api<{ task?: string }>('POST', '/' + args.index + '/_delete_by_query', { wait_for_completion: 'false', conflicts: 'proceed' }, { query: args.query });
      return dataResult('delete by query', { index: args.index, task: result.task ?? null });
    } catch (error) {
      return failure(error);
    }
  });

  registerTool('es_delete_index', {
    title: 'Delete one index',
    description: 'DELETE /<index> for one named index: never a wildcard, a list, _all or a system index. DESTRUCTIVE. Requires approval.',
    inputSchema: { index: z.string().refine(isDeleteTarget, 'one index name, no wildcards') },
  }, async (raw: never) => {
    const args = raw as { index: string };
    if (!isDeleteTarget(args.index)) return errorResult('One concrete index name only.');
    try {
      const result = await api<{ acknowledged?: boolean }>('DELETE', '/' + args.index);
      return dataResult('delete index', { index: args.index, acknowledged: result.acknowledged === true });
    } catch (error) {
      return failure(error);
    }
  });
}

async function main(): Promise<void> {
  const api = createElasticApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerElasticTools(server, api);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + NL);
    process.exit(1);
  });
}
