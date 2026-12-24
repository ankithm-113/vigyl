#!/usr/bin/env node
/** Pi-hole v6 MCP server (home-lab mode): query summary and top blocked domains, plus approved timed disable and enable. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, bool, num, runMain, str, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, Method, RequestOptions, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { createSelfHostedApi, privateHttpAllowed, selfHostedUrl } from '../shared/self-hosted';
import type { SelfHostedUrl } from '../shared/self-hosted';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-pihole';

/** Turning blocking off lets ads and trackers through for the whole network, so it waits for a person, and is always timed. */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  pihole_summary: 'read',
  pihole_top_blocked: 'read',
  pihole_disable: 'write',
  pihole_enable: 'write',
});

export const MAX_DISABLE_MINUTES = 60;

/**
 * The Pi-hole v6 API signs in with POST /api/auth {password} and answers a
 * session id, sent after that in the X-FTL-SID header. The id is cached and
 * signed in again once on an HTTP 401 (it expires). Neither the app password
 * nor the session id is ever put in a URL or a result.
 */
export function createPiholeApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const password = env.PIHOLE_APP_PASSWORD?.trim() ?? '';
  const url: SelfHostedUrl = selfHostedUrl('PIHOLE_URL', env.PIHOLE_URL, privateHttpAllowed(env, 'PIHOLE_ALLOW_PRIVATE_HTTP'), 'PIHOLE_ALLOW_PRIVATE_HTTP');
  const credentials = [{ name: 'PIHOLE_APP_PASSWORD', value: password }];
  const base = { vendor: 'Pi-hole', url, apiPath: '/api', authHint: 'Check PIHOLE_APP_PASSWORD.', hooks };
  const plain = createSelfHostedApi({ ...base, credentials, headers: {} });
  let sid = '';
  let pending: Promise<string> | undefined;

  const signIn = (): Promise<string> => {
    if (!pending) {
      pending = plain<{ session?: { valid?: unknown; sid?: unknown } }>('POST', '/auth', { body: { password } })
        .then((res) => {
          const value = res.session?.sid;
          if (res.session?.valid !== true || typeof value !== 'string' || value.length < 8 || value.length > 200) {
            throw new VendorError('Pi-hole did not accept the app password. Check PIHOLE_APP_PASSWORD.');
          }
          sid = value;
          return value;
        })
        .finally(() => { pending = undefined; });
    }
    return pending;
  };

  const withSession = (session: string): JsonApi =>
    createSelfHostedApi({ ...base, credentials: [...credentials, { name: 'session', value: session }], headers: { 'X-FTL-SID': session } });

  const redact = (text: string): string => {
    let out = text;
    for (const secret of [password, sid]) if (secret) out = out.split(secret).join('[redacted]');
    return out;
  };

  const call = async <T>(method: Method, path: string, options?: RequestOptions): Promise<T> => {
    if (url.error) throw new VendorError(url.error);
    if (!password) throw new VendorError('PIHOLE_APP_PASSWORD is not set.');
    const session = sid || (await signIn());
    try {
      return await withSession(session)<T>(method, path, options);
    } catch (error) {
      if (!(error instanceof VendorError) || !error.message.includes('(HTTP 401)')) throw error;
      sid = '';
      return withSession(await signIn())<T>(method, path, options);
    }
  };
  return Object.assign(call, { redact, vendor: 'Pi-hole' }) as JsonApi;
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;

function blockingView(value: unknown): Obj {
  const b = obj(value);
  return { blocking: str(b.blocking, 20), timer_s: num(b.timer) ?? null };
}

export function registerPiholeTools(server: McpServer, api: JsonApi): void {
  const tool = toolRegistrar(server, 'Pi-hole', TOOL_RISKS);

  tool('pihole_summary', {
    title: 'Pi-hole summary',
    description: 'Query counts for the last 24 hours (total, blocked, cached, forwarded, percent blocked), active clients and the blocklist size.',
    schema: z.object({}),
    invalid: 'pihole_summary takes no arguments.',
  }, async () => {
    const res = obj(await api<unknown>('GET', '/stats/summary'));
    const q = obj(res.queries);
    return dataResult('pihole summary', {
      queries: {
        total: num(q.total), blocked: num(q.blocked), percent_blocked: num(q.percent_blocked),
        cached: num(q.cached), forwarded: num(q.forwarded), unique_domains: num(q.unique_domains),
      },
      clients: { active: num(obj(res.clients).active), total: num(obj(res.clients).total) },
      domains_on_blocklist: num(obj(res.gravity).domains_being_blocked),
    });
  });

  tool('pihole_top_blocked', {
    title: 'Pi-hole top blocked domains',
    description: 'The most-blocked domains with their counts (default 10, max 50).',
    schema: z.object({ count: z.number().int().min(1).max(50).default(10) }),
    invalid: 'count is 1-50.',
  }, async ({ count }) => {
    const res = obj(await api<unknown>('GET', '/stats/top_domains', { query: { blocked: 'true', count } }));
    const domains = (Array.isArray(res.domains) ? res.domains : []).slice(0, count).map((d) => ({ domain: str(obj(d).domain, 253), count: num(obj(d).count) }));
    return dataResult('pihole top blocked', { domains, total_queries: num(res.total_queries), blocked_queries: num(res.blocked_queries) });
  });

  tool('pihole_disable', {
    title: 'Disable Pi-hole blocking for a while',
    description: 'Turn ad blocking off for the whole network for 1 to 60 minutes; Pi-hole turns it back on by itself. Requires approval.',
    schema: z.object({ minutes: z.number().int().min(1).max(MAX_DISABLE_MINUTES) }),
    invalid: 'minutes is a whole number from 1 to 60. Blocking is never disabled without a timer.',
  }, async ({ minutes }) => {
    const res = await api<unknown>('POST', '/dns/blocking', { body: { blocking: false, timer: minutes * 60 } });
    return dataResult('pihole blocking disabled', { minutes, ...blockingView(res) });
  });

  tool('pihole_enable', {
    title: 'Enable Pi-hole blocking',
    description: 'Turn ad blocking back on now. Requires approval.',
    schema: z.object({}),
    invalid: 'pihole_enable takes no arguments.',
  }, async () => {
    const res = await api<unknown>('POST', '/dns/blocking', { body: { blocking: true, timer: null } });
    return dataResult('pihole blocking enabled', { ...blockingView(res), ok: bool(obj(res).blocking === 'enabled') });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, SERVER_VERSION, (server) => registerPiholeTools(server, createPiholeApi()));
}
