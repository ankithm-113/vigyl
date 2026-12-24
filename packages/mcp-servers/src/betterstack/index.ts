#!/usr/bin/env node
/** Better Stack MCP server (read only): uptime monitor status and open incidents. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { bool, createJsonApi, num, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-betterstack';
const VERSION = SERVER_VERSION;

export const BETTERSTACK_API = 'https://uptime.betterstack.com/api/v2';
const PAGE = 100;
const INCIDENT_DAYS = 30;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  bs_monitors: 'read',
  bs_incidents: 'read',
});

export const MONITOR_STATUSES = ['up', 'down', 'validating', 'paused', 'pending', 'maintenance'] as const;

const monitorsSchema = z.object({
  status: z.enum(MONITOR_STATUSES).optional(),
  limit: z.number().int().min(1).max(PAGE).default(50),
});
const incidentsSchema = z.object({
  limit: z.number().int().min(1).max(50).default(20),
});

export function createBetterStackApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const token = env.BETTERSTACK_TOKEN?.trim() ?? '';
  return createJsonApi({
    vendor: 'Better Stack',
    base: BETTERSTACK_API,
    credentials: [{ name: 'BETTERSTACK_TOKEN', value: token }],
    headers: { Authorization: 'Bearer ' + token },
    authHint: 'Check BETTERSTACK_TOKEN (an Uptime API token).',
    hooks,
  });
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function registerBetterStackTools(server: McpServer, api: JsonApi, now: () => number = () => Date.now()): void {
  const tool = toolRegistrar(server, 'Better Stack', TOOL_RISKS);

  tool('bs_monitors', {
    title: 'Better Stack monitors',
    description: 'List uptime monitors with their status (up, down, paused...), optionally only one status ' +
      '(default 50, max ' + PAGE + '; a status filter looks at the first ' + PAGE + ' monitors).',
    schema: monitorsSchema,
    invalid: 'Invalid filter: status one of ' + MONITOR_STATUSES.join(', ') + ', limit 1-' + PAGE + '.',
  }, async ({ status, limit }) => {
    const res = await api<{ data?: unknown }>('GET', '/monitors', { query: { per_page: status ? PAGE : limit } });
    const all = (Array.isArray(res.data) ? res.data : []).map(obj);
    const monitors = all.map((m) => {
      const a = obj(m.attributes);
      return {
        id: str(m.id, 20),
        name: str(a.pronounceable_name, 200),
        url: str(a.url, 300),
        type: str(a.monitor_type, 30),
        status: str(a.status, 20),
        paused: bool(a.paused),
        last_checked_at: str(a.last_checked_at, 40),
        check_frequency_s: num(a.check_frequency),
      };
    });
    const matched = status ? monitors.filter((m) => m.status === status) : monitors;
    return dataResult('better stack monitors', matched.slice(0, limit));
  });

  tool('bs_incidents', {
    title: 'Open Better Stack incidents',
    description: 'List incidents from the last ' + INCIDENT_DAYS + ' days that are not resolved yet, newest first (default 20, max 50).',
    schema: incidentsSchema,
    invalid: 'Invalid filter: limit 1-50.',
  }, async ({ limit }) => {
    const end = now();
    const res = await api<{ data?: unknown }>('GET', '/incidents', {
      query: { from: day(end - INCIDENT_DAYS * 86400_000), to: day(end), resolved: false, per_page: PAGE },
    });
    const open = (Array.isArray(res.data) ? res.data : []).map(obj)
      .filter((i) => !obj(i.attributes).resolved_at)
      .map((i) => {
        const a = obj(i.attributes);
        return {
          id: str(i.id, 20),
          name: str(a.name, 200),
          url: str(a.url, 300),
          cause: str(a.cause, 300),
          status: str(a.status, 20),
          started_at: str(a.started_at, 40),
          acknowledged_at: str(a.acknowledged_at, 40),
        };
      })
      .sort((x, y) => String(y.started_at ?? '').localeCompare(String(x.started_at ?? '')));
    return dataResult('better stack open incidents', open.slice(0, limit));
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerBetterStackTools(server, createBetterStackApi()));
}
