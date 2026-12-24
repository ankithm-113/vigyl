#!/usr/bin/env node
/** Supabase MCP server: read project health, usage and resource metadata. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { z } from 'zod';

import { dataResult, errorResult } from '../shared/untrusted';
import { withRisks, type Risk } from '../shared/risk';
import { guardReadOnlySql, wrapForReadOnly } from './sql-guard';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

export type RegisterTool = (
  name: string,
  config: {
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const SERVER_NAME = 'vigyl-supabase';
const VERSION = SERVER_VERSION;

export interface SupabaseConfig {
  token: string;
  projectRef: string;
}

export function readSupabaseConfig(env: Record<string, string | undefined> = process.env): SupabaseConfig {
  const token = env.SUPABASE_ACCESS_TOKEN?.trim();
  const projectRef = env.SUPABASE_PROJECT_REF?.trim();
  if (!token || !projectRef) throw new Error('SUPABASE_ACCESS_TOKEN and SUPABASE_PROJECT_REF are required.');
  if (projectRef.length > 100 || /[^A-Za-z0-9_-]/.test(projectRef)) throw new Error('Invalid SUPABASE_PROJECT_REF.');
  return { token, projectRef };
}

export type SupabaseApi = <T>(path: string, body?: object) => Promise<T>;

export class SupabaseError extends Error {
  constructor(readonly status: number) {
    super('Supabase request failed (HTTP ' + status + ').');
  }
}

export function createSupabaseApi(
  config: SupabaseConfig,
  fetcher: typeof fetch = fetch,
): SupabaseApi {
  return async <T>(path: string, body?: object): Promise<T> => {
    const response = await fetcher(
      'https://api.supabase.com/v1/projects/' + encodeURIComponent(config.projectRef) + path,
      {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + config.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) throw new SupabaseError(response.status);
    return await response.json() as T;
  };
}

export function bindRegisterTool(server: McpServer): RegisterTool {
  return server.registerTool.bind(server) as unknown as RegisterTool;
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof SupabaseError ? error.message : 'The Supabase request failed.');
}

interface EdgeFunction {
  name: string;
  slug: string;
  status: string;
  version: number;
  updated_at: number | string;
}
interface Bucket { id: string; name: string; public: boolean; created_at: string }

/**
 * Each tool's risk (shared/risk.ts). It sets the MCP annotations the daemon's
 * approval gate reads: only `read` runs without a person.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  supabase_project_health: 'read',
  supabase_functions_list: 'read',
  supabase_storage_buckets: 'read',
  supabase_auth_stats: 'read',
  supabase_db_query: 'read',
};

export function registerSupabaseTools(server: McpServer, api: SupabaseApi): void {
  const registerTool = withRisks(bindRegisterTool(server), TOOL_RISKS);

  registerTool(
    'supabase_project_health',
    {
      title: 'Check Supabase project health',
      description: 'Read project health and resource usage where available.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        const health = await api<unknown>('/health');
        try {
          const usage = await api<unknown>('/usage');
          return dataResult('supabase project health', { health, usage });
        } catch (error) {
          if (error instanceof SupabaseError && error.status === 404) {
            return dataResult('supabase project health', { health, note: 'Usage endpoint unavailable (HTTP 404).' });
          }
          throw error;
        }
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'supabase_functions_list',
    {
      title: 'List Supabase edge functions',
      description: 'List edge function metadata, not source or configuration.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        const functions = await api<EdgeFunction[]>('/functions');
        return dataResult('supabase edge functions', functions.map((f) => ({
          name: f.name, slug: f.slug, status: f.status, version: f.version, updated_at: f.updated_at,
        })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'supabase_storage_buckets',
    {
      title: 'List Supabase storage buckets',
      description: 'List bucket metadata, not stored objects.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        const buckets = await api<Bucket[]>('/storage/buckets');
        return dataResult('supabase storage buckets', buckets.map((b) => ({
          id: b.id, name: b.name, public: b.public, created_at: b.created_at,
        })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'supabase_auth_stats',
    {
      title: 'Get Supabase auth statistics',
      description: 'Read daily active user usage statistics. Response shape has not been verified.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        const stats = await api<unknown>('/analytics/endpoints/usage.daily-active-users');
        return dataResult('supabase auth statistics', { note: 'Unverified API response shape.', stats });
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'supabase_db_query',
    {
      title: 'Run a read-only SQL query on Supabase',
      description: 'Run one SELECT (or WITH ... SELECT) query and return at most 1000 rows. Writes are refused.',
      inputSchema: { sql: z.string().min(1).max(20_000).describe('One read-only SQL query') },
    },
    async (args: unknown): Promise<ToolResult> => {
      const sql = (args as { sql?: unknown }).sql;
      if (typeof sql !== 'string') return errorResult('A SQL query is required.');
      // Three layers (sql-guard.ts): the lexical check here, the query wrapped
      // as a subquery, and Supabase's read-only role. The guide had only a
      // starts-with check, which a data-modifying WITH walks past.
      const verdict = guardReadOnlySql(sql);
      if (!verdict.ok) return errorResult('Query refused: ' + verdict.reason);
      try {
        // read_only to be verified against the live API at month end; the
        // first two layers do not depend on it.
        const rows = await api<unknown>('/database/query', { query: wrapForReadOnly(sql), read_only: true });
        return dataResult('supabase query result', rows);
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const api = createSupabaseApi(readSupabaseConfig());
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerSupabaseTools(server, api);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + String.fromCharCode(10));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + String.fromCharCode(10));
    process.exit(1);
  });
}
