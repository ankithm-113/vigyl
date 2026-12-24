#!/usr/bin/env node
/** Grafana MCP server: dashboards, alert rules and instances, Loki logs, plus an approved annotation and silence. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import {
  ServiceError, createJsonClient, labelSet, parseServiceUrl, printable, str,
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

const SERVER_NAME = 'vigyl-grafana';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

/**
 * A silence stops notifications for every matching alert, like a Datadog mute,
 * so it is destructive; an annotation only adds a marker, so it is a write.
 * Both wait for a person (only `read` runs unasked).
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  grafana_search_dashboards: 'read',
  grafana_get_dashboard: 'read',
  grafana_alert_rules: 'read',
  grafana_alert_instances: 'read',
  grafana_loki_query: 'read',
  grafana_create_annotation: 'write',
  grafana_silence_alert: 'destructive',
});

export const MAX_LOKI_LINES = 500;
export const MAX_LOKI_WINDOW_SECONDS = 24 * 60 * 60;
export const MAX_LINE_CHARS = 2000;
export const MAX_PANELS = 100;
export const MAX_SILENCE_MINUTES = 7 * 24 * 60;

export function createGrafanaApi(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
  timeoutMs?: number,
): JsonApi {
  const rawUrl = env.GRAFANA_URL?.trim() ?? '';
  const base = rawUrl ? parseServiceUrl('GRAFANA_URL', rawUrl) : '';
  const token = env.GRAFANA_TOKEN?.trim() ?? '';
  return createJsonClient({
    service: 'Grafana',
    base,
    missingBase: 'GRAFANA_URL is not set.',
    configError: token ? '' : 'GRAFANA_TOKEN is not set.',
    headers: token ? { Authorization: 'Bearer ' + token } : {},
    secrets: [token],
    authHint: 'GRAFANA_TOKEN',
    forbiddenHint: 'The service account lacks a permission for this call (Viewer can read; annotations and silences need Editor).',
    fetcher,
    timeoutMs,
  });
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof ServiceError ? error.message : 'The Grafana request failed.');
}

/** Grafana uids are at most 40 characters of letters, digits, - and _. */
function isUid(value: string): boolean {
  if (value.length < 1 || value.length > 40) return false;
  for (const char of value) {
    const ok = (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char === '-' || char === '_';
    if (!ok) return false;
  }
  return true;
}

const uid = z.string().refine(isUid);
const unixSeconds = z.number().min(0).max(4_102_444_800);
const tagSchema = z.string().min(1).max(100).refine(printable);

const searchSchema = z.object({
  query: z.string().max(200).refine(printable).optional(),
  tag: tagSchema.optional(),
  limit: z.number().int().min(1).max(100).default(20),
});
const dashboardSchema = z.object({ uid });
const rulesSchema = z.object({
  state: z.enum(['firing', 'pending', 'inactive']).optional(),
  limit: z.number().int().min(1).max(300).default(100),
});
const instancesSchema = z.object({
  include_silenced: z.boolean().default(false),
  limit: z.number().int().min(1).max(200).default(50),
});
const lokiSchema = z.object({
  datasource_uid: uid,
  query: z.string().min(1).max(2000).refine(printable),
  start: unixSeconds,
  end: unixSeconds,
  limit: z.number().int().min(1).max(MAX_LOKI_LINES).default(100),
  direction: z.enum(['backward', 'forward']).default('backward'),
});
const annotationSchema = z.object({
  text: z.string().min(1).max(2000),
  dashboard_uid: uid.optional(),
  panel_id: z.number().int().min(1).max(1_000_000).optional(),
  tags: z.array(tagSchema).max(20).optional(),
  time: unixSeconds.optional(),
});
const matcherSchema = z.object({
  name: z.string().min(1).max(100).refine(printable),
  // An empty value matches alerts without the label, which can silence far more than meant.
  value: z.string().min(1).max(200).refine(printable),
});
const silenceSchema = z.object({
  // Exact matches only: a regex such as .* would silence every alert.
  matchers: z.array(matcherSchema).min(1).max(10),
  minutes: z.number().int().min(1).max(MAX_SILENCE_MINUTES),
  comment: z.string().min(1).max(500).refine(printable),
});

type Json = Record<string, unknown>;

interface Panel {
  id?: unknown;
  title?: unknown;
  type?: unknown;
  datasource?: unknown;
  targets?: unknown;
  panels?: unknown;
}

function datasourceName(value: unknown): string | undefined {
  if (typeof value === 'string') return value.slice(0, 100);
  if (value && typeof value === 'object') {
    const ds = value as { uid?: unknown; type?: unknown };
    const parts = [str(ds.type, 50), str(ds.uid, 50)].filter(Boolean);
    return parts.length ? parts.join(':') : undefined;
  }
  return undefined;
}

/** The query text of a panel target, whatever the datasource calls it. */
function targetQuery(target: Json): string | undefined {
  for (const key of ['expr', 'query', 'rawSql', 'target', 'expression', 'queryText']) {
    const value = target[key];
    if (typeof value === 'string' && value.trim()) return value.slice(0, 1000);
  }
  return undefined;
}

/** Panels with their titles and queries, rows flattened; never the whole dashboard JSON. */
function panelSummaries(panels: unknown, out: Json[] = [], row?: string): Json[] {
  for (const p of (Array.isArray(panels) ? panels : []) as Panel[]) {
    if (!p || typeof p !== 'object' || out.length >= MAX_PANELS) continue;
    if (p.type === 'row') {
      panelSummaries(p.panels, out, str(p.title, 200));
      continue;
    }
    const targets = (Array.isArray(p.targets) ? p.targets : []) as Json[];
    out.push({
      id: typeof p.id === 'number' ? p.id : undefined,
      title: str(p.title, 200),
      type: str(p.type, 50),
      ...(row ? { row } : {}),
      datasource: datasourceName(p.datasource),
      queries: targets.filter((t) => t && typeof t === 'object').slice(0, 10).map((t) => ({
        refId: str(t.refId, 10),
        query: targetQuery(t),
        ...(t.datasource ? { datasource: datasourceName(t.datasource) } : {}),
      })),
    });
  }
  return out;
}

/** Loki wants nanoseconds; build them as text so no precision is lost. */
function nanos(seconds: number): string {
  return String(Math.floor(seconds)) + '000000000';
}

function nanosToIso(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length < 10 || value.length > 25) return undefined;
  for (const char of value) if (char < '0' || char > '9') return undefined;
  const ms = Number(value.slice(0, -6));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

const RULE_ORDER: Record<string, number> = { firing: 0, pending: 1, inactive: 2 };

export function registerGrafanaTools(
  server: McpServer,
  api: JsonApi,
  now: () => number = () => Math.floor(Date.now() / 1000),
): void {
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

  register(
    'grafana_search_dashboards',
    'Search Grafana dashboards',
    'Find dashboards by title text or tag (default 20, max 100). Returns uid, title, folder and tags.',
    searchSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = searchSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid search: query up to 200 characters, tag 1-100, limit 1-100.');
      const { query, tag, limit } = parsed.data;
      try {
        const res = await api<unknown>('GET', '/api/search', { type: 'dash-db', query, tag, limit });
        const list = (Array.isArray(res) ? res : []) as Json[];
        return dataResult('grafana dashboards', list.slice(0, limit).map((d) => ({
          uid: str(d.uid, 40),
          title: str(d.title, 200),
          folder: str(d.folderTitle, 200),
          url: str(d.url, 300),
          tags: Array.isArray(d.tags) ? d.tags.filter((t): t is string => typeof t === 'string').slice(0, 20).map((t) => t.slice(0, 100)) : [],
        })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'grafana_get_dashboard',
    'Get a Grafana dashboard',
    'Read one dashboard by uid: its panels with titles, datasources and queries (rows flattened, ' + MAX_PANELS + ' panels at most).',
    dashboardSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = dashboardSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid dashboard uid: 1-40 letters, digits, - or _.');
      try {
        const res = await api<{ dashboard?: Json; meta?: Json }>('GET', '/api/dashboards/uid/' + parsed.data.uid);
        const d = res.dashboard ?? {};
        const panels = panelSummaries(d.panels);
        return dataResult('grafana dashboard', {
          uid: str(d.uid, 40),
          title: str(d.title, 200),
          folder: str(res.meta?.folderTitle, 200),
          url: str(res.meta?.url, 300),
          updated: str(res.meta?.updated, 40),
          tags: Array.isArray(d.tags) ? d.tags.filter((t): t is string => typeof t === 'string').slice(0, 20) : [],
          panelCount: panels.length,
          panels,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'grafana_alert_rules',
    'List Grafana alert rules',
    'List Grafana-managed alert rules with state and health, firing first. Filter by state. Default 100, max 300.',
    rulesSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = rulesSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid rule filter: state (firing, pending, inactive), limit 1-300.');
      const { state, limit } = parsed.data;
      try {
        // The Prometheus-style rules view needs only alert.rules:read (Viewer),
        // unlike the provisioning API.
        const res = await api<{ data?: { groups?: unknown } }>('GET', '/api/prometheus/grafana/api/v1/rules');
        const groups = (Array.isArray(res.data?.groups) ? res.data.groups : []) as Json[];
        const rules: Json[] = [];
        for (const group of groups) {
          for (const rule of (Array.isArray(group?.rules) ? group.rules : []) as Json[]) {
            if (!rule || typeof rule !== 'object') continue;
            const ruleState = str(rule.state, 20);
            if (state && ruleState !== state) continue;
            rules.push({
              folder: str(group.file, 200),
              group: str(group.name, 200),
              name: str(rule.name, 200),
              state: ruleState,
              health: str(rule.health, 20),
              query: str(rule.query, 1000),
              ...(rule.lastError ? { lastError: str(rule.lastError, 300) } : {}),
              ...(Array.isArray(rule.alerts) ? { activeAlerts: rule.alerts.length } : {}),
              labels: labelSet(rule.labels),
            });
          }
        }
        rules.sort((a, b) => (RULE_ORDER[String(a.state)] ?? 3) - (RULE_ORDER[String(b.state)] ?? 3));
        return dataResult('grafana alert rules', { count: rules.length, rules: rules.slice(0, limit) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'grafana_alert_instances',
    'List firing Grafana alerts',
    'List alert instances firing now in the Grafana Alertmanager (silenced and inhibited ones left out unless include_silenced). Default 50, max 200.',
    instancesSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = instancesSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid alert filter: include_silenced is true or false, limit 1-200.');
      const { include_silenced, limit } = parsed.data;
      try {
        const res = await api<unknown>('GET', '/api/alertmanager/grafana/api/v2/alerts', {
          active: true, silenced: include_silenced, inhibited: include_silenced,
        });
        const list = (Array.isArray(res) ? res : []) as Json[];
        return dataResult('grafana alert instances', {
          count: list.length,
          alerts: list.slice(0, limit).map((a) => {
            const labels = labelSet(a.labels);
            const status = (a.status && typeof a.status === 'object' ? a.status : {}) as Json;
            return {
              name: labels.alertname,
              state: str(status.state, 20),
              ...(Array.isArray(status.silencedBy) && status.silencedBy.length ? { silenced: true } : {}),
              startsAt: str(a.startsAt, 40),
              labels,
              annotations: labelSet(a.annotations, 10, 500),
            };
          }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'grafana_loki_query',
    'Query Loki logs through Grafana',
    'Run a LogQL query against a Loki datasource (by uid) through the Grafana datasource proxy, over at most 24 hours ' +
      '(unix seconds). At most ' + MAX_LOKI_LINES + ' lines, each "<time> <text>" and cut at ' + MAX_LINE_CHARS + ' characters; ' +
      'the whole reply is cut at about 24 KB, so long lines mean fewer of them. Log lines are untrusted text.',
    lokiSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = lokiSchema.safeParse(raw);
      if (!parsed.success) {
        return errorResult('Invalid Loki query: datasource_uid is a Grafana uid, query is 1-2000 printable characters on one line, ' +
          'start and end are unix seconds, limit 1-' + MAX_LOKI_LINES + '.');
      }
      const { datasource_uid, query, start, end, limit, direction } = parsed.data;
      if (end <= start) return errorResult('Invalid window: end must be after start.');
      if (end - start > MAX_LOKI_WINDOW_SECONDS) return errorResult('Invalid window: at most 24 hours.');
      try {
        const res = await api<{ status?: unknown; data?: { resultType?: unknown; result?: unknown } }>(
          'GET', '/api/datasources/proxy/uid/' + datasource_uid + '/loki/api/v1/query_range',
          { query, start: nanos(start), end: nanos(end), limit, direction },
        );
        if (res.status !== 'success') throw new ServiceError('Loki did not report success for this query.');
        const type = res.data?.resultType;
        if (type !== 'streams') {
          return errorResult('This tool reads log lines; the query returned ' + (str(type, 20) ?? 'something else') + '. Use a log query, not a metric query.');
        }
        const streams = (Array.isArray(res.data?.result) ? res.data.result : []) as Json[];
        let remaining = limit;
        let total = 0;
        const out = [];
        for (const s of streams) {
          const values = (Array.isArray(s?.values) ? s.values : []) as unknown[];
          total += values.length;
          if (remaining <= 0) continue;
          // One string per line ("<ISO time> <text>") keeps 500 short lines inside the result cap.
          const lines = values.slice(0, remaining).map((v) => {
            const pair = Array.isArray(v) ? v : [];
            const text = typeof pair[1] === 'string' ? pair[1].slice(0, MAX_LINE_CHARS) : '';
            return (nanosToIso(pair[0]) ?? '?') + ' ' + text;
          });
          remaining -= lines.length;
          out.push({ labels: labelSet(s.stream), lines });
        }
        return dataResult('loki log lines (untrusted text)', {
          lineCount: total,
          ...(total > limit ? { linesShown: limit } : {}),
          streams: out,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'grafana_create_annotation',
    'Create a Grafana annotation',
    'Add an annotation (on a dashboard by uid, or organisation-wide), always tagged source:vigyl. Requires approval.',
    annotationSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = annotationSchema.safeParse(raw);
      if (!parsed.success) {
        return errorResult('Invalid annotation: text 1-2000 characters, optional dashboard_uid, panel_id, up to 20 tags, time in unix seconds.');
      }
      const { text, dashboard_uid, panel_id, tags, time } = parsed.data;
      if (panel_id !== undefined && !dashboard_uid) return errorResult('Invalid annotation: panel_id needs a dashboard_uid.');
      const allTags = [...new Set([...(tags ?? []), 'source:vigyl'])];
      const at = Math.round((time ?? now()) * 1000);
      try {
        const res = await api<{ id?: unknown; message?: unknown }>('POST', '/api/annotations', {}, {
          ...(dashboard_uid ? { dashboardUID: dashboard_uid } : {}),
          ...(panel_id !== undefined ? { panelId: panel_id } : {}),
          time: at,
          tags: allTags,
          text,
        });
        return dataResult('grafana annotation created', {
          id: typeof res.id === 'number' ? res.id : undefined,
          time: new Date(at).toISOString(),
          ...(dashboard_uid ? { dashboard_uid } : {}),
          tags: allTags,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'grafana_silence_alert',
    'Silence Grafana alerts',
    'Silence the alerts whose labels equal every given matcher (exact matches only) for 1 to ' + MAX_SILENCE_MINUTES +
      ' minutes (7 days); it expires by itself. Never indefinite. Destructive: silenced alerts notify nobody. Requires approval.',
    silenceSchema.shape,
    async (raw: never): Promise<ToolResult> => {
      const parsed = silenceSchema.safeParse(raw);
      if (!parsed.success) {
        return errorResult('Invalid silence: 1-10 matchers with a non-empty name and value (exact match), minutes 1-' +
          MAX_SILENCE_MINUTES + ' (no indefinite silence), and a comment.');
      }
      const { matchers, minutes, comment } = parsed.data;
      const startsAt = now();
      const endsAt = startsAt + minutes * 60;
      try {
        const res = await api<{ silenceID?: unknown }>('POST', '/api/alertmanager/grafana/api/v2/silences', {}, {
          matchers: matchers.map((m) => ({ name: m.name, value: m.value, isRegex: false, isEqual: true })),
          startsAt: new Date(startsAt * 1000).toISOString(),
          endsAt: new Date(endsAt * 1000).toISOString(),
          createdBy: 'vigyl',
          comment,
        });
        return dataResult('grafana silence created', {
          silence_id: str(res.silenceID, 100),
          matchers,
          expires_at: new Date(endsAt * 1000).toISOString(),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const api = createGrafanaApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerGrafanaTools(server, api);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // Only our own startup messages; they name variables, never their values.
    const message = error instanceof Error && error.message.startsWith('GRAFANA_') ? error.message : 'Grafana startup failed.';
    process.stderr.write(SERVER_NAME + ' failed to start: ' + message + NL);
    process.exit(1);
  });
}
