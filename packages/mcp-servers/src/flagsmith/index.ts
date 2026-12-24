#!/usr/bin/env node
/**
 * Flagsmith MCP server (part 2, feature 87): list flags and their state per
 * environment, toggle in a non-production environment (write), and toggle in
 * production or roll back (destructive). shared/flag-tools.ts has the rules.
 *
 * Flagsmith's SaaS API is https://api.flagsmith.com; a self-hosted Flagsmith
 * sets FLAGSMITH_API_URL (https only). FLAGSMITH_API_KEY is an organisation
 * admin API key, sent as "Authorization: Api-Key <key>". FLAGSMITH_PROJECT is
 * the numeric project id. Environments are named by their environment key;
 * the production check also reads the environment's name.
 */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { VendorError, createJsonApi, num, runMain, str } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import { flagToolRisks, list, obj, registerFlagToolsFor, requireProject, type FlagAdapter, type FlagView } from '../shared/flag-tools';
import { httpsBase } from '../shared/flags';

const SERVER_NAME = 'vigyl-flagsmith';
const VERSION = SERVER_VERSION;

export const FLAGSMITH_CLOUD = 'https://api.flagsmith.com';
export const PREFIX = 'flagsmith';
export const TOOL_RISKS = flagToolRisks(PREFIX);

export function flagsmithBase(env: Record<string, string | undefined>): string {
  return httpsBase(env.FLAGSMITH_API_URL, 'FLAGSMITH_API_URL', FLAGSMITH_CLOUD) + '/api/v1';
}

export function createFlagsmithApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const key = env.FLAGSMITH_API_KEY?.trim() ?? '';
  return createJsonApi({
    vendor: 'Flagsmith',
    base: flagsmithBase(env),
    credentials: [{ name: 'FLAGSMITH_API_KEY', value: key }],
    headers: { Authorization: 'Api-Key ' + key },
    authHint: 'Check FLAGSMITH_API_KEY.',
    hooks,
  });
}

export function flagsmithAdapter(api: JsonApi): FlagAdapter {
  const seg = (value: string): string => encodeURIComponent(value);
  const project = (value: string | undefined): string => {
    const p = requireProject(value, 'FLAGSMITH_PROJECT');
    if (!/^[0-9]{1,12}$/.test(p)) throw new VendorError('FLAGSMITH_PROJECT is the numeric project id.');
    return p;
  };
  /** Flagsmith names a flag by name in the UI and by numeric id in the API. */
  const findFeature = async (p: string, flag: string): Promise<{ id: number; name: string; description?: string }> => {
    const res = obj(await api<unknown>('GET', '/projects/' + p + '/features/', { query: { search: flag, page_size: 50 } }));
    const found = list(res.results).find((f) => f.name === flag || String(f.id) === flag);
    const id = found === undefined ? undefined : num(found.id);
    if (found === undefined || id === undefined) throw new VendorError('Flagsmith has no flag ' + flag + ' in project ' + p + '.');
    return { id, name: str(found.name, 256) ?? flag, ...(str(found.description, 500) ? { description: str(found.description, 500)! } : {}) };
  };
  const environments = async (p: string): Promise<Array<{ key: string; name: string }>> => {
    const res = await api<unknown>('GET', '/environments/', { query: { project: p } });
    const rows = Array.isArray(res) ? list(res) : list(obj(res).results);
    return rows.slice(0, 50).flatMap((e) => {
      const key = str(e.api_key, 256);
      return key === undefined ? [] : [{ key, name: str(e.name, 256) ?? key }];
    });
  };
  const stateIn = async (environment: string, featureId: number): Promise<{ id: number; enabled: boolean } | undefined> => {
    const res = obj(await api<unknown>('GET', '/environments/' + seg(environment) + '/featurestates/', { query: { feature: featureId } }));
    const row = list(res.results).find((s) => s.feature === featureId && (s.feature_segment === null || s.feature_segment === undefined) && (s.identity === null || s.identity === undefined));
    const id = row === undefined ? undefined : num(row.id);
    return row === undefined || id === undefined || typeof row.enabled !== 'boolean' ? undefined : { id, enabled: row.enabled };
  };
  return {
    vendor: 'Flagsmith',
    projectVar: 'FLAGSMITH_PROJECT',
    async listFlags(value, limit) {
      const p = project(value);
      const res = obj(await api<unknown>('GET', '/projects/' + p + '/features/', { query: { page_size: limit } }));
      return list(res.results).slice(0, limit).map((f): FlagView => ({
        key: str(f.name, 256) ?? '?',
        ...(str(f.description, 500) ? { description: str(f.description, 500)! } : {}),
        environments: {},
      }));
    },
    async flagState(value, flag) {
      const p = project(value);
      const feature = await findFeature(p, flag);
      const out: Record<string, boolean> = {};
      for (const environment of await environments(p)) {
        const state = await stateIn(environment.key, feature.id);
        if (state !== undefined) out[environment.key] = state.enabled;
      }
      return { key: feature.name, ...(feature.description === undefined ? {} : { description: feature.description }), environments: out };
    },
    async environmentNames(value, environment) {
      const p = project(value);
      const found = (await environments(p)).find((e) => e.key === environment);
      if (found === undefined) throw new VendorError('Flagsmith project ' + p + ' has no environment with the key ' + environment + '.');
      return [found.name];
    },
    async setFlag(value, flag, environment, on) {
      const p = project(value);
      const feature = await findFeature(p, flag);
      const state = await stateIn(environment, feature.id);
      if (state === undefined) throw new VendorError('Flagsmith has no state for ' + flag + ' in that environment.');
      await api<unknown>('PATCH', '/environments/' + seg(environment) + '/featurestates/' + state.id + '/', { body: { enabled: on } });
    },
  };
}

export function registerFlagsmithTools(server: McpServer, api: JsonApi, env: Record<string, string | undefined> = process.env): void {
  registerFlagToolsFor(server, PREFIX, flagsmithAdapter(api), TOOL_RISKS, env);
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerFlagsmithTools(server, createFlagsmithApi()));
}
