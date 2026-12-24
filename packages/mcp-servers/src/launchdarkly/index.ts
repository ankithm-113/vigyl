#!/usr/bin/env node
/**
 * LaunchDarkly MCP server (part 2, feature 87): list flags and their state per
 * environment, toggle in a non-production environment (write), and toggle in
 * production or roll back (destructive). shared/flag-tools.ts has the rules.
 *
 * The API host is fixed (https://app.launchdarkly.com/api/v2); LaunchDarkly
 * has no self-hosted product. LAUNCHDARKLY_API_TOKEN is an access token,
 * sent as the Authorization header; LAUNCHDARKLY_PROJECT is the default
 * project key. A change is a JSON patch of /environments/<env>/on, with the
 * reason as the change comment.
 */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createJsonApi, runMain, str } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import { flagToolRisks, list, obj, registerFlagToolsFor, requireProject, type FlagAdapter, type FlagView } from '../shared/flag-tools';

const SERVER_NAME = 'vigyl-launchdarkly';
const VERSION = SERVER_VERSION;

export const LAUNCHDARKLY_BASE = 'https://app.launchdarkly.com/api/v2';
export const PREFIX = 'ld';
export const TOOL_RISKS = flagToolRisks(PREFIX);

export function createLaunchDarklyApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const token = env.LAUNCHDARKLY_API_TOKEN?.trim() ?? '';
  return createJsonApi({
    vendor: 'LaunchDarkly',
    base: LAUNCHDARKLY_BASE,
    credentials: [{ name: 'LAUNCHDARKLY_API_TOKEN', value: token }],
    headers: { Authorization: token },
    authHint: 'Check LAUNCHDARKLY_API_TOKEN.',
    hooks,
  });
}

function view(value: unknown): FlagView {
  const f = obj(value);
  const environments: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(obj(f.environments)).slice(0, 50)) {
    const on = obj(entry).on;
    if (typeof on === 'boolean') environments[key.slice(0, 256)] = on;
  }
  return {
    key: str(f.key, 256) ?? '?',
    ...(str(f.name, 200) === undefined ? {} : { name: str(f.name, 200)! }),
    ...(str(f.description, 500) === undefined ? {} : { description: str(f.description, 500)! }),
    environments,
  };
}

export function launchDarklyAdapter(api: JsonApi): FlagAdapter {
  const seg = (value: string): string => encodeURIComponent(value);
  return {
    vendor: 'LaunchDarkly',
    projectVar: 'LAUNCHDARKLY_PROJECT',
    async listFlags(project, limit) {
      const p = requireProject(project, 'LAUNCHDARKLY_PROJECT');
      const res = obj(await api<unknown>('GET', '/flags/' + seg(p), { query: { limit, summary: 'true' } }));
      return list(res.items).slice(0, limit).map(view);
    },
    async flagState(project, flag) {
      const p = requireProject(project, 'LAUNCHDARKLY_PROJECT');
      return view(await api<unknown>('GET', '/flags/' + seg(p) + '/' + seg(flag)));
    },
    async environmentNames(project, environment) {
      const p = requireProject(project, 'LAUNCHDARKLY_PROJECT');
      const e = obj(await api<unknown>('GET', '/projects/' + seg(p) + '/environments/' + seg(environment)));
      return [str(e.key, 256), str(e.name, 256)].filter((name): name is string => name !== undefined);
    },
    async setFlag(project, flag, environment, on, reason) {
      const p = requireProject(project, 'LAUNCHDARKLY_PROJECT');
      await api<unknown>('PATCH', '/flags/' + seg(p) + '/' + seg(flag), {
        body: {
          ...(reason === undefined ? {} : { comment: reason }),
          patch: [{ op: 'replace', path: '/environments/' + environment + '/on', value: on }],
        },
      });
    },
  };
}

export function registerLaunchDarklyTools(server: McpServer, api: JsonApi, env: Record<string, string | undefined> = process.env): void {
  registerFlagToolsFor(server, PREFIX, launchDarklyAdapter(api), TOOL_RISKS, env);
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerLaunchDarklyTools(server, createLaunchDarklyApi()));
}
