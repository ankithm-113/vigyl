#!/usr/bin/env node
/**
 * Unleash MCP server (part 2, feature 87): list flags and their state per
 * environment, toggle in a non-production environment (write), and toggle in
 * production or roll back (destructive). shared/flag-tools.ts has the rules.
 *
 * Unleash is self-hosted or Unleash Cloud, and both live at a URL of the
 * operator's: UNLEASH_URL (https only; required). UNLEASH_API_TOKEN is an
 * admin or personal access token, sent as the Authorization header.
 * UNLEASH_PROJECT is the project, "default" when unset. The Admin API
 * (/api/admin/projects/...) is used throughout.
 */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createJsonApi, runMain, str } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import { flagToolRisks, list, obj, registerFlagToolsFor, requireProject, type FlagAdapter, type FlagView } from '../shared/flag-tools';
import { httpsBase } from '../shared/flags';

const SERVER_NAME = 'vigyl-unleash';
const VERSION = SERVER_VERSION;

export const PREFIX = 'unleash';
export const TOOL_RISKS = flagToolRisks(PREFIX);

export function unleashBase(env: Record<string, string | undefined>): string {
  return httpsBase(env.UNLEASH_URL, 'UNLEASH_URL') + '/api/admin';
}

export function createUnleashApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const token = env.UNLEASH_API_TOKEN?.trim() ?? '';
  return createJsonApi({
    vendor: 'Unleash',
    base: unleashBase(env),
    credentials: [{ name: 'UNLEASH_API_TOKEN', value: token }],
    headers: { Authorization: token },
    authHint: 'Check UNLEASH_API_TOKEN.',
    hooks,
  });
}

function view(value: unknown): FlagView {
  const f = obj(value);
  const environments: Record<string, boolean> = {};
  for (const entry of list(f.environments).slice(0, 50)) {
    const name = str(entry.name, 256);
    if (name !== undefined && typeof entry.enabled === 'boolean') environments[name] = entry.enabled;
  }
  return {
    key: str(f.name, 256) ?? '?',
    ...(str(f.description, 500) === undefined ? {} : { description: str(f.description, 500)! }),
    environments,
  };
}

export function unleashAdapter(api: JsonApi): FlagAdapter {
  const seg = (value: string): string => encodeURIComponent(value);
  const base = (project: string | undefined): string => '/projects/' + seg(requireProject(project, 'UNLEASH_PROJECT'));
  return {
    vendor: 'Unleash',
    projectVar: 'UNLEASH_PROJECT',
    defaultProject: 'default',
    async listFlags(project, limit) {
      const res = obj(await api<unknown>('GET', base(project) + '/features'));
      return list(res.features).slice(0, limit).map(view);
    },
    async flagState(project, flag) {
      return view(await api<unknown>('GET', base(project) + '/features/' + seg(flag)));
    },
    async environmentNames(_project, environment) {
      const e = obj(await api<unknown>('GET', '/environments/' + seg(environment)));
      return [str(e.name, 256), str(e.type, 64)].filter((name): name is string => name !== undefined);
    },
    async setFlag(project, flag, environment, on) {
      await api<unknown>('POST', base(project) + '/features/' + seg(flag) + '/environments/' + seg(environment) + '/' + (on ? 'on' : 'off'));
    },
  };
}

export function registerUnleashTools(server: McpServer, api: JsonApi, env: Record<string, string | undefined> = process.env): void {
  registerFlagToolsFor(server, PREFIX, unleashAdapter(api), TOOL_RISKS, env);
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerUnleashTools(server, createUnleashApi()));
}
