#!/usr/bin/env node
/**
 * GrowthBook MCP server (part 2, feature 87): list features and their state
 * per environment, toggle in a non-production environment (write), and toggle
 * in production or roll back (destructive). shared/flag-tools.ts has the rules.
 *
 * GrowthBook Cloud is https://api.growthbook.io; a self-hosted GrowthBook
 * sets GROWTHBOOK_API_URL (https only) to its API host. GROWTHBOOK_API_KEY is
 * a secret key, sent as a bearer token. GrowthBook has no project key in its
 * paths, so there is no default project. A change is POST
 * /features/<id>/toggle with the reason GrowthBook keeps in its audit log.
 */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createJsonApi, runMain, str } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import { flagToolRisks, list, obj, registerFlagToolsFor, type FlagAdapter, type FlagView } from '../shared/flag-tools';
import { httpsBase } from '../shared/flags';

const SERVER_NAME = 'vigyl-growthbook';
const VERSION = SERVER_VERSION;

export const GROWTHBOOK_CLOUD = 'https://api.growthbook.io';
export const PREFIX = 'gb';
export const TOOL_RISKS = flagToolRisks(PREFIX);

export function growthbookBase(env: Record<string, string | undefined>): string {
  return httpsBase(env.GROWTHBOOK_API_URL, 'GROWTHBOOK_API_URL', GROWTHBOOK_CLOUD) + '/api/v1';
}

export function createGrowthbookApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const key = env.GROWTHBOOK_API_KEY?.trim() ?? '';
  return createJsonApi({
    vendor: 'GrowthBook',
    base: growthbookBase(env),
    credentials: [{ name: 'GROWTHBOOK_API_KEY', value: key }],
    headers: { Authorization: 'Bearer ' + key },
    authHint: 'Check GROWTHBOOK_API_KEY.',
    hooks,
  });
}

function view(value: unknown): FlagView {
  const f = obj(value);
  const environments: Record<string, boolean> = {};
  for (const [name, entry] of Object.entries(obj(f.environments)).slice(0, 50)) {
    const enabled = obj(entry).enabled;
    if (typeof enabled === 'boolean') environments[name.slice(0, 256)] = enabled;
  }
  return {
    key: str(f.id, 256) ?? '?',
    ...(str(f.description, 500) === undefined || str(f.description, 500) === '' ? {} : { description: str(f.description, 500)! }),
    environments,
  };
}

export function growthbookAdapter(api: JsonApi): FlagAdapter {
  const seg = (value: string): string => encodeURIComponent(value);
  return {
    vendor: 'GrowthBook',
    async listFlags(_project, limit) {
      const res = obj(await api<unknown>('GET', '/features', { query: { limit } }));
      return list(res.features).slice(0, limit).map(view);
    },
    async flagState(_project, flag) {
      return view(obj(await api<unknown>('GET', '/features/' + seg(flag))).feature);
    },
    async environmentNames(_project, environment) {
      const res = obj(await api<unknown>('GET', '/environments'));
      const found = list(res.environments).find((e) => e.id === environment);
      return found === undefined ? [] : [str(found.id, 256), str(found.description, 256)].filter((n): n is string => n !== undefined && n !== '');
    },
    async setFlag(_project, flag, environment, on, reason) {
      await api<unknown>('POST', '/features/' + seg(flag) + '/toggle', {
        body: { environments: { [environment]: on }, ...(reason === undefined ? {} : { reason }) },
      });
    },
  };
}

export function registerGrowthbookTools(server: McpServer, api: JsonApi, env: Record<string, string | undefined> = process.env): void {
  registerFlagToolsFor(server, PREFIX, growthbookAdapter(api), TOOL_RISKS, env);
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerGrowthbookTools(server, createGrowthbookApi()));
}
