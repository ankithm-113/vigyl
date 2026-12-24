#!/usr/bin/env node
/** Home Assistant MCP server (home-lab mode): entity states and history, plus approved service calls on an operator allow-list of domains. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { printable, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { createSelfHostedApi, privateHttpAllowed, selfHostedUrl } from '../shared/self-hosted';
import { dataResult, errorResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-homeassistant';

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  ha_states: 'read',
  ha_history: 'read',
  ha_call_service: 'write',
});

/** Lights and switches only, unless the operator lists more in HA_ALLOWED_DOMAINS. */
export const DEFAULT_ALLOWED_DOMAINS: readonly string[] = Object.freeze(['light', 'switch']);
/** Domains whose services open doors or disarm a home: refused with their own message unless listed. */
export const PHYSICAL_SECURITY_DOMAINS: readonly string[] = Object.freeze(['lock', 'alarm_control_panel']);
export const MAX_HISTORY_HOURS = 24;
export const MAX_HISTORY_POINTS = 200;

const DOMAIN = /^[a-z_][a-z0-9_]{0,49}$/;
const ENTITY = /^[a-z_][a-z0-9_]{0,49}[.][a-z0-9_]{1,200}$/;
const SERVICE = /^[a-z_][a-z0-9_]{0,63}$/;
const DATA_KEY = /^[a-z_][a-z0-9_]{0,63}$/;
/** Targets go only through entity_ids, whose domains are checked; these would reach entities of any domain. */
const TARGET_KEYS: readonly string[] = ['entity_id', 'area_id', 'device_id', 'floor_id', 'label_id', 'target'];

export type HaApi = JsonApi & { readonly allowedDomains?: readonly string[] };

/** HA_ALLOWED_DOMAINS as a list; unset or empty means the default. A malformed entry makes the whole setting an error. */
export function parseAllowedDomains(raw: string | undefined): { domains: readonly string[]; error: string } {
  const text = (raw ?? '').trim();
  if (!text) return { domains: DEFAULT_ALLOWED_DOMAINS, error: '' };
  const domains = text.split(',').map((d) => d.trim().toLowerCase()).filter((d) => d !== '');
  if (domains.length > 50 || domains.some((d) => !DOMAIN.test(d))) {
    return { domains: [], error: 'HA_ALLOWED_DOMAINS is a comma-separated list of Home Assistant domains, e.g. light,switch.' };
  }
  return { domains: [...new Set(domains)], error: '' };
}

export function createHomeAssistantApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): HaApi {
  const token = env.HA_TOKEN?.trim() ?? '';
  const allowed = parseAllowedDomains(env.HA_ALLOWED_DOMAINS);
  let url = selfHostedUrl('HA_URL', env.HA_URL, privateHttpAllowed(env, 'HA_ALLOW_PRIVATE_HTTP'), 'HA_ALLOW_PRIVATE_HTTP');
  if (!url.error && allowed.error) url = { base: '', error: allowed.error };
  const api = createSelfHostedApi({
    vendor: 'Home Assistant',
    url,
    apiPath: '/api',
    credentials: [{ name: 'HA_TOKEN', value: token }],
    headers: { Authorization: 'Bearer ' + token },
    authHint: 'Check HA_TOKEN (a long-lived access token from your Home Assistant profile).',
    hooks,
  });
  return Object.assign(api, { allowedDomains: allowed.domains });
}

/** Why a domain may not be called, or '' when it may. */
export function domainRefusal(domain: string, allowed: readonly string[]): string {
  if (allowed.includes(domain)) return '';
  if (PHYSICAL_SECURITY_DOMAINS.includes(domain)) {
    return 'Refused: ' + domain + ' services open doors or disarm alarms. Vigyl calls them only if the operator lists ' +
      domain + ' in HA_ALLOWED_DOMAINS explicitly. Nothing was sent.';
  }
  return 'Refused: the ' + domain + ' domain is not in HA_ALLOWED_DOMAINS (allowed: ' + (allowed.join(', ') || 'none') + '). Nothing was sent.';
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function stateView(value: unknown): Obj {
  const s = obj(value);
  const attrs = obj(s.attributes);
  return {
    entity_id: str(s.entity_id, 250),
    state: str(s.state, 100),
    name: str(attrs.friendly_name, 100),
    unit: str(attrs.unit_of_measurement, 20),
    last_changed: str(s.last_changed, 40),
  };
}

const dataValue = z.union([z.string().max(200).refine(printable), z.number(), z.boolean()]);

export function registerHomeAssistantTools(server: McpServer, api: HaApi): void {
  const tool = toolRegistrar(server, 'Home Assistant', TOOL_RISKS);
  const allowed = (): readonly string[] => api.allowedDomains ?? DEFAULT_ALLOWED_DOMAINS;

  tool('ha_states', {
    title: 'List Home Assistant states',
    description: 'List entity states (id, state, friendly name, unit), optionally of one domain such as sensor (default 100, max 300).',
    schema: z.object({ domain: z.string().regex(DOMAIN).optional(), limit: z.number().int().min(1).max(300).default(100) }),
    invalid: 'Invalid filter: domain is a Home Assistant domain such as light, limit 1-300.',
  }, async ({ domain, limit }) => {
    const res = await api<unknown>('GET', '/states');
    const states = list(res).map(stateView).filter((s) => !domain || (s.entity_id as string | undefined)?.startsWith(domain + '.'));
    return dataResult('home assistant states', { count: states.length, states: states.slice(0, limit) });
  });

  tool('ha_history', {
    title: 'Home Assistant history of one entity',
    description: 'State changes of one entity over the last hours (default 6, max 24; at most 200 points).',
    schema: z.object({ entity_id: z.string().regex(ENTITY), hours: z.number().int().min(1).max(MAX_HISTORY_HOURS).default(6) }),
    invalid: 'Invalid history: entity_id is domain.object_id, hours 1-24.',
  }, async ({ entity_id, hours }) => {
    const end = new Date();
    const start = new Date(end.getTime() - hours * 3_600_000);
    const res = await api<unknown>('GET', '/history/period/' + start.toISOString(), {
      query: { filter_entity_id: entity_id, end_time: end.toISOString(), minimal_response: 'true', no_attributes: 'true' },
    });
    const points = list(list(res)[0]).map((p) => ({ state: str(obj(p).state, 100), at: str(obj(p).last_changed, 40) }));
    return dataResult('home assistant history', { entity_id, hours, points: points.slice(-MAX_HISTORY_POINTS), total: points.length });
  });

  tool('ha_call_service', {
    title: 'Call a Home Assistant service',
    description: 'Call a service such as light.turn_on on listed entities. Only domains in HA_ALLOWED_DOMAINS (default light, switch) are allowed; ' +
      'locks and alarms are refused unless listed. Requires approval.',
    schema: z.object({
      domain: z.string().regex(DOMAIN),
      service: z.string().regex(SERVICE),
      entity_ids: z.array(z.string().regex(ENTITY)).min(1).max(20),
      data: z.record(z.string().regex(DATA_KEY), dataValue).optional(),
    }),
    invalid: 'Invalid call: domain and service are lowercase names, entity_ids 1-20 entity ids, data a flat object of strings, numbers and booleans.',
  }, async ({ domain, service, entity_ids, data }) => {
    const refusal = domainRefusal(domain, allowed());
    if (refusal) return errorResult(refusal);
    for (const entity of entity_ids) {
      const entityDomain = entity.slice(0, entity.indexOf('.'));
      if (entityDomain !== domain) return errorResult('Refused: ' + entity + ' is not a ' + domain + ' entity. Nothing was sent.');
    }
    const extra = data ?? {};
    if (Object.keys(extra).length > 10) return errorResult('Refused: data has more than 10 fields. Nothing was sent.');
    for (const key of Object.keys(extra)) {
      if (TARGET_KEYS.includes(key)) return errorResult('Refused: targets go in entity_ids only, not data.' + key + '. Nothing was sent.');
    }
    const res = await api<unknown>('POST', '/services/' + domain + '/' + service, { body: { ...extra, entity_id: entity_ids } });
    return dataResult('home assistant service called', { domain, service, entity_ids, changed: list(res).slice(0, 50).map(stateView) });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, SERVER_VERSION, (server) => registerHomeAssistantTools(server, createHomeAssistantApi()));
}
