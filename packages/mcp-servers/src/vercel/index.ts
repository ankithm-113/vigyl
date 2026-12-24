#!/usr/bin/env node
/** Vercel MCP server: project and deployment metadata, plus an approved redeploy. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { dataResult, errorResult } from '../shared/untrusted';
import { withRisks, type Risk } from '../shared/risk';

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

const SERVER_NAME = 'vigyl-vercel';
const VERSION = SERVER_VERSION;

const idSchema = z.string().min(1).max(100).refine((id) => !/[^A-Za-z0-9_-]/.test(id));
const limitSchema = z.number().int().min(1).max(20).default(5);

interface Deployment {
  id?: string;
  uid?: string;
  name?: string;
  url?: string;
  state?: string;
  readyState?: string;
  target?: string | null;
  createdAt?: number;
  buildingAt?: number;
  ready?: number;
  errorMessage?: string;
  meta?: { githubCommitRef?: string; githubCommitMessage?: string; githubPrId?: string; githubOrg?: string; githubRepo?: string };
}

interface Project {
  id: string;
  name: string;
  framework?: string;
  latestDeployments?: Array<{ url: string }>;
}

interface EnvVar {
  key: string;
  target: string[];
  type: string;
  id: string;
}

/** GET without a body, POST with one; DELETE only for vercel_delete_deployment (part 2). */
type Api = <T>(path: string, body?: object, method?: 'DELETE') => Promise<T>;

class VercelError extends Error {}

export function createVercelApi(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
): Api {
  const token = env.VERCEL_TOKEN?.trim();
  if (!token) throw new Error('VERCEL_TOKEN is not set.');
  const teamId = env.VERCEL_TEAM_ID?.trim();

  return async <T>(path: string, body?: object, method?: 'DELETE'): Promise<T> => {
    const url = new URL('https://api.vercel.com' + path);
    if (teamId) url.searchParams.set('teamId', teamId);
    const response = await fetcher(url.toString(), {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new VercelError('Vercel request failed (HTTP ' + response.status + ').');
    return await response.json() as T;
  };
}

function iso(time: number | undefined): string | null {
  return typeof time === 'number' ? new Date(time).toISOString() : null;
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof VercelError ? error.message : 'The Vercel request failed.');
}

/**
 * Each tool's risk (shared/risk.ts). It sets the MCP annotations the daemon's
 * approval gate reads: only `read` runs without a person.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  vercel_list_projects: 'read',
  vercel_deployments: 'read',
  vercel_deploy_status: 'read',
  vercel_env_vars: 'read',
  vercel_redeploy: 'destructive',
  // Part 2, feature 85: preview deployments.
  vercel_list_previews: 'read',
  vercel_delete_deployment: 'destructive',
};

export function registerVercelTools(server: McpServer, api: Api): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);

  registerTool(
    'vercel_list_projects',
    {
      title: 'List Vercel projects',
      description: 'List Vercel projects and their latest deployment URLs.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        const { projects } = await api<{ projects: Project[] }>('/v9/projects');
        return dataResult('vercel projects', projects.map((p) => ({
          id: p.id, name: p.name, framework: p.framework, latestDeployment: p.latestDeployments?.[0]?.url,
        })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'vercel_deployments',
    {
      title: 'List recent Vercel deployments',
      description: 'List recent deployments for a project (default 5, max 20).',
      inputSchema: { projectId: idSchema, limit: limitSchema },
    },
    async (raw: never): Promise<ToolResult> => {
      const { projectId, limit } = raw as { projectId: string; limit?: number };
      if (!idSchema.safeParse(projectId).success) return errorResult('Invalid project ID.');
      const parsed = limitSchema.safeParse(limit);
      if (!parsed.success) return errorResult('Limit must be an integer from 1 to 20.');
      try {
        const { deployments } = await api<{ deployments: Deployment[] }>(
          '/v6/deployments?projectId=' + encodeURIComponent(projectId) + '&limit=' + parsed.data,
        );
        return dataResult('vercel deployments', deployments.map((d) => ({
          id: d.uid, url: d.url, state: d.state, branch: d.meta?.githubCommitRef,
          commit: d.meta?.githubCommitMessage?.split(String.fromCharCode(10))[0]?.trimEnd(),
          createdAt: iso(d.createdAt),
        })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'vercel_deploy_status',
    {
      title: 'Get Vercel deployment status',
      description: 'Read the status of a specific deployment.',
      inputSchema: { deploymentId: idSchema },
    },
    async (raw: never): Promise<ToolResult> => {
      const { deploymentId } = raw as { deploymentId: string };
      if (!idSchema.safeParse(deploymentId).success) return errorResult('Invalid deployment ID.');
      try {
        const d = await api<Deployment>('/v13/deployments/' + encodeURIComponent(deploymentId));
        return dataResult('vercel deployment status', {
          id: d.id, url: d.url, state: d.readyState, errorMessage: d.errorMessage,
          buildingAt: iso(d.buildingAt), ready: iso(d.ready),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'vercel_env_vars',
    {
      title: 'List Vercel environment variable metadata',
      description: 'List variable keys, targets and types, never their values.',
      inputSchema: { projectId: idSchema },
    },
    async (raw: never): Promise<ToolResult> => {
      const { projectId } = raw as { projectId: string };
      if (!idSchema.safeParse(projectId).success) return errorResult('Invalid project ID.');
      try {
        const { envs } = await api<{ envs: EnvVar[] }>('/v9/projects/' + encodeURIComponent(projectId) + '/env');
        // Do not ask to decrypt, or relay any fields beyond metadata.
        return dataResult('vercel environment variable metadata', envs.map((e) => ({
          key: typeof e.key === 'string' ? e.key : undefined,
          target: Array.isArray(e.target) ? e.target.filter((t) => typeof t === 'string') : undefined,
          type: typeof e.type === 'string' ? e.type : undefined,
          id: typeof e.id === 'string' ? e.id : undefined,
        })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'vercel_list_previews',
    {
      title: 'List Vercel preview deployments',
      description: 'List the preview (non-production) deployments of a project, with their branch and pull request (default 20, max 100).',
      inputSchema: { projectId: idSchema, limit: z.number().int().min(1).max(100).default(20) },
    },
    async (raw: never): Promise<ToolResult> => {
      const { projectId, limit } = raw as { projectId: string; limit?: number };
      if (!idSchema.safeParse(projectId).success) return errorResult('Invalid project ID.');
      const count = limit ?? 20;
      if (!Number.isInteger(count) || count < 1 || count > 100) return errorResult('Limit must be an integer from 1 to 100.');
      try {
        const { deployments } = await api<{ deployments: Deployment[] }>(
          '/v6/deployments?projectId=' + encodeURIComponent(projectId) + '&target=preview&limit=' + count,
        );
        return dataResult('vercel preview deployments', deployments
          .filter((d) => d.target !== 'production')
          .map((d) => ({
            id: d.uid, url: d.url, state: d.state, branch: d.meta?.githubCommitRef,
            ...(typeof d.meta?.githubPrId === 'string' && /^[0-9]{1,9}$/.test(d.meta.githubPrId) ? { pr: Number(d.meta.githubPrId) } : {}),
            ...(typeof d.meta?.githubOrg === 'string' && typeof d.meta?.githubRepo === 'string' ? { repository: d.meta.githubOrg + '/' + d.meta.githubRepo } : {}),
            createdAt: iso(d.createdAt),
          })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'vercel_delete_deployment',
    {
      title: 'Delete a Vercel preview deployment',
      description: 'Delete one preview deployment. Refuses a production deployment. Destructive: it cannot be undone.',
      inputSchema: { deploymentId: idSchema },
    },
    async (raw: never): Promise<ToolResult> => {
      const { deploymentId } = raw as { deploymentId: string };
      if (!idSchema.safeParse(deploymentId).success) return errorResult('Invalid deployment ID.');
      try {
        const d = await api<Deployment>('/v13/deployments/' + encodeURIComponent(deploymentId));
        if (d.target === 'production') return errorResult('That is a production deployment; only previews are deleted here.');
        await api<unknown>('/v13/deployments/' + encodeURIComponent(deploymentId), undefined, 'DELETE');
        return dataResult('vercel deployment deleted', { id: deploymentId, url: d.url, deleted: true });
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'vercel_redeploy',
    {
      title: 'Redeploy a Vercel deployment',
      description: 'Trigger a new deployment from an existing deployment. Requires approval.',
      inputSchema: { deploymentId: idSchema },
    },
    async (raw: never): Promise<ToolResult> => {
      const { deploymentId } = raw as { deploymentId: string };
      if (!idSchema.safeParse(deploymentId).success) return errorResult('Invalid deployment ID.');
      try {
        const original = await api<Deployment>('/v13/deployments/' + encodeURIComponent(deploymentId));
        if (typeof original.name !== 'string' || !original.name) return errorResult('Deployment has no project name.');
        // Verify this request body against the live API at month end.
        const d = await api<Deployment>('/v13/deployments?forceNew=1', {
          name: original.name, deploymentId, ...(original.target ? { target: original.target } : {}),
        });
        return dataResult('vercel redeployment requested', { id: d.id, url: d.url, state: d.readyState });
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const api = createVercelApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerVercelTools(server, api);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + String.fromCharCode(10));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + String.fromCharCode(10));
    process.exit(1);
  });
}
