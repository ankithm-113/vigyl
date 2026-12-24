#!/usr/bin/env node
/** Sentry MCP server: issues, the latest event with its stack trace and release health, plus approved resolve and ignore. */
import { SERVER_VERSION } from '../shared/version';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { ConfigError, VendorError, bool, createJsonApi, num, runMain, str, text, toolRegistrar } from '../shared/cloud-http';
import type { JsonApi, TestHooks } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-sentry';
const VERSION = SERVER_VERSION;

export const SENTRY_DEFAULT_URL = 'https://sentry.io';
export const MAX_FRAMES = 40;
/** The longest ignore: 30 days. There is no "ignore forever", the same rule as a Datadog mute. */
export const MAX_IGNORE_MINUTES = 30 * 24 * 60;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  sentry_list_issues: 'read',
  sentry_issue: 'read',
  sentry_release_health: 'read',
  sentry_resolve_issue: 'write',
  sentry_ignore_issue: 'write',
});

const SLUG = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const slug = z.string().regex(SLUG);
const issueId = z.string().regex(/^[0-9]{1,20}$/);

const listSchema = z.object({
  query: text(1, 200).default('is:unresolved'),
  project: slug.optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
const issueSchema = z.object({ issue_id: issueId });
const healthSchema = z.object({
  project: slug,
  limit: z.number().int().min(1).max(20).default(5),
});
const ignoreSchema = z.object({
  issue_id: issueId,
  minutes: z.number().int().min(1).max(MAX_IGNORE_MINUTES),
});

/**
 * SENTRY_URL is for self-hosted Sentry (or a region host such as
 * https://de.sentry.io). It must be a bare https origin: the token goes there.
 */
export function sentryBase(raw: string | undefined): string {
  const value = raw?.trim() || SENTRY_DEFAULT_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError('SENTRY_URL is not a URL. Use an https origin such as ' + SENTRY_DEFAULT_URL + '.');
  }
  if (url.protocol !== 'https:') throw new ConfigError('SENTRY_URL must use https.');
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new ConfigError('SENTRY_URL must be an origin only (no path, query or credentials).');
  }
  return url.origin + '/api/0';
}

export function createSentryApi(env: Record<string, string | undefined> = process.env, hooks: TestHooks = {}): JsonApi {
  const base = sentryBase(env.SENTRY_URL);
  const token = env.SENTRY_AUTH_TOKEN?.trim() ?? '';
  return createJsonApi({
    vendor: 'Sentry',
    base,
    credentials: [{ name: 'SENTRY_AUTH_TOKEN', value: token }],
    headers: { Authorization: 'Bearer ' + token },
    authHint: 'Check SENTRY_AUTH_TOKEN.',
    hooks,
  });
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value && typeof value === 'object' ? value : {}) as Obj;

function issueView(value: unknown): Obj {
  const i = obj(value);
  return {
    id: str(i.id, 20),
    short_id: str(i.shortId, 60),
    title: str(i.title, 300),
    culprit: str(i.culprit, 300),
    level: str(i.level, 20),
    status: str(i.status, 20),
    count: str(i.count, 20) ?? num(i.count),
    users: num(i.userCount),
    first_seen: str(i.firstSeen, 40),
    last_seen: str(i.lastSeen, 40),
    project: str(obj(i.project).slug, 50),
    link: str(i.permalink, 300),
  };
}

function frameLine(value: unknown): string {
  const f = obj(value);
  const where = (str(f.filename, 200) ?? str(f.module, 200) ?? str(f.absPath, 200) ?? '?') +
    (num(f.lineNo) !== undefined ? ':' + num(f.lineNo) : '') + (num(f.colNo) !== undefined ? ':' + num(f.colNo) : '');
  return (f.inApp === true ? '[app] ' : '') + (str(f.function, 200) ?? '?') + ' (' + where + ')';
}

/** The exception chain of an event, innermost frames last, capped. Fenced with the rest of the result. */
function exceptions(event: Obj): Obj[] {
  const entries = Array.isArray(event.entries) ? event.entries : [];
  const entry = entries.map(obj).find((e) => e.type === 'exception');
  const values = Array.isArray(obj(entry?.data).values) ? (obj(entry?.data).values as unknown[]) : [];
  return values.slice(-5).map((v) => {
    const x = obj(v);
    const frames = Array.isArray(obj(x.stacktrace).frames) ? (obj(x.stacktrace).frames as unknown[]) : [];
    return {
      type: str(x.type, 200),
      value: str(x.value, 1000),
      handled: bool(obj(x.mechanism).handled),
      frame_count: frames.length,
      stack: frames.slice(-MAX_FRAMES).map(frameLine),
    };
  });
}

function tagValue(event: Obj, key: string): string | undefined {
  const tags = Array.isArray(event.tags) ? event.tags : [];
  return str(obj(tags.map(obj).find((t) => t.key === key)).value, 200);
}

export function registerSentryTools(server: McpServer, api: JsonApi, env: Record<string, string | undefined> = process.env): void {
  const tool = toolRegistrar(server, 'Sentry', TOOL_RISKS);

  const org = (): string => {
    const value = env.SENTRY_ORG?.trim() ?? '';
    if (!value) throw new VendorError('SENTRY_ORG is not set.');
    if (!SLUG.test(value)) throw new VendorError('SENTRY_ORG is not an organization slug.');
    return value;
  };
  const orgPath = (): string => '/organizations/' + org();
  const projectId = async (project: string): Promise<string> => {
    const res = await api<{ id?: unknown }>('GET', '/projects/' + org() + '/' + project + '/');
    const id = str(res.id, 20);
    if (!id) throw new VendorError('Sentry did not return the project id.');
    return id;
  };

  tool('sentry_list_issues', {
    title: 'List Sentry issues',
    description: 'Search issues with a Sentry query (default is:unresolved), optionally in one project slug (default 20, max 50).',
    schema: listSchema,
    invalid: 'Invalid issue search: query 1-200 printable characters, project a project slug, limit 1-50.',
  }, async ({ query, project, limit }) => {
    const id = project ? await projectId(project) : undefined;
    const res = await api<unknown>('GET', orgPath() + '/issues/', { query: { query, project: id, limit } });
    return dataResult('sentry issues', (Array.isArray(res) ? res : []).slice(0, limit).map(issueView));
  });

  tool('sentry_issue', {
    title: 'Get a Sentry issue',
    description: 'Show one issue with its latest event: the exception, the last ' + MAX_FRAMES + ' stack frames, release and environment.',
    schema: issueSchema,
    invalid: 'Invalid issue: issue_id is the numeric issue id.',
  }, async ({ issue_id }) => {
    const issue = await api<unknown>('GET', orgPath() + '/issues/' + issue_id + '/');
    const event = obj(await api<unknown>('GET', orgPath() + '/issues/' + issue_id + '/events/latest/'));
    return dataResult('sentry issue', {
      ...issueView(issue),
      latest_event: {
        id: str(event.eventID, 40) ?? str(event.id, 40),
        date: str(event.dateCreated, 40),
        platform: str(event.platform, 30),
        message: str(event.message, 1000),
        release: tagValue(event, 'release'),
        environment: tagValue(event, 'environment'),
        exceptions: exceptions(event),
      },
    });
  });

  tool('sentry_release_health', {
    title: 'Sentry release health',
    description: 'Crash-free sessions and users, adoption and session counts for the latest releases of a project (default 5, max 20).',
    schema: healthSchema,
    invalid: 'Invalid release health: project is a project slug, limit 1-20.',
  }, async ({ project, limit }) => {
    const id = await projectId(project);
    const res = await api<unknown>('GET', orgPath() + '/releases/', {
      query: { project: id, health: 1, summaryStatsPeriod: '24h', per_page: limit },
    });
    return dataResult('sentry release health', (Array.isArray(res) ? res : []).slice(0, limit).map((r) => {
      const release = obj(r);
      const projects = Array.isArray(release.projects) ? release.projects.map(obj) : [];
      const health = obj((projects.find((p) => String(p.id) === id) ?? projects[0] ?? {}).healthData);
      return {
        version: str(release.version, 200),
        created: str(release.dateCreated, 40),
        crash_free_sessions: num(health.crashFreeSessions),
        crash_free_users: num(health.crashFreeUsers),
        adoption: num(health.adoption),
        sessions_24h: num(health.totalSessions24h),
        has_health_data: bool(health.hasHealthData),
      };
    }));
  });

  tool('sentry_resolve_issue', {
    title: 'Resolve a Sentry issue',
    description: 'Mark an issue resolved. It reopens if the error happens again. Requires approval.',
    schema: issueSchema,
    invalid: 'Invalid issue: issue_id is the numeric issue id.',
  }, async ({ issue_id }) => {
    const res = obj(await api<unknown>('PUT', orgPath() + '/issues/' + issue_id + '/', { body: { status: 'resolved' } }));
    return dataResult('sentry issue resolved', { issue_id, status: str(res.status, 20) ?? 'resolved' });
  });

  tool('sentry_ignore_issue', {
    title: 'Ignore a Sentry issue',
    description: 'Ignore (archive) an issue for 1 minute to 30 days; it comes back by itself. Never forever. Requires approval.',
    schema: ignoreSchema,
    invalid: 'Invalid ignore: issue_id is the numeric issue id, minutes an integer from 1 to ' + MAX_IGNORE_MINUTES + ' (no ignore forever).',
  }, async ({ issue_id, minutes }) => {
    const res = obj(await api<unknown>('PUT', orgPath() + '/issues/' + issue_id + '/', {
      body: { status: 'ignored', statusDetails: { ignoreDuration: minutes } },
    }));
    return dataResult('sentry issue ignored', { issue_id, status: str(res.status, 20) ?? 'ignored', minutes });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerSentryTools(server, createSentryApi()));
}
