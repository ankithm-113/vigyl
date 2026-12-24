#!/usr/bin/env node
/**
 * Akamai MCP server: property and group listings (PAPI), plus an approved
 * Fast Purge invalidation by URL.
 *
 * Every request is signed with EdgeGrid (EG1-HMAC-SHA256), written out with
 * node:crypto: no new dependency. The API host comes from AKAMAI_HOST and must
 * be an *.akamaiapis.net name over https; a test points it at a fake only
 * through the constructor's hooks.
 */
import { SERVER_VERSION } from '../shared/version';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, createJsonApi, num, printable, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, Method, RequestOptions, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-akamai';
const VERSION = SERVER_VERSION;
const TAB = String.fromCharCode(9);

export const MAX_PURGE_URLS = 30;
/** EdgeGrid hashes at most this many bytes of a POST body. */
export const EDGEGRID_MAX_BODY = 131072;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  akamai_groups: 'read',
  akamai_properties: 'read',
  akamai_purge_url: 'write',
});

export interface EdgeGridCredentials {
  clientToken: string;
  clientSecret: string;
  accessToken: string;
}

/** yyyyMMddTHH:mm:ss+0000 in UTC, as EdgeGrid wants it. */
export function edgeGridTimestamp(ms: number): string {
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + 'T' + iso.slice(11, 19) + '+0000';
}

const hmacBase64 = (key: string, data: string): string => createHmac('sha256', key).update(data, 'utf8').digest('base64');

/**
 * The Authorization header for one request (Akamai's EdgeGrid spec):
 * signing key = HMAC(client_secret, timestamp); the signed data is the
 * tab-joined method, scheme, host, path with query, canonical headers (none
 * are signed here), the body's SHA-256 for a POST, and the header so far.
 */
export function edgeGridAuth(input: {
  method: string;
  url: string;
  body: string;
  credentials: EdgeGridCredentials;
  timestamp: string;
  nonce: string;
}): string {
  const url = new URL(input.url);
  const method = input.method.toUpperCase();
  const head = 'EG1-HMAC-SHA256 client_token=' + input.credentials.clientToken + ';access_token=' + input.credentials.accessToken +
    ';timestamp=' + input.timestamp + ';nonce=' + input.nonce + ';';
  const bodyBytes = Buffer.from(input.body, 'utf8');
  const contentHash = method === 'POST' && bodyBytes.length > 0
    ? createHash('sha256').update(bodyBytes.subarray(0, EDGEGRID_MAX_BODY)).digest('base64')
    : '';
  const data = [method, url.protocol.slice(0, -1), url.host, url.pathname + url.search, '', contentHash, head].join(TAB);
  const signingKey = hmacBase64(input.credentials.clientSecret, input.timestamp);
  return head + 'signature=' + hmacBase64(signingKey, data);
}

/** AKAMAI_HOST: an *.akamaiapis.net host name, optionally written with https://; anything else is refused. */
export function akamaiHost(raw: string | undefined): { host: string; error: string } {
  let text = (raw ?? '').trim().toLowerCase();
  if (!text) return { host: '', error: 'AKAMAI_HOST is not set.' };
  if (text.startsWith('https://')) text = text.slice(8);
  while (text.endsWith('/')) text = text.slice(0, -1);
  const labels = text.split('.');
  const ok = text.endsWith('.akamaiapis.net') && text.length <= 253 &&
    labels.every((label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9-]+$/.test(label));
  return ok ? { host: text, error: '' } : { host: '', error: 'AKAMAI_HOST must be your API client host (something.akamaiapis.net), https only.' };
}

export interface AkamaiOptions extends TestHooks {
  now?: () => number;
  nonce?: () => string;
}

export function createAkamaiApi(env: Record<string, string | undefined> = process.env, options: AkamaiOptions = {}): JsonApi {
  const { now = Date.now, nonce = randomUUID, ...hooks } = options;
  const host = akamaiHost(env.AKAMAI_HOST);
  const credentials = {
    clientToken: env.AKAMAI_CLIENT_TOKEN?.trim() ?? '',
    clientSecret: env.AKAMAI_CLIENT_SECRET?.trim() ?? '',
    accessToken: env.AKAMAI_ACCESS_TOKEN?.trim() ?? '',
  };
  const named = [
    { name: 'AKAMAI_CLIENT_TOKEN', value: credentials.clientToken },
    { name: 'AKAMAI_CLIENT_SECRET', value: credentials.clientSecret },
    { name: 'AKAMAI_ACCESS_TOKEN', value: credentials.accessToken },
  ];
  const secrets = named.map((c) => c.value).filter((v) => v.length > 0);
  const base = hooks.baseUrl ?? 'https://' + (host.host || 'invalid.akamaiapis.net');
  const redact = (text: string): string => {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join('[redacted]');
    return out;
  };

  const call = async <T>(method: Method, path: string, request: RequestOptions = {}): Promise<T> => {
    if (host.error && !hooks.baseUrl) throw new VendorError(host.error);
    for (const c of named) if (!c.value) throw new VendorError(c.name + ' is not set.');
    // The same URL and body createJsonApi will send, so the signature covers exactly that request.
    const url = new URL(new URL(base).origin + new URL(base).pathname.replace(/[/]+$/, '') + path);
    for (const [name, value] of Object.entries(request.query ?? {})) if (value !== undefined) url.searchParams.set(name, String(value));
    const body = request.body === undefined ? '' : JSON.stringify(request.body);
    const authorization = edgeGridAuth({ method, url: url.toString(), body, credentials, timestamp: edgeGridTimestamp(now()), nonce: nonce() });
    const api = createJsonApi({
      vendor: 'Akamai',
      base,
      credentials: named,
      headers: { Authorization: authorization },
      authHint: 'Check the AKAMAI_* API client credentials (and that the clock is right: EdgeGrid signatures expire).',
      hooks,
    });
    return api<T>(method, path, request);
  };
  return Object.assign(call, { redact, vendor: 'Akamai' }) as JsonApi;
}

function isPurgeUrl(value: string): boolean {
  if (value.length > 2048 || !printable(value) || value.includes(' ')) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && url.hostname.length > 0 && !url.hash;
  } catch {
    return false;
  }
}

const contractId = z.string().regex(/^ctr_[A-Za-z0-9-]{1,40}$/);
const groupId = z.string().regex(/^grp_[A-Za-z0-9-]{1,40}$/);
const propertiesSchema = z.object({ contract_id: contractId, group_id: groupId });
const purgeSchema = z.object({
  urls: z.array(z.string().refine(isPurgeUrl)).min(1).max(MAX_PURGE_URLS),
  network: z.enum(['production', 'staging']).default('production'),
});

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;
const items = (value: unknown): unknown[] => (Array.isArray(obj(value).items) ? (obj(value).items as unknown[]) : []);

export function registerAkamaiTools(server: McpServer, api: JsonApi): void {
  const tool = toolRegistrar(server, 'Akamai', TOOL_RISKS);

  tool('akamai_groups', {
    title: 'List Akamai groups',
    description: 'List the groups and their contract ids, which akamai_properties needs.',
    schema: z.object({}),
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const res = await api<{ groups?: unknown }>('GET', '/papi/v1/groups');
    return dataResult('akamai groups', items(res.groups).slice(0, 200).map((value) => {
      const g = obj(value);
      return {
        group_id: str(g.groupId, 50),
        name: str(g.groupName, 200),
        contract_ids: (Array.isArray(g.contractIds) ? g.contractIds : []).filter((c): c is string => typeof c === 'string').slice(0, 20),
      };
    }));
  });

  tool('akamai_properties', {
    title: 'List Akamai properties',
    description: 'List the properties (delivery configurations) of one contract and group, with their production and staging versions.',
    schema: propertiesSchema,
    invalid: 'Invalid query: contract_id is ctr_..., group_id is grp_... (see akamai_groups).',
  }, async ({ contract_id, group_id }) => {
    const res = await api<{ properties?: unknown }>('GET', '/papi/v1/properties', { query: { contractId: contract_id, groupId: group_id } });
    return dataResult('akamai properties', items(res.properties).slice(0, 200).map((value) => {
      const p = obj(value);
      return {
        property_id: str(p.propertyId, 50),
        name: str(p.propertyName, 200),
        latest_version: num(p.latestVersion),
        production_version: num(p.productionVersion),
        staging_version: num(p.stagingVersion),
      };
    }));
  });

  tool('akamai_purge_url', {
    title: 'Purge URLs from Akamai',
    description: 'Invalidate 1-' + MAX_PURGE_URLS + ' URLs with Fast Purge on the production (default) or staging network. ' +
      'The next request for each goes to the origin. Requires approval.',
    schema: purgeSchema,
    invalid: 'Invalid purge: 1-' + MAX_PURGE_URLS + ' full http(s) URLs without credentials or fragments; network production or staging.',
  }, async ({ urls, network }) => {
    const res = await api<Obj>('POST', '/ccu/v3/invalidate/url/' + network, { body: { objects: [...new Set(urls)] } });
    return dataResult('akamai purge', {
      network,
      urls: urls.length,
      http_status: num(res.httpStatus),
      purge_id: str(res.purgeId, 100),
      support_id: str(res.supportId, 100),
      estimated_seconds: num(res.estimatedSeconds),
      detail: str(res.detail, 300),
    });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerAkamaiTools(server, createAkamaiApi()));
}
