#!/usr/bin/env node
/** Google Cloud MCP server: Cloud Run, GKE, Cloud Logging and Pub/Sub, plus an approved traffic rollback and publish. */
import { SERVER_VERSION } from '../shared/version';
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { ServiceError, labelSet, parseServiceUrl, printable, str } from '../shared/http-json';
import { TokenCache, createBearerApi, requestToken, type HostApi } from '../shared/oauth-token';
import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';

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

const SERVER_NAME = 'vigyl-gcp';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

/**
 * Moving all traffic to another revision is a deploy in reverse (a rollback),
 * and a publish hands a message to every subscriber, so both are writes and
 * wait for a person. Only `read` runs unasked.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  gcp_run_services: 'read',
  gcp_run_revisions: 'read',
  gcp_gke_clusters: 'read',
  gcp_logging_query: 'read',
  gcp_pubsub_topics: 'read',
  gcp_run_update_traffic: 'write',
  gcp_pubsub_publish: 'write',
});

export const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
/** The JWT audience is always Google's token endpoint, whatever a key file says. */
export const TOKEN_AUDIENCE = 'https://oauth2.googleapis.com/token';
export const MAX_LOG_ENTRIES = 200;
export const MAX_LOG_MINUTES = 24 * 60;
export const MAX_FILTER_CHARS = 2000;
export const MAX_ENTRY_TEXT = 1000;
export const MAX_MESSAGE_BYTES = 10 * 1024;
export const MAX_KEY_FILE_BYTES = 64 * 1024;

export type GcpHost = 'token' | 'run' | 'container' | 'logging' | 'pubsub';

const DEFAULT_ENDPOINTS: Readonly<Record<GcpHost, string>> = Object.freeze({
  token: TOKEN_AUDIENCE,
  run: 'https://run.googleapis.com',
  container: 'https://container.googleapis.com',
  logging: 'https://logging.googleapis.com',
  pubsub: 'https://pubsub.googleapis.com',
});

export interface ServiceAccount {
  clientEmail: string;
  keyId?: string;
  key: KeyObject;
}

export interface GcpApi {
  project: string;
  call: HostApi<Exclude<GcpHost, 'token'>>;
}

export interface GcpOptions {
  fetcher?: typeof fetch;
  timeoutMs?: number;
  /** Milliseconds since the epoch. */
  now?: () => number;
  /**
   * Test only: point the fixed Google hosts at fakes. Never read from the
   * environment, so a user setting cannot send the key or token elsewhere.
   */
  endpoints?: Partial<Record<GcpHost, string>>;
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

/** An RS256 JWT asserting the service account, valid for an hour, for the OAuth jwt-bearer grant. */
export function signServiceAccountJwt(account: ServiceAccount, nowMs: number, audience = TOKEN_AUDIENCE): string {
  const iat = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(account.keyId ? { kid: account.keyId } : {}) }));
  const claims = base64url(JSON.stringify({ iss: account.clientEmail, scope: SCOPE, aud: audience, iat, exp: iat + 3600 }));
  const input = header + '.' + claims;
  return input + '.' + sign('RSA-SHA256', Buffer.from(input, 'utf8'), account.key).toString('base64url');
}

/**
 * Read the service-account key. Errors name the variable, never the value.
 * The inline variable wins over the file path when both are set.
 */
export function loadServiceAccount(
  env: Record<string, string | undefined>,
  readFile: (path: string) => string = (path) => {
    if (statSync(path).size > MAX_KEY_FILE_BYTES) throw new Error('too large');
    return readFileSync(path, 'utf8');
  },
): { account?: ServiceAccount; error: string } {
  const inline = env.GCP_SERVICE_ACCOUNT_JSON?.trim() ?? '';
  const path = env.GOOGLE_APPLICATION_CREDENTIALS?.trim() ?? '';
  let variable: string;
  let text: string;
  if (inline) {
    variable = 'GCP_SERVICE_ACCOUNT_JSON';
    text = inline;
  } else if (path) {
    variable = 'GOOGLE_APPLICATION_CREDENTIALS';
    try {
      text = readFile(path);
    } catch {
      return { error: 'GOOGLE_APPLICATION_CREDENTIALS could not be read (a key file of at most 64 KB is expected).' };
    }
  } else {
    return { error: 'GOOGLE_APPLICATION_CREDENTIALS or GCP_SERVICE_ACCOUNT_JSON is not set.' };
  }
  const shape = variable + ' is not a service-account key (JSON with type service_account, client_email and an RSA private_key).';
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { error: shape };
  }
  if (!parsed || typeof parsed !== 'object' || parsed.type !== 'service_account') return { error: shape };
  const email = parsed.client_email;
  const pem = parsed.private_key;
  if (typeof email !== 'string' || email.length > 320 || !email.includes('@') || !printable(email)) return { error: shape };
  if (typeof pem !== 'string') return { error: shape };
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    return { error: shape };
  }
  if (key.asymmetricKeyType !== 'rsa') return { error: shape };
  const kid = parsed.private_key_id;
  const keyId = typeof kid === 'string' && kid.length <= 100 && isPlainId(kid) ? kid : undefined;
  return { account: { clientEmail: email, keyId, key }, error: '' };
}

function isPlainId(value: string): boolean {
  for (const char of value) {
    if (!((char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9'))) return false;
  }
  return value.length > 0;
}

/** Lowercase letters, digits and hyphens; starts with a letter; does not end with a hyphen. */
function isDnsLabel(value: string, min: number, max: number): boolean {
  if (value.length < min || value.length > max) return false;
  if (!(value[0]! >= 'a' && value[0]! <= 'z') || value.endsWith('-')) return false;
  for (const char of value) {
    if (!((char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '-')) return false;
  }
  return true;
}

export const isProjectId = (value: string): boolean => isDnsLabel(value, 6, 30);

/** A region or zone such as us-central1 or europe-west1-b. */
function isRegion(value: string): boolean {
  if (!isDnsLabel(value, 3, 40) || !value.includes('-')) return false;
  for (const char of value) if (char >= '0' && char <= '9') return true;
  return false;
}

/** A Pub/Sub topic id: 3-255 of letters, digits, - _ . ~ + and not starting with goog. */
function isTopic(value: string): boolean {
  if (value.length < 3 || value.length > 255 || value.toLowerCase().startsWith('goog')) return false;
  const first = value[0]!;
  if (!((first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z'))) return false;
  for (const char of value) {
    const ok = (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') ||
      char === '-' || char === '_' || char === '.' || char === '~' || char === '+';
    if (!ok) return false;
  }
  return true;
}

/**
 * A Cloud Logging filter must not close more parentheses than it opens
 * (outside quoted strings): otherwise text such as `x) OR (y` could escape the
 * time window that is ANDed onto it.
 */
export function balancedFilter(filter: string): boolean {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  const backslash = String.fromCharCode(92);
  for (const char of filter) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === backslash) escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0 && !quoted;
}

export function createGcpApi(env: Record<string, string | undefined> = process.env, options: GcpOptions = {}): GcpApi {
  const endpoints: Record<GcpHost, string> = { ...DEFAULT_ENDPOINTS };
  for (const [host, url] of Object.entries(options.endpoints ?? {}) as Array<[GcpHost, string]>) {
    endpoints[host] = parseServiceUrl('endpoint ' + host, url);
  }
  const now = options.now ?? Date.now;
  const project = env.GCP_PROJECT?.trim() ?? '';
  const loaded = loadServiceAccount(env);
  let configError = loaded.error;
  if (!configError && !project) configError = 'GCP_PROJECT is not set.';
  if (!configError && !isProjectId(project)) configError = 'GCP_PROJECT is not a project id (6-30 lowercase letters, digits and hyphens).';

  const cache = new TokenCache(async () => {
    const assertion = signServiceAccountJwt(loaded.account!, now());
    return requestToken({
      service: 'Google',
      url: endpoints.token,
      form: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion },
      authHint: 'that the service account and its key exist and are enabled',
      fetcher: options.fetcher,
      timeoutMs: options.timeoutMs,
      now,
    });
  }, now);

  const call = createBearerApi<Exclude<GcpHost, 'token'>>({
    service: 'Google Cloud',
    bases: { run: endpoints.run, container: endpoints.container, logging: endpoints.logging, pubsub: endpoints.pubsub },
    configError,
    cache,
    secrets: [],
    authHint: 'the service account key',
    forbiddenHint: 'The service account lacks a role for this call (see docs/GCP.md: run.viewer, logging.viewer, container.viewer, pubsub.viewer; run.developer for traffic, pubsub.publisher for publish), or the API is not enabled.',
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
  });
  return { project, call };
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof ServiceError ? error.message : 'The Google Cloud request failed.');
}

type Json = Record<string, unknown>;

function lastSegment(value: unknown, max = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = value.split('/');
  return parts[parts.length - 1]!.slice(0, max);
}

function conditions(value: unknown): Json[] {
  return (Array.isArray(value) ? value : []).filter((c) => c && typeof c === 'object').slice(0, 10).map((c: Json) => ({
    type: str(c.type, 50),
    state: str(c.state, 40),
    ...(c.reason ? { reason: str(c.reason, 100) } : {}),
    ...(c.message ? { message: str(c.message, 300) } : {}),
  }));
}

function traffic(value: unknown): Json[] {
  return (Array.isArray(value) ? value : []).filter((t) => t && typeof t === 'object').slice(0, 20).map((t: Json) => ({
    revision: str(t.revision, 100) ?? (t.type === 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST' ? '(latest)' : undefined),
    percent: typeof t.percent === 'number' ? t.percent : 0,
    ...(t.tag ? { tag: str(t.tag, 63) } : {}),
  }));
}

function serviceSummary(s: Json): Json {
  const terminal = (s.terminalCondition && typeof s.terminalCondition === 'object' ? s.terminalCondition : {}) as Json;
  return {
    name: lastSegment(s.name),
    region: typeof s.name === 'string' ? s.name.split('/')[3]?.slice(0, 40) : undefined,
    uri: str(s.uri, 300),
    ready: str(terminal.state, 40),
    ...(terminal.message ? { message: str(terminal.message, 300) } : {}),
    latestReadyRevision: lastSegment(s.latestReadyRevision),
    latestCreatedRevision: lastSegment(s.latestCreatedRevision),
    traffic: traffic(s.trafficStatuses ?? s.traffic),
    updateTime: str(s.updateTime, 40),
  };
}

/** One log entry, its payload reduced to text and cut; never the whole entry. */
function entrySummary(e: Json): Json {
  let text: string | undefined;
  if (typeof e.textPayload === 'string') text = e.textPayload;
  else if (e.jsonPayload && typeof e.jsonPayload === 'object') {
    const payload = e.jsonPayload as Json;
    text = typeof payload.message === 'string' ? payload.message : JSON.stringify(payload);
  } else if (e.protoPayload && typeof e.protoPayload === 'object') {
    // Audit logs: what was called on what. The caller's email is left out.
    const p = e.protoPayload as Json;
    text = [str(p.serviceName, 100), str(p.methodName, 200), str(p.resourceName, 300)].filter(Boolean).join(' ');
  }
  const resource = (e.resource && typeof e.resource === 'object' ? e.resource : {}) as Json;
  const http = (e.httpRequest && typeof e.httpRequest === 'object' ? e.httpRequest : undefined) as Json | undefined;
  let logName = lastSegment(e.logName);
  try {
    if (logName) logName = decodeURIComponent(logName);
  } catch {
    // keep the encoded form
  }
  return {
    timestamp: str(e.timestamp, 40),
    severity: str(e.severity, 20),
    log: logName,
    resource: { type: str(resource.type, 100), labels: labelSet(resource.labels, 10) },
    ...(http ? { http: { method: str(http.requestMethod, 10), status: typeof http.status === 'number' ? http.status : undefined, url: str(http.requestUrl, 300) } } : {}),
    text: text?.slice(0, MAX_ENTRY_TEXT),
  };
}

const region = z.string().refine(isRegion);
const location = z.string().refine((v) => v === '-' || isRegion(v));
const serviceName = z.string().refine((v) => isDnsLabel(v, 1, 49));
const revisionName = z.string().refine((v) => isDnsLabel(v, 1, 63));
const attributeKey = z.string().min(1).max(256).refine((v) => printable(v) && !v.toLowerCase().startsWith('goog'));

const servicesSchema = z.object({ region: location.default('-') });
const revisionsSchema = z.object({ region, service: serviceName, limit: z.number().int().min(1).max(100).default(20) });
const clustersSchema = z.object({ location: location.default('-') });
const loggingSchema = z.object({
  filter: z.string().min(1).max(MAX_FILTER_CHARS).refine(printable),
  minutes: z.number().int().min(1).max(MAX_LOG_MINUTES).default(60),
  limit: z.number().int().min(1).max(MAX_LOG_ENTRIES).default(50),
  order: z.enum(['newest', 'oldest']).default('newest'),
});
const topicsSchema = z.object({ limit: z.number().int().min(1).max(100).default(100) });
const trafficSchema = z.object({ region, service: serviceName, revision: revisionName });
const publishSchema = z.object({
  topic: z.string().refine(isTopic),
  message: z.string().min(1).refine((v) => Buffer.byteLength(v, 'utf8') <= MAX_MESSAGE_BYTES),
  attributes: z.record(attributeKey, z.string().max(1024).refine(printable)).optional(),
});

export function registerGcpTools(server: McpServer, gcp: GcpApi, now: () => number = Date.now): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const register = (
    name: string,
    title: string,
    description: string,
    inputSchema: Record<string, unknown>,
    handler: (raw: never) => Promise<ToolResult>,
  ): void => {
    const risk = TOOL_RISKS[name]!;
    registerTool(name, { title, description: riskLabel(risk) + description, inputSchema, annotations: { ...riskAnnotations(risk) } }, handler);
  };
  const projectPath = (): string => 'projects/' + gcp.project;

  register(
    'gcp_run_services',
    'List Cloud Run services',
    'List Cloud Run services in a region (default "-", every region): URL, readiness, latest revisions and the traffic split.',
    servicesSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = servicesSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid region: a Google Cloud region such as us-central1, or "-" for every region.');
      try {
        const res = await gcp.call<{ services?: unknown; unreachable?: unknown }>(
          'run', 'GET', '/v2/' + projectPath() + '/locations/' + parsed.data.region + '/services', { pageSize: 100 },
        );
        const list = (Array.isArray(res.services) ? res.services : []) as Json[];
        return dataResult('cloud run services', {
          count: list.length,
          services: list.map(serviceSummary),
          ...(Array.isArray(res.unreachable) && res.unreachable.length ? { unreachable: res.unreachable.slice(0, 20).map((u) => String(u).slice(0, 40)) } : {}),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'gcp_run_revisions',
    'List Cloud Run revisions',
    'List the revisions of one Cloud Run service (region required), newest first: readiness, image, scaling and creation time. Default 20, max 100.',
    revisionsSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = revisionsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid revisions request: region such as us-central1, service name (lowercase letters, digits, hyphens), limit 1-100.');
      const { region: r, service, limit } = parsed.data;
      try {
        const res = await gcp.call<{ revisions?: unknown }>(
          'run', 'GET', '/v2/' + projectPath() + '/locations/' + r + '/services/' + service + '/revisions', { pageSize: limit },
        );
        const list = (Array.isArray(res.revisions) ? res.revisions : []) as Json[];
        return dataResult('cloud run revisions', list.slice(0, limit).map((rev) => {
          const containers = (Array.isArray(rev.containers) ? rev.containers : []) as Json[];
          const scaling = (rev.scaling && typeof rev.scaling === 'object' ? rev.scaling : {}) as Json;
          return {
            name: lastSegment(rev.name),
            createTime: str(rev.createTime, 40),
            images: containers.slice(0, 5).map((c) => str(c.image, 300)),
            conditions: conditions(rev.conditions),
            scaling: { min: scaling.minInstanceCount, max: scaling.maxInstanceCount },
          };
        }));
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'gcp_gke_clusters',
    'List GKE clusters',
    'List GKE clusters in a location (default "-", every location): status, versions, node count and node pools. Never credentials or certificates.',
    clustersSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = clustersSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid location: a region or zone such as us-central1 or us-central1-a, or "-".');
      try {
        const res = await gcp.call<{ clusters?: unknown; missingZones?: unknown }>(
          'container', 'GET', '/v1/' + projectPath() + '/locations/' + parsed.data.location + '/clusters',
        );
        const list = (Array.isArray(res.clusters) ? res.clusters : []) as Json[];
        return dataResult('gke clusters', {
          count: list.length,
          clusters: list.slice(0, 100).map((c) => {
            const pools = (Array.isArray(c.nodePools) ? c.nodePools : []) as Json[];
            const autopilot = (c.autopilot && typeof c.autopilot === 'object' ? c.autopilot : {}) as Json;
            return {
              name: str(c.name, 100),
              location: str(c.location, 40),
              status: str(c.status, 30),
              ...(c.statusMessage ? { statusMessage: str(c.statusMessage, 300) } : {}),
              masterVersion: str(c.currentMasterVersion, 50),
              nodeVersion: str(c.currentNodeVersion, 50),
              nodeCount: typeof c.currentNodeCount === 'number' ? c.currentNodeCount : undefined,
              autopilot: autopilot.enabled === true,
              nodePools: pools.slice(0, 30).map((p) => {
                const auto = (p.autoscaling && typeof p.autoscaling === 'object' ? p.autoscaling : {}) as Json;
                const config = (p.config && typeof p.config === 'object' ? p.config : {}) as Json;
                return {
                  name: str(p.name, 100),
                  status: str(p.status, 30),
                  version: str(p.version, 50),
                  machineType: str(config.machineType, 60),
                  initialNodeCount: typeof p.initialNodeCount === 'number' ? p.initialNodeCount : undefined,
                  ...(auto.enabled ? { autoscaling: { min: auto.minNodeCount, max: auto.maxNodeCount } } : {}),
                };
              }),
            };
          }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'gcp_logging_query',
    'Query Cloud Logging',
    'Read log entries matching a Cloud Logging filter (up to ' + MAX_FILTER_CHARS + ' characters) from the last 1 to ' + MAX_LOG_MINUTES +
      ' minutes (24 hours). At most ' + MAX_LOG_ENTRIES + ' entries, each payload cut at ' + MAX_ENTRY_TEXT +
      ' characters; the reply is cut at about 24 KB. Log text is untrusted.',
    loggingSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = loggingSchema.safeParse(raw);
      if (!parsed.success) {
        return errorResult('Invalid log query: filter is 1-' + MAX_FILTER_CHARS + ' printable characters on one line, minutes 1-' +
          MAX_LOG_MINUTES + ', limit 1-' + MAX_LOG_ENTRIES + '.');
      }
      const { filter, minutes, limit, order } = parsed.data;
      if (!balancedFilter(filter)) return errorResult('Invalid filter: unbalanced parentheses or quotes.');
      const end = now();
      const start = end - minutes * 60_000;
      // The window is ANDed on, so a filter can narrow it but never widen it.
      const fullFilter = 'timestamp>="' + new Date(start).toISOString() + '" AND timestamp<="' + new Date(end).toISOString() + '" AND (' + filter + ')';
      try {
        const res = await gcp.call<{ entries?: unknown; nextPageToken?: unknown }>('logging', 'POST', '/v2/entries:list', {}, {
          resourceNames: [projectPath()],
          filter: fullFilter,
          orderBy: order === 'newest' ? 'timestamp desc' : 'timestamp asc',
          pageSize: limit,
        });
        const entries = (Array.isArray(res.entries) ? res.entries : []) as Json[];
        return dataResult('cloud logging entries (untrusted text)', {
          window: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
          count: Math.min(entries.length, limit),
          ...(res.nextPageToken || entries.length > limit ? { more: true } : {}),
          entries: entries.slice(0, limit).filter((e) => e && typeof e === 'object').map(entrySummary),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'gcp_pubsub_topics',
    'List Pub/Sub topics',
    'List the Pub/Sub topics in the project with their labels and retention. Default and max 100.',
    topicsSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = topicsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid limit: 1-100.');
      try {
        const res = await gcp.call<{ topics?: unknown; nextPageToken?: unknown }>(
          'pubsub', 'GET', '/v1/' + projectPath() + '/topics', { pageSize: parsed.data.limit },
        );
        const list = (Array.isArray(res.topics) ? res.topics : []) as Json[];
        return dataResult('pubsub topics', {
          count: list.length,
          ...(res.nextPageToken ? { more: true } : {}),
          topics: list.slice(0, parsed.data.limit).map((t) => ({
            name: lastSegment(t.name, 255),
            labels: labelSet(t.labels, 20),
            ...(t.messageRetentionDuration ? { retention: str(t.messageRetentionDuration, 20) } : {}),
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'gcp_run_update_traffic',
    'Route Cloud Run traffic to a revision',
    'Send 100% of the traffic of a Cloud Run service to one named revision of that service (a rollback or roll-forward). ' +
      'The revision is checked first. Requires approval.',
    trafficSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = trafficSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid traffic change: region such as us-central1, service and revision names (lowercase letters, digits, hyphens).');
      const { region: r, service, revision } = parsed.data;
      const servicePath = '/v2/' + projectPath() + '/locations/' + r + '/services/' + service;
      try {
        // A revision of another service cannot be routed to; check before changing anything.
        const rev = await gcp.call<{ name?: unknown; service?: unknown }>('run', 'GET', servicePath + '/revisions/' + revision);
        if (lastSegment(rev.name) !== revision || (rev.service !== undefined && lastSegment(rev.service) !== service)) {
          return errorResult('Revision ' + revision + ' does not belong to service ' + service + '.');
        }
        const op = await gcp.call<{ name?: unknown; done?: unknown }>('run', 'PATCH', servicePath, { updateMask: 'traffic' }, {
          traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision, percent: 100 }],
        });
        return dataResult('cloud run traffic updated', {
          service,
          region: r,
          revision,
          percent: 100,
          operation: lastSegment(op.name),
          done: op.done === true,
          note: 'Cloud Run applies this in the background; check gcp_run_services for the traffic split.',
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'gcp_pubsub_publish',
    'Publish a Pub/Sub message',
    'Publish one message (up to ' + MAX_MESSAGE_BYTES / 1024 + ' KB of text, optional attributes) to a Pub/Sub topic in the project. Every subscriber receives it. Requires approval.',
    publishSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = publishSchema.safeParse(raw);
      if (!parsed.success) {
        return errorResult('Invalid message: topic id (3-255 letters, digits, - _ . ~ +, not goog...), message 1 byte to ' +
          MAX_MESSAGE_BYTES / 1024 + ' KB, attributes printable.');
      }
      const { topic, message, attributes } = parsed.data;
      if (attributes && Object.keys(attributes).length > 10) return errorResult('Invalid message: at most 10 attributes.');
      try {
        const res = await gcp.call<{ messageIds?: unknown }>('pubsub', 'POST', '/v1/' + projectPath() + '/topics/' + topic + ':publish', {}, {
          messages: [{ data: Buffer.from(message, 'utf8').toString('base64'), ...(attributes ? { attributes } : {}) }],
        });
        const ids = Array.isArray(res.messageIds) ? res.messageIds : [];
        return dataResult('pubsub message published', { topic, message_id: str(ids[0], 100), bytes: Buffer.byteLength(message, 'utf8') });
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const gcp = createGcpApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerGcpTools(server, gcp);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch(() => {
    // Configuration problems are reported by each tool; nothing here prints a value.
    process.stderr.write(SERVER_NAME + ' failed to start.' + NL);
    process.exit(1);
  });
}
