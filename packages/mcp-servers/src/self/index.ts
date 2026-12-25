#!/usr/bin/env node
/**
 * vigyl-mcp-self (part 3, feature 126): Vigyl's own abilities as an MCP
 * server, for Claude Desktop, Cursor, VS Code or any agent, over stdio.
 *
 * Every tool is a call to the daemon's REST API (api-server.ts) with an API
 * key, so every call meets the same policy file, mcp_access, tool gate and
 * approval store as a request from Telegram. Nothing here can approve:
 *
 *   - there is no approve or deny tool, and no tool takes an approval id;
 *   - the only requests sent are GET /v1/status, GET /v1/commands/<id> and
 *     POST /v1/commands with a body of exactly { command };
 *   - vigyl_run_request refuses text starting with "/" (slash commands such
 *     as /approve are not requests), and the API files the request under
 *     owner api:<keyId>, whose claims the approval store refuses anyway;
 *   - an approval_required answer is reported as "waiting for a person",
 *     never as done.
 *
 * Environment: VIGYL_API_KEY (a key with commands:run, and status:read for
 * vigyl_status; add commands:read to see output), VIGYL_API_URL (default
 * http://127.0.0.1:8475; https anywhere, plain http only on this machine).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { withRisks, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';
import { SERVER_VERSION } from '../shared/version';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const SERVER_NAME = 'vigyl-self';
const NL = String.fromCharCode(10);
export const DEFAULT_API_URL = 'http://127.0.0.1:8475';
const REQUEST_TIMEOUT_MS = 30_000;
/** The daemon's runbook id rule (runbooks.ts RUNBOOK_ID_PATTERN). */
const RUNBOOK_ID = new RegExp('^[a-z0-9][a-z0-9-]{0,47}$');
const COMMAND_ID = new RegExp('^cmd_[A-Za-z0-9_-]{16}$');
/** api-server.ts MAX_COMMAND_CHARS. */
const MAX_REQUEST_CHARS = 2000;

/** The words an agent gets while a person decides. It never says approved. */
export const WAITING_FOR_A_PERSON =
  'Waiting for a person. This needs approval from the machine owner, who has been asked in the Vigyl app or chat. ' +
  'This tool cannot approve it. Check later with vigyl_check_request.';

/** Only these three requests are ever made. */
export type SelfRequest = { method: 'GET'; path: '/v1/status' } | { method: 'GET'; path: `/v1/commands/${string}` } | { method: 'POST'; path: '/v1/commands'; command: string };

export type SelfApi = (request: SelfRequest) => Promise<{ status: number; body: Record<string, unknown> }>;

class SelfError extends Error {}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '[::1]' || host === '127.0.0.1' || host.startsWith('127.');
}

/** The API base: https anywhere, http only on this machine (the key travels with every request). */
export function apiBase(raw: string | undefined): URL {
  const url = new URL((raw ?? '').trim() === '' ? DEFAULT_API_URL : (raw ?? '').trim());
  if (url.username !== '' || url.password !== '') throw new SelfError('VIGYL_API_URL must not contain a user name or password.');
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return url;
  throw new SelfError('VIGYL_API_URL must be https, or http on 127.0.0.1 / localhost.');
}

export function createSelfApi(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): SelfApi {
  const key = env.VIGYL_API_KEY?.trim();
  if (!key) throw new SelfError('VIGYL_API_KEY is not set.');
  const base = apiBase(env.VIGYL_API_URL);
  return async (request) => {
    const url = new URL(request.path, base);
    const response = await fetcher(url.toString(), {
      method: request.method,
      headers: {
        Authorization: 'Bearer ' + key,
        Accept: 'application/json',
        ...(request.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      // Exactly { command }: the API refuses any other field, and nothing here could stand in for a person.
      ...(request.method === 'POST' ? { body: JSON.stringify({ command: request.command }) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let body: Record<string, unknown> = {};
    try {
      const parsed = (await response.json()) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
    return { status: response.status, body };
  };
}

/**
 * Each tool's risk (shared/risk.ts). A `write` tool is not read-only, so the
 * client's own approval prompt (and Vigyl's gate, if Vigyl calls itself)
 * treats it as acting. The daemon decides what actually needs a person.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  vigyl_status: 'read',
  vigyl_check_request: 'read',
  vigyl_list_runbooks: 'read',
  vigyl_runbook_dry_run: 'read',
  vigyl_incidents: 'read',
  vigyl_run_request: 'write',
  vigyl_run_runbook: 'write',
};

/** What the daemon answered, as the agent sees it. approval_required is never success. */
export function commandOutcome(label: string, answer: { status: number; body: Record<string, unknown> }): ToolResult {
  const body = answer.body;
  const state = typeof body['status'] === 'string' ? body['status'] : '';
  if (answer.status === 401) return errorResult('The Vigyl API refused the key (VIGYL_API_KEY).');
  if (answer.status === 403) return errorResult('This key lacks the scope for that: ' + String(body['message'] ?? 'forbidden'));
  if (answer.status === 429) return errorResult('Too many requests for this key; try again shortly.');
  if (state === 'approval_required') {
    const approval = (body['approval'] ?? {}) as Record<string, unknown>;
    return dataResult(label + ': waiting for a person', {
      status: 'waiting_for_a_person',
      message: WAITING_FOR_A_PERSON,
      id: body['id'],
      ...(approval['description'] === undefined ? {} : { what: approval['description'] }),
      ...(Array.isArray(approval['reasons']) ? { why: approval['reasons'] } : {}),
      ...(approval['expiresAt'] === undefined ? {} : { expiresAt: approval['expiresAt'] }),
    });
  }
  if (state === 'denied') return dataResult(label, { status: 'denied', message: 'A person denied this. Nothing was run.', id: body['id'] });
  if (state === 'expired') return dataResult(label, { status: 'expired', message: 'Nobody approved this in time. Nothing was run.', id: body['id'] });
  if (state === 'running') return dataResult(label, { status: 'running', id: body['id'], message: 'Still running. Check with vigyl_check_request.' });
  if (answer.status >= 400) return errorResult(String(body['message'] ?? 'The Vigyl API answered HTTP ' + answer.status + '.'));
  return dataResult(label, body);
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof SelfError ? error.message : 'The Vigyl API could not be reached. Is the daemon running with api.enabled?');
}

/** A free-text request is a request, not a slash command: /approve, /grant and the rest are refused here. */
export function requestProblem(text: unknown): string | undefined {
  if (typeof text !== 'string') return 'Give the request as text.';
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.length > MAX_REQUEST_CHARS) return 'A request is 1 to ' + MAX_REQUEST_CHARS + ' characters.';
  for (const ch of trimmed) {
    const c = ch.charCodeAt(0);
    if (c < 32 || (c >= 127 && c < 160)) return 'A request is one line of printable text.';
  }
  if (trimmed.startsWith('/')) return 'Slash commands are not requests here; use the matching vigyl_ tool. Nothing in this server can approve.';
  return undefined;
}

export function registerSelfTools(server: McpServer, api: SelfApi): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);

  registerTool(
    'vigyl_status',
    { title: 'Vigyl status', description: "The daemon's version, uptime, plan, whether it is busy and how many approvals are pending.", inputSchema: {} },
    async (): Promise<ToolResult> => {
      try {
        return commandOutcome('vigyl status', await api({ method: 'GET', path: '/v1/status' }));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'vigyl_check_request',
    {
      title: 'Check a Vigyl request',
      description: 'The current state of a request made with vigyl_run_request or vigyl_run_runbook: running, waiting for a person, denied, expired or finished.',
      inputSchema: { id: z.string().regex(COMMAND_ID) },
    },
    async (raw: never): Promise<ToolResult> => {
      const { id } = raw as { id: string };
      if (typeof id !== 'string' || !COMMAND_ID.test(id)) return errorResult('That is not a Vigyl request id.');
      try {
        return commandOutcome('vigyl request', await api({ method: 'GET', path: `/v1/commands/${id}` }));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'vigyl_run_request',
    {
      title: 'Ask Vigyl to do something',
      description:
        'Send a request in plain words ("restart the api service", "why is checkout slow"). Vigyl applies its policy and approval rules; ' +
        'anything that needs a person waits for the machine owner, and this tool cannot approve it.',
      inputSchema: { request: z.string().min(1).max(MAX_REQUEST_CHARS) },
    },
    async (raw: never): Promise<ToolResult> => {
      const { request } = raw as { request: string };
      const problem = requestProblem(request);
      if (problem !== undefined) return errorResult(problem);
      try {
        return commandOutcome('vigyl request', await api({ method: 'POST', path: '/v1/commands', command: request.trim() }));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'vigyl_list_runbooks',
    { title: 'List Vigyl runbooks', description: 'The runbooks this Vigyl has, by id.', inputSchema: {} },
    async (): Promise<ToolResult> => {
      try {
        return commandOutcome('vigyl runbooks', await api({ method: 'POST', path: '/v1/commands', command: '/runbook list' }));
      } catch (error) {
        return failure(error);
      }
    },
  );

  const runbook = (dryRun: boolean) => async (raw: never): Promise<ToolResult> => {
    const { id } = raw as { id: string };
    if (typeof id !== 'string' || !RUNBOOK_ID.test(id)) return errorResult('A runbook id is lowercase letters, digits and dashes (see vigyl_list_runbooks).');
    try {
      const command = '/runbook run ' + id + (dryRun ? ' --dry-run' : '');
      return commandOutcome(dryRun ? 'vigyl runbook dry run' : 'vigyl runbook', await api({ method: 'POST', path: '/v1/commands', command }));
    } catch (error) {
      return failure(error);
    }
  };

  registerTool(
    'vigyl_runbook_dry_run',
    {
      title: 'Dry-run a Vigyl runbook',
      description: 'Walk a runbook without running anything: what each step would do and which would need approval.',
      inputSchema: { id: z.string().regex(RUNBOOK_ID) },
    },
    runbook(true),
  );

  registerTool(
    'vigyl_run_runbook',
    {
      title: 'Run a Vigyl runbook',
      description: 'Run a runbook for real. Each write step waits for the machine owner to approve it; this tool cannot approve.',
      inputSchema: { id: z.string().regex(RUNBOOK_ID) },
    },
    runbook(false),
  );

  registerTool(
    'vigyl_incidents',
    { title: 'Vigyl incidents', description: 'The most recent incidents and their status.', inputSchema: {} },
    async (): Promise<ToolResult> => {
      try {
        return commandOutcome('vigyl incidents', await api({ method: 'POST', path: '/v1/commands', command: '/incident list' }));
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const api = createSelfApi();
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerSelfTools(server, api);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + NL);
    process.exit(1);
  });
}
