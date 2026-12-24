#!/usr/bin/env node
/** Railway MCP server: read service metadata and request an approved deployment. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { asUntrustedData, capSize, dataResult, errorResult } from '../shared/untrusted';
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

const SERVER_NAME = 'vigyl-railway';
const VERSION = SERVER_VERSION;

const idSchema = z.string().min(1).max(100).refine((id) => !/[^A-Za-z0-9_-]/.test(id));
const limitSchema = z.number().int().min(1).max(20).default(5);

type Gql = <T>(query: string, variables?: Record<string, unknown>) => Promise<T>;
type NodeList<T> = { edges: Array<{ node: T }> };
interface Resource { id: string; name: string; createdAt: string }
interface Deployment { id: string; status: string; createdAt: string; url?: string; meta?: { commitMessage?: string } }

class RailwayError extends Error {}

export function createRailwayApi(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
): Gql {
  const token = env.RAILWAY_TOKEN?.trim();
  if (!token) throw new Error('RAILWAY_TOKEN is not set.');

  return async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    const response = await fetcher('https://backboard.railway.com/graphql/v2', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new RailwayError('Railway request failed (HTTP ' + response.status + ').');
    const body = await response.json() as { data?: T | null; errors?: Array<{ message?: unknown }> };
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      // Never use partial data alongside errors. Only messages, fenced and capped.
      const messages = body.errors.slice(0, 20).map((e) =>
        typeof e?.message === 'string' ? e.message.split(token).join('[redacted]') : 'Unknown GraphQL error',
      );
      throw new RailwayError(asUntrustedData('railway GraphQL errors', capSize(messages.join(String.fromCharCode(10)), 4000)));
    }
    if (body.data == null) throw new RailwayError('Railway response has no data.');
    return body.data;
  };
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof RailwayError ? error.message : 'The Railway request failed.');
}

function resources(list: NodeList<Resource>): Resource[] {
  return list.edges.map(({ node }) => ({ id: node.id, name: node.name, createdAt: node.createdAt }));
}

/**
 * Each tool's risk (shared/risk.ts). It sets the MCP annotations the daemon's
 * approval gate reads: only `read` runs without a person.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  railway_projects: 'read',
  railway_services: 'read',
  railway_deployments: 'read',
  railway_deploy: 'destructive',
};

export function registerRailwayTools(server: McpServer, gql: Gql): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);

  registerTool(
    'railway_projects',
    {
      title: 'List Railway projects',
      description: 'List projects visible to the configured Railway token.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        const data = await gql<{ me: { projects: NodeList<Resource> } }>(
          'query { me { projects { edges { node { id name createdAt } } } } }',
        );
        return dataResult('railway projects', resources(data.me.projects));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'railway_services',
    {
      title: 'List Railway services',
      description: 'List services in a Railway project.',
      inputSchema: { projectId: idSchema },
    },
    async (raw: never): Promise<ToolResult> => {
      const { projectId } = raw as { projectId: string };
      if (!idSchema.safeParse(projectId).success) return errorResult('Invalid project ID.');
      try {
        const data = await gql<{ project: { services: NodeList<Resource> } }>(
          'query($projectId: String!) { project(id: $projectId) { services { edges { node { id name createdAt } } } } }',
          { projectId },
        );
        return dataResult('railway services', resources(data.project.services));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'railway_deployments',
    {
      title: 'List recent Railway deployments',
      description: 'List recent deployments for a service (default 5, max 20).',
      inputSchema: { serviceId: idSchema, limit: limitSchema },
    },
    async (raw: never): Promise<ToolResult> => {
      const { serviceId, limit } = raw as { serviceId: string; limit?: number };
      if (!idSchema.safeParse(serviceId).success) return errorResult('Invalid service ID.');
      const parsed = limitSchema.safeParse(limit);
      if (!parsed.success) return errorResult('Limit must be an integer from 1 to 20.');
      try {
        const data = await gql<{ deployments: NodeList<Deployment> }>(
          'query($serviceId: String!, $limit: Int!) { deployments(input: { serviceId: $serviceId }, first: $limit) { edges { node { id status createdAt url meta } } } }',
          { serviceId, limit: parsed.data },
        );
        return dataResult('railway deployments', data.deployments.edges.map(({ node }) => ({
          id: node.id, status: node.status, createdAt: node.createdAt, url: node.url,
          meta: { commitMessage: node.meta?.commitMessage },
        })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'railway_deploy',
    {
      title: 'Deploy a Railway service',
      description: 'Trigger a new deployment for a service in an environment. Requires approval.',
      inputSchema: { serviceId: idSchema, environmentId: idSchema },
    },
    async (raw: never): Promise<ToolResult> => {
      const { serviceId, environmentId } = raw as { serviceId: string; environmentId: string };
      if (!idSchema.safeParse(serviceId).success || !idSchema.safeParse(environmentId).success) {
        return errorResult('Invalid service or environment ID.');
      }
      try {
        // Verify against the live API at month end.
        const data = await gql<{ serviceInstanceDeployV2: string }>(
          'mutation($serviceId: String!, $environmentId: String!) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId) }',
          { serviceId, environmentId },
        );
        if (typeof data.serviceInstanceDeployV2 !== 'string' || !data.serviceInstanceDeployV2) {
          return errorResult('Railway did not return a deployment ID.');
        }
        return dataResult('railway deployment requested', { id: data.serviceInstanceDeployV2 });
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const api = createRailwayApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerRailwayTools(server, api);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + String.fromCharCode(10));
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(SERVER_NAME + ' failed to start: ' + (error as Error).message + String.fromCharCode(10));
    process.exit(1);
  });
}
