#!/usr/bin/env node
/** Read one configured job's allocation counts. Built from vigyl mcp scaffold nomad. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { printable } from '../shared/http-json';
import { withRisks, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';
import { SERVER_VERSION } from '../shared/version';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

type RegisterTool = (
  name: string,
  config: {
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const SERVER_NAME = 'vigyl-nomad';
export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 1_000_000;

export interface NomadOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

class NomadError extends Error {}

// Project only known counters. A missing or invalid count must never look like zero.
const count = z.int().nonnegative();
const groupCounts = z.object({
  Queued: count,
  Starting: count,
  Running: count,
  Failed: count,
  Complete: count,
  Lost: count,
  Unknown: count.optional(),
});

function jobSummary(raw: unknown, jobId: string, namespace: string, token: string) {
  const invalid = new NomadError('Nomad returned an invalid or mismatched job summary.');
  if (!raw || typeof raw !== 'object' || !('JobID' in raw) || raw.JobID !== jobId ||
      ('Namespace' in raw && raw.Namespace !== namespace) || !('Summary' in raw)) throw invalid;
  const groups = raw.Summary;
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) throw invalid;

  const taskGroups = Object.entries(groups).map(([name, values]) => {
    const counters = groupCounts.safeParse(values);
    if (!name || name.includes(token) || !counters.success) throw invalid;
    return { name, ...counters.data };
  });
  return { jobId, namespace, taskGroups };
}

export type NomadApi = () => Promise<ReturnType<typeof jobSummary>>;

/** Enforce the limit even when a proxy omits Content-Length or compresses the response. */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const tooLarge = new NomadError('The Nomad response is larger than ' + maxBytes + ' bytes.');
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function httpError(status: number): NomadError {
  if (status === 401) return new NomadError('Nomad rejected the token (HTTP 401). Check NOMAD_TOKEN.');
  if (status === 403) return new NomadError('Nomad denied access (HTTP 403). Check read-job in the configured namespace.');
  if (status === 404) return new NomadError('Nomad job not found (HTTP 404). Check NOMAD_JOB_ID and NOMAD_NAMESPACE.');
  return new NomadError('Nomad request failed (HTTP ' + status + ').');
}

/** Keep the destination and job out of tool input. Never follow a redirect with X-Nomad-Token. */
export function createNomadApi(
  env: Record<string, string | undefined> = process.env,
  options: NomadOptions = {},
): NomadApi {
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const base = env.NOMAD_ADDR?.trim();
  const token = env.NOMAD_TOKEN?.trim();
  const jobId = env.NOMAD_JOB_ID?.trim();
  const namespace = env.NOMAD_NAMESPACE?.trim() || 'default';
  if (!base) throw new NomadError('NOMAD_ADDR is not set.');
  if (!token || !printable(token)) throw new NomadError('NOMAD_TOKEN is missing or invalid.');
  if (!jobId || !printable(jobId) || /[/\\]/.test(jobId) || jobId === '.' || jobId === '..' || jobId.includes(token)) {
    throw new NomadError('NOMAD_JOB_ID must be a single job ID.');
  }
  if (namespace.includes('*') || !printable(namespace) || namespace.includes(token)) {
    throw new NomadError('NOMAD_NAMESPACE must name a single namespace.');
  }
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new NomadError('NOMAD_ADDR is not a valid URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new NomadError('NOMAD_ADDR must be an https origin without credentials, path, query or fragment.');
  }
  url.pathname = '/v1/job/' + encodeURIComponent(jobId) + '/summary';
  url.searchParams.set('namespace', namespace);

  return async () => {
    const signal = AbortSignal.timeout(timeoutMs);
    let text: string;
    try {
      const response = await fetcher(url, {
        method: 'GET',
        headers: { 'X-Nomad-Token': token, Accept: 'application/json' },
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw httpError(response.status);
      }
      text = await readCapped(response, maxBytes);
    } catch (error) {
      if (error instanceof NomadError) throw error;
      if (signal.aborted || (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))) {
        throw new NomadError('Nomad did not answer within ' + timeoutMs + ' ms.');
      }
      throw new NomadError('Could not read the response from Nomad.');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new NomadError('Nomad did not answer with JSON.');
    }
    return jobSummary(raw, jobId, namespace, token);
  };
}

export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  nomad_job_summary: 'read',
};

export function registerNomadTools(server: McpServer, api: NomadApi): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);
  registerTool(
    'nomad_job_summary',
    {
      title: 'Nomad job summary',
      description: 'Show queued, starting, running, failed, complete and lost allocations by task group for the configured Nomad job.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        return dataResult('nomad job summary', await api());
      } catch (error) {
        return errorResult(error instanceof NomadError ? error.message : 'The Nomad request failed.');
      }
    },
  );
}

async function main(): Promise<void> {
  const api = createNomadApi();
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerNomadTools(server, api);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready\n');
}

if (require.main === module) {
  main().catch((error: unknown) => {
    const message = error instanceof NomadError ? error.message : 'Check the server configuration.';
    process.stderr.write(SERVER_NAME + ' failed to start: ' + message + '\n');
    process.exit(1);
  });
}
