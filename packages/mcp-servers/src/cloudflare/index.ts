#!/usr/bin/env node
/** Cloudflare MCP server: zones, DNS records, Workers deployments and firewall events, plus approved DNS changes and cache purges. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isIP } from 'node:net';
import { z } from 'zod';

import {
  VendorError, bool, createJsonApi, graphql, num, printable, rejection, runMain, str, strings, text, toolRegistrar,
} from '../shared/cloud-http';
import type { JsonApi, Method, RequestOptions, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-cloudflare';
const VERSION = SERVER_VERSION;

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
export const MAX_PURGE_URLS = 30;
export const MAX_FIREWALL_HOURS = 24;
export const MAX_FIREWALL_EVENTS = 100;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  cf_list_zones: 'read',
  cf_list_dns: 'read',
  cf_workers_deployments: 'read',
  cf_firewall_events: 'read',
  cf_create_dns: 'write',
  cf_update_dns: 'write',
  cf_purge_cache: 'write',
  cf_delete_dns: 'destructive',
  cf_purge_everything: 'destructive',
});

export const DNS_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS'] as const;
type DnsType = (typeof DNS_TYPES)[number];

const LABEL = /^[A-Za-z0-9_]([A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?$/;

/** A DNS name: "@" for the apex, an optional leading "*" label, letters, digits, "-" and "_". */
export function isDnsName(value: string, wildcard = true): boolean {
  if (wildcard && value === '@') return true;
  const name = value.endsWith('.') ? value.slice(0, -1) : value;
  if (name.length < 1 || name.length > 253) return false;
  return name.split('.').every((label, i) => (wildcard && i === 0 && label === '*') || LABEL.test(label));
}

function isPurgeUrl(value: string): boolean {
  if (!printable(value) || value.includes(' ')) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && url.hostname.length > 0;
  } catch {
    return false;
  }
}

function recordProblem(type: DnsType, fields: { content?: string; proxied?: boolean; priority?: number }): string | undefined {
  const { content, proxied, priority } = fields;
  if (content !== undefined) {
    if (type === 'A' && isIP(content) !== 4) return 'an A record needs an IPv4 address';
    if (type === 'AAAA' && isIP(content) !== 6) return 'an AAAA record needs an IPv6 address';
    if ((type === 'CNAME' || type === 'NS' || type === 'MX') && !isDnsName(content, false)) return 'a ' + type + ' record needs a host name';
  }
  if (proxied !== undefined && type !== 'A' && type !== 'AAAA' && type !== 'CNAME') return 'only A, AAAA and CNAME records can be proxied';
  if (priority !== undefined && type !== 'MX') return 'only MX records take a priority';
  return undefined;
}

const hex32 = z.string().regex(/^[0-9a-f]{32}$/);
const dnsName = z.string().min(1).max(253).refine((v) => isDnsName(v));
const ttl = z.number().int().refine((t) => t === 1 || (t >= 60 && t <= 86400));
const comment = text(1, 100);

const zonesSchema = z.object({
  name: z.string().min(1).max(253).refine((v) => isDnsName(v, false)).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
const dnsListSchema = z.object({
  zone_id: hex32,
  type: z.enum(DNS_TYPES).optional(),
  name: dnsName.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
const workersSchema = z.object({
  account_id: hex32,
  script_name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
});
const firewallSchema = z.object({
  zone_id: hex32,
  hours: z.number().int().min(1).max(MAX_FIREWALL_HOURS).default(MAX_FIREWALL_HOURS),
  limit: z.number().int().min(1).max(MAX_FIREWALL_EVENTS).default(50),
});
const createSchema = z.object({
  zone_id: hex32,
  type: z.enum(DNS_TYPES),
  name: dnsName,
  content: text(1, 2048),
  ttl: ttl.default(1),
  proxied: z.boolean().optional(),
  priority: z.number().int().min(0).max(65535).optional(),
  comment: comment.optional(),
});
const updateSchema = z.object({
  zone_id: hex32,
  record_id: hex32,
  type: z.enum(DNS_TYPES),
  name: dnsName.optional(),
  content: text(1, 2048).optional(),
  ttl: ttl.optional(),
  proxied: z.boolean().optional(),
  priority: z.number().int().min(0).max(65535).optional(),
  comment: comment.optional(),
});
const deleteSchema = z.object({ zone_id: hex32, record_id: hex32 });
const purgeSchema = z.object({
  zone_id: hex32,
  files: z.array(z.string().min(1).max(2048).refine(isPurgeUrl)).min(1).max(MAX_PURGE_URLS),
});
const purgeAllSchema = z.object({ zone_id: hex32 });

export function createCloudflareApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const token = env.CLOUDFLARE_API_TOKEN?.trim() ?? '';
  return createJsonApi({
    vendor: 'Cloudflare',
    base: CLOUDFLARE_API,
    credentials: [{ name: 'CLOUDFLARE_API_TOKEN', value: token }],
    headers: { Authorization: 'Bearer ' + token },
    authHint: 'Check CLOUDFLARE_API_TOKEN.',
    hooks,
  });
}

interface Envelope<T> {
  success?: unknown;
  errors?: unknown;
  result?: T;
  result_info?: { total_count?: unknown };
}

/** Cloudflare wraps every v4 reply; success:false on a 200 is still a refusal. */
async function cf<T>(api: JsonApi, method: Method, path: string, options?: RequestOptions): Promise<Envelope<T>> {
  const res = await api<Envelope<T>>(method, path, options);
  if (res.success === false) throw rejection(api, 'Cloudflare rejected the request.', { errors: res.errors });
  return res;
}

function record(r: unknown): Record<string, unknown> {
  const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
  return {
    id: str(o.id, 40),
    type: str(o.type, 10),
    name: str(o.name, 253),
    content: str(o.content, 300),
    proxied: bool(o.proxied),
    ttl: num(o.ttl),
    priority: num(o.priority),
    comment: str(o.comment, 100),
  };
}

const FIREWALL_QUERY = [
  'query ($zoneTag: string, $filter: FirewallEventsAdaptiveFilter_InputObject, $limit: uint64!) {',
  '  viewer { zones(filter: { zoneTag: $zoneTag }) {',
  '    firewallEventsAdaptive(filter: $filter, limit: $limit, orderBy: [datetime_DESC]) {',
  '      action source ruleId datetime clientIP clientCountryName',
  '      clientRequestHTTPHost clientRequestHTTPMethodName clientRequestPath userAgent',
  '    }',
  '  } }',
  '}',
].join(String.fromCharCode(10));

export function registerCloudflareTools(server: McpServer, api: JsonApi, now: () => number = () => Date.now()): void {
  const tool = toolRegistrar(server, 'Cloudflare', TOOL_RISKS);
  const zonePath = (zone: string): string => '/zones/' + zone;

  tool('cf_list_zones', {
    title: 'List Cloudflare zones',
    description: 'List the zones (domains) the token can see, optionally by exact name (default 20, max 50).',
    schema: zonesSchema,
    invalid: 'Invalid zone filter: name is a domain name, limit 1-50.',
  }, async ({ name, limit }) => {
    const res = await cf<unknown[]>(api, 'GET', '/zones', { query: { name, per_page: limit } });
    const zones = (Array.isArray(res.result) ? res.result : []).slice(0, limit).map((z0) => {
      const o = (z0 ?? {}) as Record<string, unknown>;
      return {
        id: str(o.id, 40),
        name: str(o.name, 253),
        status: str(o.status, 20),
        paused: bool(o.paused),
        plan: str((o.plan as { name?: unknown } | undefined)?.name, 50),
        name_servers: strings(o.name_servers, 6, 100),
      };
    });
    return dataResult('cloudflare zones', zones);
  });

  tool('cf_list_dns', {
    title: 'List Cloudflare DNS records',
    description: 'List DNS records of a zone, optionally by type or exact name (default 50, max 100).',
    schema: dnsListSchema,
    invalid: 'Invalid DNS filter: zone_id is 32 hex characters, type one of ' + DNS_TYPES.join(', ') + ', limit 1-100.',
  }, async ({ zone_id, type, name, limit }) => {
    const res = await cf<unknown[]>(api, 'GET', zonePath(zone_id) + '/dns_records', { query: { type, name, per_page: limit } });
    const records = (Array.isArray(res.result) ? res.result : []).slice(0, limit).map(record);
    return dataResult('cloudflare dns records', {
      total: num(res.result_info?.total_count),
      records,
    });
  });

  tool('cf_workers_deployments', {
    title: 'List Cloudflare Workers deployments',
    description: 'List the recent deployments of one Worker script (newest first, at most 10).',
    schema: workersSchema,
    invalid: 'Invalid Worker: account_id is 32 hex characters, script_name lowercase letters, digits, "-" or "_".',
  }, async ({ account_id, script_name }) => {
    const res = await cf<{ deployments?: unknown }>(api, 'GET',
      '/accounts/' + account_id + '/workers/scripts/' + script_name + '/deployments');
    const list = Array.isArray(res.result?.deployments) ? res.result.deployments : [];
    return dataResult('cloudflare workers deployments', list.slice(0, 10).map((d) => {
      const o = (d ?? {}) as Record<string, unknown>;
      const annotations = (o.annotations ?? {}) as Record<string, unknown>;
      return {
        id: str(o.id, 60),
        created_on: str(o.created_on, 40),
        source: str(o.source, 40),
        strategy: str(o.strategy, 40),
        message: str(annotations['workers/message'], 300),
        versions: (Array.isArray(o.versions) ? o.versions : []).slice(0, 5).map((v) => {
          const vo = (v ?? {}) as Record<string, unknown>;
          return { version_id: str(vo.version_id, 60), percentage: num(vo.percentage) };
        }),
      };
    }));
  });

  tool('cf_firewall_events', {
    title: 'Cloudflare firewall events',
    description: 'Recent WAF and firewall events for a zone over the last 1-' + MAX_FIREWALL_HOURS +
      ' hours (default 24), newest first, at most ' + MAX_FIREWALL_EVENTS + '. Uses the GraphQL Analytics API.',
    schema: firewallSchema,
    invalid: 'Invalid firewall query: zone_id is 32 hex characters, hours 1-' + MAX_FIREWALL_HOURS + ', limit 1-' + MAX_FIREWALL_EVENTS + '.',
  }, async ({ zone_id, hours, limit }) => {
    const until = now();
    const since = until - hours * 3600_000;
    const data = await graphql<{ viewer?: { zones?: Array<{ firewallEventsAdaptive?: unknown }> } }>(api, '/graphql', FIREWALL_QUERY, {
      zoneTag: zone_id,
      filter: { datetime_geq: new Date(since).toISOString(), datetime_leq: new Date(until).toISOString() },
      limit,
    });
    const events = data.viewer?.zones?.[0]?.firewallEventsAdaptive;
    return dataResult('cloudflare firewall events', {
      since: new Date(since).toISOString(),
      events: (Array.isArray(events) ? events : []).slice(0, limit).map((e) => {
        const o = (e ?? {}) as Record<string, unknown>;
        return {
          datetime: str(o.datetime, 40),
          action: str(o.action, 40),
          source: str(o.source, 40),
          rule_id: str(o.ruleId, 60),
          client_ip: str(o.clientIP, 45),
          country: str(o.clientCountryName, 10),
          method: str(o.clientRequestHTTPMethodName, 10),
          host: str(o.clientRequestHTTPHost, 253),
          path: str(o.clientRequestPath, 300),
          user_agent: str(o.userAgent, 200),
        };
      }),
    });
  });

  tool('cf_create_dns', {
    title: 'Create a Cloudflare DNS record',
    description: 'Create an A, AAAA, CNAME, TXT, MX or NS record. ttl 1 means automatic. Requires approval.',
    schema: createSchema,
    invalid: 'Invalid record: zone_id is 32 hex characters, type one of ' + DNS_TYPES.join(', ') +
      ', name a DNS name or "@", content 1-2048 characters, ttl 1 or 60-86400.',
  }, async (args) => {
    const problem = recordProblem(args.type, args) ??
      (args.type === 'MX' && args.priority === undefined ? 'an MX record needs a priority' : undefined);
    if (problem) throw new VendorError('Invalid record: ' + problem + '.');
    const { zone_id, ...body } = args;
    const res = await cf<unknown>(api, 'POST', zonePath(zone_id) + '/dns_records', { body });
    return dataResult('cloudflare dns record created', record(res.result));
  });

  tool('cf_update_dns', {
    title: 'Update a Cloudflare DNS record',
    description: 'Change fields of one DNS record (type is required so the content can be checked). Requires approval.',
    schema: updateSchema,
    invalid: 'Invalid update: zone_id and record_id are 32 hex characters, type one of ' + DNS_TYPES.join(', ') + ', ttl 1 or 60-86400.',
  }, async (args) => {
    const { zone_id, record_id, ...body } = args;
    const problem = recordProblem(args.type, args) ??
      (Object.keys(body).length <= 1 ? 'nothing to change' : undefined);
    if (problem) throw new VendorError('Invalid update: ' + problem + '.');
    const res = await cf<unknown>(api, 'PATCH', zonePath(zone_id) + '/dns_records/' + record_id, { body });
    return dataResult('cloudflare dns record updated', record(res.result));
  });

  tool('cf_purge_cache', {
    title: 'Purge Cloudflare cache by URL',
    description: 'Purge up to ' + MAX_PURGE_URLS + ' exact URLs from the cache of a zone. Requires approval.',
    schema: purgeSchema,
    invalid: 'Invalid purge: zone_id is 32 hex characters and files is a list of 1-' + MAX_PURGE_URLS + ' http(s) URLs.',
  }, async ({ zone_id, files }) => {
    const res = await cf<{ id?: unknown }>(api, 'POST', zonePath(zone_id) + '/purge_cache', { body: { files } });
    return dataResult('cloudflare cache purged', { id: str(res.result?.id, 40), purged: files.length });
  });

  tool('cf_delete_dns', {
    title: 'Delete a Cloudflare DNS record',
    description: 'Delete one DNS record. Traffic for that name stops resolving. Requires approval.',
    schema: deleteSchema,
    invalid: 'Invalid delete: zone_id and record_id are 32 hex characters.',
  }, async ({ zone_id, record_id }) => {
    const res = await cf<{ id?: unknown }>(api, 'DELETE', zonePath(zone_id) + '/dns_records/' + record_id);
    return dataResult('cloudflare dns record deleted', { id: str(res.result?.id, 40) ?? record_id });
  });

  tool('cf_purge_everything', {
    title: 'Purge the whole Cloudflare cache',
    description: 'Purge every cached file of a zone. Every request then goes to the origin until the cache refills, ' +
      'which can overload it. Requires approval.',
    schema: purgeAllSchema,
    invalid: 'Invalid purge: zone_id is 32 hex characters.',
  }, async ({ zone_id }) => {
    const res = await cf<{ id?: unknown }>(api, 'POST', zonePath(zone_id) + '/purge_cache', { body: { purge_everything: true } });
    return dataResult('cloudflare cache purged', { id: str(res.result?.id, 40), purged: 'everything' });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerCloudflareTools(server, createCloudflareApi()));
}
