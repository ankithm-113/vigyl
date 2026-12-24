#!/usr/bin/env node
/** Prometheus MCP server: PromQL instant and range queries, firing alerts, rules and targets. All read-only. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  ServiceError, basicAuth, createJsonClient, labelSet, parseServiceUrl, printable, str,
  type JsonApi,
} from '../shared/http-json';
import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';

export { MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_MS } from '../shared/http-json';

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

const SERVER_NAME = 'vigyl-prometheus';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

/** Every tool here only reads. */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  prom_query: 'read',
  prom_query_range: 'read',
  prom_alerts: 'read',
  prom_rules: 'read',
  prom_targets: 'read',
});

export const MAX_POINTS = 200;
export const MAX_SERIES = 50;
export const MAX_VECTOR = 100;
export const MAX_QUERY_LENGTH = 2000;
const DAY_SECONDS = 24 * 60 * 60;
export const MAX_RANGE_SECONDS = 7 * DAY_SECONDS;

/**
 * Build the request function. A bad PROMETHEUS_URL or conflicting credentials
 * throw here (the server refuses to start); an unset URL does not, so each
 * tool can say which variable is missing.
 */
export function createPrometheusApi(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
  timeoutMs?: number,
): JsonApi {
  const rawUrl = env.PROMETHEUS_URL?.trim() ?? '';
  const base = rawUrl ? parseServiceUrl('PROMETHEUS_URL', rawUrl) : '';
  const token = env.PROMETHEUS_BEARER_TOKEN?.trim() ?? '';
  const user = env.PROMETHEUS_USERNAME?.trim() ?? '';
  const password = env.PROMETHEUS_PASSWORD ?? '';

  if (token && (user || password)) {
    throw new Error('PROMETHEUS_BEARER_TOKEN and PROMETHEUS_USERNAME/PROMETHEUS_PASSWORD are both set; use one.');
  }
  if ((user && !password) || (!user && password)) {
    throw new Error('PROMETHEUS_USERNAME and PROMETHEUS_PASSWORD must be set together.');
  }

  const headers: Record<string, string> = {};
  const secrets: string[] = [];
  if (token) {
    headers.Authorization = 'Bearer ' + token;
    secrets.push(token);
  } else if (user) {
    const header = basicAuth(user, password);
    headers.Authorization = header;
    secrets.push(password, header.slice('Basic '.length));
  }

  return createJsonClient({
    service: 'Prometheus',
    base,
    missingBase: 'PROMETHEUS_URL is not set.',
    headers,
    secrets,
    authHint: 'PROMETHEUS_BEARER_TOKEN or PROMETHEUS_USERNAME and PROMETHEUS_PASSWORD',
    forbiddenHint: 'The credentials lack access to this API.',
    fetcher,
    timeoutMs,
  });
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof ServiceError ? error.message : 'The Prometheus request failed.');
}

const unixSeconds = z.number().min(0).max(4_102_444_800);
const promql = z.string().min(1).max(MAX_QUERY_LENGTH).refine(printable);

const querySchema = z.object({
  query: promql,
  time: unixSeconds.optional(),
});
const rangeSchema = z.object({
  query: promql,
  start: unixSeconds,
  end: unixSeconds,
  step: z.number().int().min(1).max(DAY_SECONDS).optional(),
});
const alertsSchema = z.object({
  include_pending: z.boolean().default(false),
  limit: z.number().int().min(1).max(200).default(50),
});
const rulesSchema = z.object({
  type: z.enum(['alert', 'record']).optional(),
  state: z.enum(['firing', 'pending', 'inactive']).optional(),
  limit: z.number().int().min(1).max(300).default(100),
});
const targetsSchema = z.object({
  limit: z.number().int().min(1).max(300).default(50),
});

/** The step that keeps a range query at MAX_POINTS points per series or fewer. */
export function rangeStep(start: number, end: number, requested?: number): number {
  const minimum = Math.max(1, Math.ceil((end - start) / (MAX_POINTS - 1)));
  return Math.max(minimum, requested ?? 0);
}

function iso(seconds: unknown): string | undefined {
  const n = typeof seconds === 'number' ? seconds : typeof seconds === 'string' ? Number(seconds) : NaN;
  return Number.isFinite(n) ? new Date(n * 1000).toISOString() : undefined;
}

/** Prometheus sends sample values as strings; keep NaN and the infinities as text. */
function sampleValue(value: unknown): number | string | null {
  if (typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : value.slice(0, 20);
}

function point(pair: unknown, histogram?: unknown): [string | undefined, number | string | null] {
  if (histogram !== undefined) {
    const time = Array.isArray(histogram) ? iso(histogram[0]) : undefined;
    return [time, 'native histogram'];
  }
  const p = Array.isArray(pair) ? pair : [];
  return [iso(p[0]), sampleValue(p[1])];
}

interface Sample { metric?: unknown; value?: unknown; values?: unknown; histogram?: unknown; histograms?: unknown }

/** Summarise a query result with the point caps: series, then points per series (the newest kept). */
function summarise(data: { resultType?: unknown; result?: unknown } | undefined): Record<string, unknown> {
  const type = data?.resultType;
  const result = data?.result;
  if (type === 'scalar' || type === 'string') {
    const [time, value] = point(result);
    return { resultType: type, time, value: type === 'string' && Array.isArray(result) ? str(result[1], 2000) : value };
  }
  const all = (Array.isArray(result) ? result : []) as Sample[];
  if (type === 'vector') {
    const shown = all.slice(0, MAX_VECTOR);
    return {
      resultType: 'vector',
      seriesCount: all.length,
      ...(all.length > shown.length ? { seriesShown: shown.length } : {}),
      samples: shown.map((s) => {
        const [time, value] = point(s.value, s.histogram);
        return { labels: labelSet(s.metric), time, value };
      }),
    };
  }
  if (type === 'matrix') {
    const series = all.slice(0, MAX_SERIES);
    const perSeries = Math.max(1, Math.floor(MAX_POINTS / Math.max(1, series.length)));
    return {
      resultType: 'matrix',
      seriesCount: all.length,
      ...(all.length > series.length ? { seriesShown: series.length } : {}),
      series: series.map((s) => {
        const values = Array.isArray(s.values) ? s.values : [];
        const histograms = Array.isArray(s.histograms) ? s.histograms : [];
        const points = values.length > 0 ? values.map((v) => point(v)) : histograms.map((h) => point(undefined, h));
        return { labels: labelSet(s.metric), pointCount: points.length, points: points.slice(-perSeries) };
      }),
    };
  }
  return { resultType: str(type, 20) ?? 'unknown' };
}

type PromResponse<T> = { status?: unknown; data?: T; warnings?: unknown };

function warnings(res: PromResponse<unknown>): { warnings?: string[] } {
  if (!Array.isArray(res.warnings) || res.warnings.length === 0) return {};
  return { warnings: res.warnings.filter((w): w is string => typeof w === 'string').slice(0, 5).map((w) => w.slice(0, 300)) };
}

function ensureSuccess(res: PromResponse<unknown>): void {
  if (res.status !== 'success') throw new ServiceError('Prometheus did not report success for this request.');
}

/** A scrape URL without user info or query, which can carry credentials. */
function cleanScrapeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString().slice(0, 300);
  } catch {
    return undefined;
  }
}

const HEALTH_ORDER: Record<string, number> = { down: 0, unknown: 1, up: 2 };
const STATE_ORDER: Record<string, number> = { firing: 0, pending: 1, inactive: 2 };

export function registerPrometheusTools(server: McpServer, api: JsonApi): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const register = (
    name: keyof typeof TOOL_RISKS & string,
    title: string,
    description: string,
    inputSchema: Record<string, unknown>,
    handler: (raw: never) => Promise<ToolResult>,
  ): void => {
    const risk = TOOL_RISKS[name]!;
    registerTool(name, { title, description: riskLabel(risk) + description, inputSchema, annotations: { ...riskAnnotations(risk) } }, handler);
  };

  register(
    'prom_query',
    'Run an instant PromQL query',
    'Evaluate a PromQL expression at one moment (unix seconds, default now). ' +
      'Returns at most ' + MAX_VECTOR + ' series. The query is 1-' + MAX_QUERY_LENGTH + ' characters on one line.',
    querySchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = querySchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid query: query is 1-' + MAX_QUERY_LENGTH + ' printable characters on one line; time is unix seconds.');
      const { query, time } = parsed.data;
      try {
        const res = await api<PromResponse<{ resultType?: unknown; result?: unknown }>>('GET', '/api/v1/query', { query, time });
        ensureSuccess(res);
        return dataResult('prometheus query', { ...summarise(res.data), ...warnings(res) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'prom_query_range',
    'Run a PromQL range query',
    'Evaluate a PromQL expression over a window of at most 7 days (start and end in unix seconds). ' +
      'The step is raised so each series has at most ' + MAX_POINTS + ' points, and the reply holds at most ' +
      MAX_POINTS + ' points in total (' + MAX_SERIES + ' series at most, newest points kept).',
    rangeSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = rangeSchema.safeParse(raw);
      if (!parsed.success) {
        return errorResult('Invalid range query: query is 1-' + MAX_QUERY_LENGTH + ' printable characters on one line; ' +
          'start and end are unix seconds; step is whole seconds (1-86400).');
      }
      const { query, start, end } = parsed.data;
      if (end <= start) return errorResult('Invalid window: end must be after start.');
      if (end - start > MAX_RANGE_SECONDS) return errorResult('Invalid window: at most 7 days.');
      const step = rangeStep(start, end, parsed.data.step);
      try {
        const res = await api<PromResponse<{ resultType?: unknown; result?: unknown }>>(
          'GET', '/api/v1/query_range', { query, start, end, step },
        );
        ensureSuccess(res);
        return dataResult('prometheus range query', { step, ...summarise(res.data), ...warnings(res) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'prom_alerts',
    'List firing Prometheus alerts',
    'List the alerts that are firing now (add include_pending for pending ones too). Default 50, max 200.',
    alertsSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = alertsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid alert filter: include_pending is true or false, limit 1-200.');
      const { include_pending, limit } = parsed.data;
      try {
        const res = await api<PromResponse<{ alerts?: unknown }>>('GET', '/api/v1/alerts');
        ensureSuccess(res);
        const all = (Array.isArray(res.data?.alerts) ? res.data.alerts : []) as Array<Record<string, unknown>>;
        const wanted = all.filter((a) => a && (a.state === 'firing' || (include_pending && a.state === 'pending')));
        wanted.sort((a, b) => (STATE_ORDER[String(a.state)] ?? 3) - (STATE_ORDER[String(b.state)] ?? 3));
        return dataResult('prometheus alerts', {
          count: wanted.length,
          alerts: wanted.slice(0, limit).map((a) => ({
            name: str((a.labels as Record<string, unknown> | undefined)?.alertname, 200),
            state: str(a.state, 20),
            activeAt: str(a.activeAt, 40),
            value: str(a.value, 50),
            labels: labelSet(a.labels),
            annotations: labelSet(a.annotations, 10, 500),
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'prom_rules',
    'List Prometheus rules',
    'List alerting and recording rules with their state and health, firing first. ' +
      'Filter by type (alert, record) or state (firing, pending, inactive). Default 100, max 300.',
    rulesSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = rulesSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid rule filter: type (alert, record), state (firing, pending, inactive), limit 1-300.');
      const { type, state, limit } = parsed.data;
      try {
        const res = await api<PromResponse<{ groups?: unknown }>>('GET', '/api/v1/rules', { type });
        ensureSuccess(res);
        const groups = (Array.isArray(res.data?.groups) ? res.data.groups : []) as Array<Record<string, unknown>>;
        const rules: Array<Record<string, unknown>> = [];
        for (const group of groups) {
          for (const rule of (Array.isArray(group?.rules) ? group.rules : []) as Array<Record<string, unknown>>) {
            if (!rule || typeof rule !== 'object') continue;
            if (state && rule.state !== state) continue;
            rules.push({
              group: str(group.name, 200),
              name: str(rule.name, 200),
              type: str(rule.type, 20),
              state: str(rule.state, 20),
              health: str(rule.health, 20),
              query: str(rule.query, 1000),
              ...(typeof rule.duration === 'number' ? { forSeconds: rule.duration } : {}),
              ...(rule.lastError ? { lastError: str(rule.lastError, 300) } : {}),
              ...(Array.isArray(rule.alerts) ? { activeAlerts: rule.alerts.length } : {}),
              labels: labelSet(rule.labels),
            });
          }
        }
        rules.sort((a, b) => (STATE_ORDER[String(a.state)] ?? 3) - (STATE_ORDER[String(b.state)] ?? 3));
        return dataResult('prometheus rules', {
          count: rules.length,
          rules: rules.slice(0, limit),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'prom_targets',
    'List Prometheus scrape targets',
    'List active scrape targets, unhealthy first (down, unknown, then up), with their last error. Default 50, max 300.',
    targetsSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = targetsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid target filter: limit 1-300.');
      const { limit } = parsed.data;
      try {
        const res = await api<PromResponse<{ activeTargets?: unknown }>>('GET', '/api/v1/targets', { state: 'active' });
        ensureSuccess(res);
        const all = (Array.isArray(res.data?.activeTargets) ? res.data.activeTargets : []) as Array<Record<string, unknown>>;
        const targets = all.filter((t) => t && typeof t === 'object');
        const counts = { up: 0, down: 0, unknown: 0 };
        for (const t of targets) {
          const h = t.health === 'up' || t.health === 'down' ? t.health : 'unknown';
          counts[h] += 1;
        }
        targets.sort((a, b) => (HEALTH_ORDER[String(a.health)] ?? 1) - (HEALTH_ORDER[String(b.health)] ?? 1));
        return dataResult('prometheus targets', {
          total: targets.length,
          ...counts,
          targets: targets.slice(0, limit).map((t) => {
            // discoveredLabels are left out: service discovery metadata can hold secrets.
            const labels = labelSet(t.labels);
            return {
              job: labels.job,
              instance: labels.instance,
              scrapePool: str(t.scrapePool, 200),
              scrapeUrl: cleanScrapeUrl(t.scrapeUrl),
              health: str(t.health, 20),
              ...(t.lastError ? { lastError: str(t.lastError, 300) } : {}),
              lastScrape: str(t.lastScrape, 40),
              labels,
            };
          }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const api = createPrometheusApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerPrometheusTools(server, api);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // Only our own startup messages; they name variables, never their values.
    const message = error instanceof Error && error.message.startsWith('PROMETHEUS_') ? error.message : 'Prometheus startup failed.';
    process.stderr.write(SERVER_NAME + ' failed to start: ' + message + NL);
    process.exit(1);
  });
}
