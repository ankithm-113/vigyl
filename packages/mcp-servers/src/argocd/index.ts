#!/usr/bin/env node
/** ArgoCD MCP server: applications, their status, drift and history, plus approved sync and rollback. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { asUntrustedData, capSize, dataResult, errorResult } from '../shared/untrusted';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

type RegisterTool = (
  name: string,
  config: {
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const SERVER_NAME = 'vigyl-argocd';
const VERSION = '1.0.0';
const NL = String.fromCharCode(10);

export const REQUEST_TIMEOUT_MS = 15_000;
// The application list carries every app's full status; large installs need room.
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_RESOURCES = 100;
const MAX_PATHS = 20;
const MAX_DIFF_DEPTH = 8;

/** Only `read` runs without a person (X-1); the daemon's ALWAYS_APPROVE names the rest too. */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  argocd_list_apps: 'read',
  argocd_app_status: 'read',
  argocd_app_diff: 'read',
  argocd_app_history: 'read',
  argocd_sync: 'write',
  // Pruning deletes every live resource that is no longer in Git.
  argocd_sync_prune: 'destructive',
  argocd_rollback: 'destructive',
});

class ArgoError extends Error {}

type Method = 'GET' | 'POST';
type Query = Record<string, string | number | boolean | undefined>;
export type ArgoApi = <T>(method: Method, path: string, query?: Query, body?: object) => Promise<T>;

/**
 * ARGOCD_SERVER as an origin plus optional root path (argocd-server --rootpath).
 * https only: the bearer token must never cross the network in the clear. Plain
 * http is allowed to 127.0.0.1 alone, for a kubectl port-forward. A bare host
 * (as the argocd CLI takes it) means https.
 */
export function parseServer(raw: string): string {
  const value = raw.trim();
  const withScheme = value.includes('://') ? value : 'https://' + value;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error('ARGOCD_SERVER is not a valid URL.');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) {
    throw new Error('ARGOCD_SERVER must use https (plain http only to 127.0.0.1).');
  }
  if (url.username || url.password || url.search || url.hash || withScheme.includes('?') || withScheme.includes('#')) {
    throw new Error('ARGOCD_SERVER must not carry credentials, a query or a fragment.');
  }
  let path = url.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  return url.origin + path;
}

/** Read the body with a hard byte cap, so a huge reply cannot exhaust memory before parsing. */
async function readCapped(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new ArgoError('ArgoCD response was too large.');
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new ArgoError('ArgoCD response was too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Build the request function. A set but unsafe ARGOCD_SERVER throws here (the
 * server refuses to start); a missing one or a missing token does not, so each
 * tool can say which variable is missing.
 */
export function createArgoApi(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxBytes = MAX_RESPONSE_BYTES,
): ArgoApi {
  const rawServer = env.ARGOCD_SERVER?.trim() ?? '';
  const base = rawServer ? parseServer(rawServer) : '';
  const token = env.ARGOCD_AUTH_TOKEN?.trim() ?? '';

  const redact = (text: string): string => (token ? text.split(token).join('[redacted]') : text);

  return async <T>(method: Method, path: string, query: Query = {}, body?: object): Promise<T> => {
    if (!base) throw new ArgoError('ARGOCD_SERVER is not set.');
    if (!token) throw new ArgoError('ARGOCD_AUTH_TOKEN is not set.');

    const url = new URL(base + path);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    // Never let a path or parameter move the request to another host or out of the root path.
    const origin = new URL(base).origin;
    if (url.origin !== origin || !(url.origin + url.pathname).startsWith(base + '/api/v1/')) {
      throw new ArgoError('Refused a request outside the ArgoCD API.');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const timedOut = 'ArgoCD did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.';
    try {
      let response: Response;
      try {
        response = await fetcher(url.toString(), {
          method,
          headers: {
            Accept: 'application/json',
            Authorization: 'Bearer ' + token,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          // A redirect would resend the bearer token to wherever it points.
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch {
        throw new ArgoError(controller.signal.aborted ? timedOut : 'Could not reach the ArgoCD API.');
      }

      const status = response.status;
      if (status === 0 || (status >= 300 && status < 400)) {
        throw new ArgoError('ArgoCD answered with a redirect (HTTP ' + status + '); not followed. Check ARGOCD_SERVER.');
      }
      if (status === 401) throw new ArgoError('ArgoCD rejected the token (HTTP 401). Check ARGOCD_AUTH_TOKEN.');
      if (status === 403) {
        // ArgoCD also answers 403 for an application that does not exist, so it cannot be told apart.
        throw new ArgoError('ArgoCD refused access (HTTP 403): the application does not exist, or the role of the token lacks this permission.');
      }
      if (status === 404) throw new ArgoError('ArgoCD found no such application or resource (HTTP 404).');
      if (status === 429) throw new ArgoError('ArgoCD rate limited the request (HTTP 429).');
      if (status >= 500) throw new ArgoError('ArgoCD had a server error (HTTP ' + status + '). Try again later.');

      let text: string;
      try {
        text = await readCapped(response, maxBytes);
      } catch (error) {
        if (error instanceof ArgoError) throw error;
        throw new ArgoError(controller.signal.aborted ? timedOut : 'Could not read the ArgoCD response.');
      }

      if (status < 200 || status >= 300) {
        // A 400 explains itself (for example "rollback cannot be initiated when auto-sync is enabled").
        let message = '';
        try {
          const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
          const found = typeof parsed.message === 'string' ? parsed.message : parsed.error;
          if (typeof found === 'string') message = found;
        } catch { /* not JSON */ }
        const head = 'ArgoCD rejected the request (HTTP ' + status + ').';
        if (!message) throw new ArgoError(head);
        throw new ArgoError(head + NL + asUntrustedData('argocd error', capSize(redact(message), 1000)));
      }

      if (!text) return {} as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new ArgoError('ArgoCD returned a response that is not JSON.');
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof ArgoError ? error.message : 'The ArgoCD request failed.');
}

function printable(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 32 || (code >= 127 && code <= 159) ||
        code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

const LOWER_ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Kubernetes object names (RFC 1123 subdomain): lowercase alphanumerics, '-' and '.', alphanumeric at both ends. */
export function isDnsSubdomain(value: string): boolean {
  if (value.length < 1 || value.length > 253) return false;
  if (!LOWER_ALNUM.includes(value[0]!) || !LOWER_ALNUM.includes(value[value.length - 1]!)) return false;
  for (const char of value) if (!LOWER_ALNUM.includes(char) && char !== '-' && char !== '.') return false;
  return true;
}

/** Kubernetes namespaces (RFC 1123 label): as above without '.', at most 63. */
export function isDnsLabel(value: string): boolean {
  return value.length <= 63 && !value.includes('.') && isDnsSubdomain(value);
}

const REVISION_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/+-';

/** A Git SHA, branch or tag, or a Helm chart version. Nothing that could start an option or a path walk. */
function isRevision(value: string): boolean {
  if (value.startsWith('-') || value.startsWith('/') || value.includes('..')) return false;
  for (const char of value) if (!REVISION_CHARS.includes(char)) return false;
  return true;
}

function str(value: unknown, max = 300): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

const appName = z.string().min(1).max(253).refine(isDnsSubdomain);
const appNamespace = z.string().min(1).max(63).refine(isDnsLabel).optional();

const listSchema = z.object({
  project: z.string().min(1).max(253).refine(isDnsSubdomain).optional(),
  selector: z.string().min(1).max(200).refine(printable).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
const appSchema = z.object({ name: appName, app_namespace: appNamespace });
const historySchema = z.object({
  name: appName,
  app_namespace: appNamespace,
  limit: z.number().int().min(1).max(50).default(10),
});
const syncSchema = z.object({
  name: appName,
  app_namespace: appNamespace,
  revision: z.string().min(1).max(200).refine(isRevision).optional(),
});
const rollbackSchema = z.object({
  name: appName,
  app_namespace: appNamespace,
  id: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

const NAME_RULE = 'name is a Kubernetes object name (lowercase letters, digits, - and ., at most 253)';
const NS_RULE = 'app_namespace a namespace (at most 63, no dots)';

interface Source { repoURL?: unknown; path?: unknown; chart?: unknown; targetRevision?: unknown }
interface Application {
  metadata?: { name?: unknown; namespace?: unknown };
  spec?: {
    project?: unknown;
    source?: Source;
    sources?: unknown;
    destination?: { server?: unknown; name?: unknown; namespace?: unknown };
    syncPolicy?: { automated?: unknown };
  };
  status?: {
    sync?: { status?: unknown; revision?: unknown };
    health?: { status?: unknown; message?: unknown };
    operationState?: {
      phase?: unknown; message?: unknown; startedAt?: unknown; finishedAt?: unknown;
      syncResult?: { revision?: unknown };
    };
    conditions?: unknown;
    resources?: unknown;
    history?: unknown;
  };
}

function firstSource(app: Application): Source {
  if (app.spec?.source && typeof app.spec.source === 'object') return app.spec.source;
  const list = app.spec?.sources;
  if (Array.isArray(list) && list[0] && typeof list[0] === 'object') return list[0] as Source;
  return {};
}

function summarise(app: Application): Record<string, unknown> {
  const source = firstSource(app);
  const sources = app.spec?.sources;
  return {
    name: str(app.metadata?.name, 253),
    namespace: str(app.metadata?.namespace, 63),
    project: str(app.spec?.project, 253),
    repo: str(source.repoURL, 300),
    path: str(source.path, 300),
    chart: str(source.chart, 200),
    targetRevision: str(source.targetRevision, 200),
    ...(Array.isArray(sources) && sources.length > 1 ? { sourceCount: sources.length } : {}),
    destination: {
      server: str(app.spec?.destination?.server, 300),
      name: str(app.spec?.destination?.name, 253),
      namespace: str(app.spec?.destination?.namespace, 63),
    },
    sync: str(app.status?.sync?.status, 20),
    revision: str(app.status?.sync?.revision, 64),
    health: str(app.status?.health?.status, 20),
    autoSync: Boolean(app.spec?.syncPolicy?.automated),
    operation: str(app.status?.operationState?.phase, 20),
  };
}

const IGNORED_ROOT = new Set(['status']);
const IGNORED_METADATA = new Set([
  'managedFields', 'resourceVersion', 'generation', 'uid', 'creationTimestamp', 'selfLink',
]);

/**
 * Where two manifests differ, as paths only. Values are never returned: a
 * manifest can hold a secret, and the paths say what drifted without it.
 */
export function diffPaths(target: unknown, live: unknown, path = '', out: string[] = [], depth = 0): string[] {
  if (out.length >= MAX_PATHS || target === live) return out;
  const bothObjects = target !== null && live !== null && typeof target === 'object' && typeof live === 'object' &&
    Array.isArray(target) === Array.isArray(live);
  if (!bothObjects || depth >= MAX_DIFF_DEPTH) {
    out.push(path || '(whole object)');
    return out;
  }
  if (Array.isArray(target)) {
    const other = live as unknown[];
    for (let i = 0; i < Math.max(target.length, other.length); i++) {
      diffPaths(target[i], other[i], path + '[' + i + ']', out, depth + 1);
    }
    return out;
  }
  const a = target as Record<string, unknown>;
  const b = live as Record<string, unknown>;
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    if (depth === 0 && IGNORED_ROOT.has(key)) continue;
    if (path === 'metadata' && IGNORED_METADATA.has(key)) continue;
    if (path === 'metadata.annotations' && key === 'kubectl.kubernetes.io/last-applied-configuration') continue;
    diffPaths(a[key], b[key], path ? path + '.' + key.slice(0, 100) : key.slice(0, 100), out, depth + 1);
  }
  return out;
}

function parseState(value: unknown): unknown {
  if (typeof value !== 'string' || value === '' || value === 'null') return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

interface ManagedResource {
  group?: unknown; kind?: unknown; namespace?: unknown; name?: unknown;
  targetState?: unknown; liveState?: unknown; normalizedLiveState?: unknown; predictedLiveState?: unknown;
  modified?: unknown;
}

function appPath(name: string, suffix = ''): string {
  return '/api/v1/applications/' + encodeURIComponent(name) + suffix;
}

export function registerArgoTools(server: McpServer, api: ArgoApi): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const tool = (
    name: string,
    title: string,
    description: string,
    shape: Record<string, unknown>,
    handler: (raw: never) => Promise<ToolResult>,
  ): void => {
    const risk = TOOL_RISKS[name]!;
    registerTool(name, {
      title,
      description: riskLabel(risk) + description,
      inputSchema: shape,
      annotations: { ...riskAnnotations(risk) },
    }, handler);
  };

  tool(
    'argocd_list_apps',
    'List ArgoCD applications',
    'List applications with sync and health status, optionally by project or label selector (default 50, max 200).',
    listSchema.shape,
    async (raw) => {
      const parsed = listSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid filter: project is a Kubernetes object name, selector 1-200 printable characters, limit 1-200.');
      const { project, selector, limit } = parsed.data;
      try {
        const res = await api<{ items?: unknown }>('GET', '/api/v1/applications', { projects: project, selector });
        const items = (Array.isArray(res.items) ? res.items : []) as Application[];
        return dataResult('argocd applications', {
          total: items.length,
          ...(items.length > limit ? { shown: limit } : {}),
          apps: items.slice(0, limit).map(summarise),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'argocd_app_status',
    'ArgoCD application status',
    'One application: sync and health, the last operation, conditions, and the resources that are out of sync or unhealthy.',
    appSchema.shape,
    async (raw) => {
      const parsed = appSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid application: ' + NAME_RULE + ', ' + NS_RULE + '.');
      const { name, app_namespace } = parsed.data;
      try {
        const app = await api<Application>('GET', appPath(name), { appNamespace: app_namespace });
        const op = app.status?.operationState;
        const conditions = Array.isArray(app.status?.conditions) ? app.status!.conditions as Array<Record<string, unknown>> : [];
        const resources = Array.isArray(app.status?.resources) ? app.status!.resources as Array<Record<string, unknown>> : [];
        const problems = resources.filter((r) => {
          const health = (r.health as { status?: unknown } | undefined)?.status;
          return (r.status !== undefined && r.status !== 'Synced') ||
            (health !== undefined && health !== 'Healthy');
        });
        return dataResult('argocd application status', {
          ...summarise(app),
          healthMessage: str(app.status?.health?.message, 300),
          lastOperation: op ? {
            phase: str(op.phase, 20),
            message: str(op.message, 500),
            startedAt: str(op.startedAt, 40),
            finishedAt: str(op.finishedAt, 40),
            revision: str(op.syncResult?.revision, 64),
          } : undefined,
          conditions: conditions.slice(0, 10).map((c) => ({ type: str(c.type, 60), message: str(c.message, 300) })),
          resourceCount: resources.length,
          problemResources: problems.slice(0, MAX_RESOURCES).map((r) => ({
            kind: str(r.kind, 100),
            namespace: str(r.namespace, 63),
            name: str(r.name, 253),
            sync: str(r.status, 20),
            health: str((r.health as { status?: unknown } | undefined)?.status, 20),
            healthMessage: str((r.health as { message?: unknown } | undefined)?.message, 300),
            requiresPruning: r.requiresPruning === true ? true : undefined,
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'argocd_app_diff',
    'ArgoCD application drift',
    'The managed resources that differ from Git: missing (in Git, not live), extra (live, not in Git; a prune would delete them) ' +
      'or modified, with the field paths that differ. Values are never shown.',
    appSchema.shape,
    async (raw) => {
      const parsed = appSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid application: ' + NAME_RULE + ', ' + NS_RULE + '.');
      const { name, app_namespace } = parsed.data;
      try {
        const res = await api<{ items?: unknown }>('GET', appPath(name, '/managed-resources'), { appNamespace: app_namespace });
        const items = (Array.isArray(res.items) ? res.items : []) as ManagedResource[];
        const drifted: Array<Record<string, unknown>> = [];
        for (const item of items) {
          const target = parseState(item.predictedLiveState) ?? parseState(item.targetState);
          const live = parseState(item.normalizedLiveState) ?? parseState(item.liveState);
          let change: 'missing' | 'extra' | 'modified' | undefined;
          if (target !== undefined && live === undefined) change = 'missing';
          else if (target === undefined && live !== undefined) change = 'extra';
          else if (item.modified === true || (target !== undefined && diffPaths(target, live).length > 0)) change = 'modified';
          if (!change) continue;
          drifted.push({
            kind: str(item.kind, 100),
            group: str(item.group, 253) || undefined,
            namespace: str(item.namespace, 63) || undefined,
            name: str(item.name, 253),
            change,
            ...(change === 'modified' ? { changedPaths: target !== undefined ? diffPaths(target, live) : [] } : {}),
          });
        }
        return dataResult('argocd application drift', {
          managedResources: items.length,
          outOfSync: drifted.length,
          ...(drifted.length > MAX_RESOURCES ? { shown: MAX_RESOURCES } : {}),
          resources: drifted.slice(0, MAX_RESOURCES),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'argocd_app_history',
    'ArgoCD deployment history',
    'Past deployments of one application, newest first (default 10, max 50). The id is what argocd_rollback takes.',
    historySchema.shape,
    async (raw) => {
      const parsed = historySchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid history request: ' + NAME_RULE + ', ' + NS_RULE + ', limit 1-50.');
      const { name, app_namespace, limit } = parsed.data;
      try {
        const app = await api<Application>('GET', appPath(name), { appNamespace: app_namespace });
        const history = (Array.isArray(app.status?.history) ? app.status!.history : []) as Array<Record<string, unknown>>;
        // ArgoCD keeps history oldest first. Who started a deploy is left out: it is often an email address.
        const entries = [...history].reverse().slice(0, limit).map((h) => {
          const source = (h.source && typeof h.source === 'object' ? h.source : {}) as Source;
          const revisions = Array.isArray(h.revisions) ? h.revisions.filter((r): r is string => typeof r === 'string') : [];
          return {
            id: typeof h.id === 'number' ? h.id : undefined,
            revision: str(h.revision, 64) ?? (revisions[0] ? revisions[0].slice(0, 64) : undefined),
            deployedAt: str(h.deployedAt, 40),
            deployStartedAt: str(h.deployStartedAt, 40),
            targetRevision: str(source.targetRevision, 200),
            automated: (h.initiatedBy as { automated?: unknown } | undefined)?.automated === true,
          };
        });
        return dataResult('argocd deployment history', { name, total: history.length, deployments: entries });
      } catch (error) {
        return failure(error);
      }
    },
  );

  const sync = (prune: boolean) => async (raw: never): Promise<ToolResult> => {
    const parsed = syncSchema.safeParse(raw);
    if (!parsed.success) {
      return errorResult('Invalid sync: ' + NAME_RULE + ', ' + NS_RULE + ', revision a Git SHA, branch or tag, or a chart version (letters, digits, . _ / + -).');
    }
    const { name, app_namespace, revision } = parsed.data;
    try {
      const app = await api<Application>('POST', appPath(name, '/sync'), {}, {
        name,
        ...(revision ? { revision } : {}),
        ...(app_namespace ? { appNamespace: app_namespace } : {}),
        prune,
        dryRun: false,
      });
      return dataResult('argocd sync started', {
        name: str(app.metadata?.name, 253) ?? name,
        revision: revision ?? 'the target revision in the application',
        prune,
        sync: str(app.status?.sync?.status, 20),
        note: 'The sync runs in ArgoCD; check argocd_app_status for the result.',
      });
    } catch (error) {
      return failure(error);
    }
  };

  tool(
    'argocd_sync',
    'Sync an ArgoCD application',
    'Sync an application to its target revision, or to the revision given. Never prunes: resources no longer in Git stay. Requires approval.',
    syncSchema.shape,
    sync(false),
  );

  tool(
    'argocd_sync_prune',
    'Sync an ArgoCD application and prune',
    'Sync like argocd_sync, and DELETE every live resource the application manages that is no longer in Git. Requires approval.',
    syncSchema.shape,
    sync(true),
  );

  tool(
    'argocd_rollback',
    'Roll back an ArgoCD application',
    'Redeploy an earlier revision by its history id (from argocd_app_history). Does not prune. ArgoCD refuses while auto-sync is on. Requires approval.',
    rollbackSchema.shape,
    async (raw) => {
      const parsed = rollbackSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid rollback: ' + NAME_RULE + ', ' + NS_RULE + ', id a history id (an integer from 0).');
      const { name, app_namespace, id } = parsed.data;
      try {
        await api<Application>('POST', appPath(name, '/rollback'), {}, {
          name,
          id,
          ...(app_namespace ? { appNamespace: app_namespace } : {}),
          prune: false,
          dryRun: false,
        });
        return dataResult('argocd rollback started', {
          name,
          historyId: id,
          note: 'The rollback runs in ArgoCD; check argocd_app_status for the result.',
        });
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const api = createArgoApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerArgoTools(server, api);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // Only our own startup messages; they name variables, never their values.
    const message = error instanceof Error && error.message.startsWith('ARGOCD_SERVER') ? error.message : 'ArgoCD startup failed.';
    process.stderr.write(SERVER_NAME + ' failed to start: ' + message + NL);
    process.exit(1);
  });
}
