#!/usr/bin/env node
/** Fastly MCP server: services and traffic stats, plus approved purges by URL, surrogate key or everything. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { createJsonApi, num, printable, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-fastly';
const VERSION = SERVER_VERSION;

export const FASTLY_API = 'https://api.fastly.com';
export const MAX_STATS_HOURS = 24;

/** A purge empties the cache for that object, so origin load rises: a write. Purge all can flood the origin: destructive. */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  fastly_services: 'read',
  fastly_stats: 'read',
  fastly_purge_url: 'write',
  fastly_purge_key: 'write',
  fastly_purge_all: 'destructive',
});

const serviceId = z.string().regex(/^[A-Za-z0-9]{1,40}$/);

/** An http(s) URL with a host and path only: the purge path is built from it, so no query, fragment or credentials. */
export function isPurgeTarget(value: string): boolean {
  if (value.length > 2048 || !printable(value) || value.includes(' ')) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password &&
      url.hostname.length > 0 && !url.search && !url.hash && !value.includes('?') && !value.includes('#');
  } catch {
    return false;
  }
}

const statsSchema = z.object({ service_id: serviceId, hours: z.number().int().min(1).max(MAX_STATS_HOURS).default(1) });
const purgeUrlSchema = z.object({ url: z.string().refine(isPurgeTarget) });
const purgeKeySchema = z.object({ service_id: serviceId, key: z.string().regex(/^[A-Za-z0-9._:-]{1,256}$/) });
const serviceSchema = z.object({ service_id: serviceId });

export function createFastlyApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const token = env.FASTLY_API_TOKEN?.trim() ?? '';
  return createJsonApi({
    vendor: 'Fastly',
    base: FASTLY_API,
    credentials: [{ name: 'FASTLY_API_TOKEN', value: token }],
    headers: { 'Fastly-Key': token },
    authHint: 'Check FASTLY_API_TOKEN.',
    hooks,
  });
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Sum the hourly rows into the totals the anomaly baselines can use. */
export function statsTotals(rows: unknown[]): Obj {
  const sum = (field: string): number => rows.reduce<number>((acc, row) => acc + (num(obj(row)[field]) ?? 0), 0);
  const hits = sum('hits');
  const miss = sum('miss');
  const requests = sum('requests');
  const errors = sum('errors');
  return {
    requests,
    errors,
    status_4xx: sum('status_4xx'),
    status_5xx: sum('status_5xx'),
    hits,
    miss,
    hit_ratio: hits + miss > 0 ? Math.round((hits / (hits + miss)) * 10000) / 10000 : undefined,
    error_ratio: requests > 0 ? Math.round((errors / requests) * 10000) / 10000 : undefined,
    bandwidth_bytes: sum('bandwidth'),
  };
}

export function registerFastlyTools(server: McpServer, api: JsonApi, now: () => number = Date.now): void {
  const tool = toolRegistrar(server, 'Fastly', TOOL_RISKS);
  const invalidService = 'service_id is a Fastly service id (letters and digits).';

  tool('fastly_services', {
    title: 'List Fastly services',
    description: "List the account's services with their active version.",
    schema: z.object({}),
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const res = await api<unknown>('GET', '/service', { query: { per_page: 100 } });
    return dataResult('fastly services', list(res).slice(0, 100).map((value) => {
      const s = obj(value);
      return { id: str(s.id, 40), name: str(s.name, 100), type: str(s.type, 20), version: num(s.version), updated: str(s.updated_at, 40) };
    }));
  });

  tool('fastly_stats', {
    title: 'Fastly traffic stats',
    description: 'Requests, errors (4xx/5xx), cache hits and hit ratio for one service over the last N hours (default 1, max 24).',
    schema: statsSchema,
    invalid: 'Invalid stats query: ' + invalidService + ' hours 1-' + MAX_STATS_HOURS + '.',
  }, async ({ service_id, hours }) => {
    const to = Math.floor(now() / 1000);
    const from = to - hours * 3600;
    const res = await api<{ data?: unknown }>('GET', '/stats/service/' + service_id, { query: { from, to, by: 'hour' } });
    return dataResult('fastly stats', { service_id, hours, ...statsTotals(list(res.data)) });
  });

  tool('fastly_purge_url', {
    title: 'Purge one URL from Fastly',
    description: 'Purge one cached URL (host and path, no query string) on every Fastly service that caches it. Requires approval.',
    schema: purgeUrlSchema,
    invalid: 'Invalid URL: a full http(s) URL with a host and path, without a query string, fragment or credentials.',
  }, async ({ url }) => {
    const target = new URL(url);
    const res = await api<Obj>('POST', '/purge/' + target.host + target.pathname);
    return dataResult('fastly purge', { url: target.host + target.pathname, status: str(res.status, 40), purge_id: str(res.id, 100) });
  });

  tool('fastly_purge_key', {
    title: 'Purge a Fastly surrogate key',
    description: 'Purge every object tagged with one surrogate key on one service. Requires approval.',
    schema: purgeKeySchema,
    invalid: 'Invalid purge: ' + invalidService + ' key is 1-256 of letters, digits and . _ : -.',
  }, async ({ service_id, key }) => {
    const res = await api<Obj>('POST', '/service/' + service_id + '/purge/' + key);
    return dataResult('fastly purge', { service_id, key, status: str(res.status, 40), purge_id: str(res.id, 100) });
  });

  tool('fastly_purge_all', {
    title: 'Purge everything on a Fastly service',
    description: 'Purge EVERY cached object on one service. All traffic goes to the origin until the cache refills, which can ' +
      'overload it. Prefer fastly_purge_key or fastly_purge_url. Requires approval.',
    schema: serviceSchema,
    invalid: 'Invalid service: ' + invalidService,
  }, async ({ service_id }) => {
    const res = await api<Obj>('POST', '/service/' + service_id + '/purge_all');
    return dataResult('fastly purge all', { service_id, status: str(res.status, 40) });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerFastlyTools(server, createFastlyApi()));
}
