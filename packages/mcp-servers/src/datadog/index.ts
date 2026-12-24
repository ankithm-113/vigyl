#!/usr/bin/env node
/** Datadog MCP server: metrics, monitors and incidents, plus an approved event post and monitor mute. */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { asUntrustedData, capSize, dataResult, errorResult } from '../shared/untrusted';
import { withRisks, type Risk } from '../shared/risk';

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

const SERVER_NAME = 'vigyl-datadog';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

/**
 * Datadog's documented sites (docs.datadoghq.com/getting_started/site). The API
 * keys go to https://api.<site>, so anything else is refused at start: a typo or
 * a hostile DD_SITE must never receive the keys.
 */
export const DATADOG_SITES: readonly string[] = [
  'datadoghq.com',
  'us3.datadoghq.com',
  'us5.datadoghq.com',
  'datadoghq.eu',
  'ap1.datadoghq.com',
  'ap2.datadoghq.com',
  'uk1.datadoghq.com',
  'ddog-gov.com',
  'us2.ddog-gov.com',
];

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_POINTS = 200;
const MAX_SERIES = 50;
const STATUS_SCAN = 200;
const DAY_SECONDS = 24 * 60 * 60;
const MAX_WINDOW_SECONDS = 7 * DAY_SECONDS;
// Datadog keeps metrics for 15 months; 450 days stays inside that for any month lengths.
const MAX_LOOKBACK_SECONDS = 450 * DAY_SECONDS;

class DatadogError extends Error {}

type Method = 'GET' | 'POST';
type Query = Record<string, string | number | boolean | undefined>;
export type DatadogApi = <T>(method: Method, path: string, query?: Query, body?: object) => Promise<T>;

function readSite(env: Record<string, string | undefined>): string {
  const raw = env.DD_SITE?.trim();
  if (!raw) return 'datadoghq.com';
  if (!DATADOG_SITES.includes(raw)) {
    throw new Error('DD_SITE is not a Datadog site. Allowed: ' + DATADOG_SITES.join(', ') + '.');
  }
  return raw;
}

function retryAfter(response: Response): string {
  const value = response.headers.get('retry-after')?.trim();
  if (!value || value.length > 10) return '';
  for (const char of value) if (char < '0' || char > '9') return '';
  return ' Retry after ' + Number(value) + ' seconds.';
}

/** Read the body with a hard byte cap, so a huge reply cannot exhaust memory before parsing. */
async function readCapped(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new DatadogError('Datadog response was too large.');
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
      throw new DatadogError('Datadog response was too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Build the request function. A bad DD_SITE throws here (the server refuses to
 * start); missing keys do not, so each tool can say which variable is missing.
 */
export function createDatadogApi(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
): DatadogApi {
  const site = readSite(env);
  const base = 'https://api.' + site;
  const apiKey = env.DD_API_KEY?.trim() ?? '';
  const appKey = env.DD_APP_KEY?.trim() ?? '';

  const redact = (text: string): string => {
    let out = text;
    for (const key of [apiKey, appKey]) if (key) out = out.split(key).join('[redacted]');
    return out;
  };

  return async <T>(method: Method, path: string, query: Query = {}, body?: object): Promise<T> => {
    if (!apiKey) throw new DatadogError('DD_API_KEY is not set.');
    if (!appKey) throw new DatadogError('DD_APP_KEY is not set.');

    const url = new URL(base + path);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    // Never let a path or parameter move the request to another host.
    if (url.origin !== base) throw new DatadogError('Refused a request outside the Datadog API host.');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetcher(url.toString(), {
          method,
          headers: {
            Accept: 'application/json',
            'DD-API-KEY': apiKey,
            'DD-APPLICATION-KEY': appKey,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          // A redirect would resend the key headers to wherever it points.
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch {
        throw new DatadogError(controller.signal.aborted
          ? 'Datadog did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.'
          : 'Could not reach the Datadog API.');
      }

      const status = response.status;
      if (status === 0 || (status >= 300 && status < 400)) {
        throw new DatadogError('Datadog answered with a redirect (HTTP ' + status + '); not followed. Check DD_SITE.');
      }
      if (status === 401) throw new DatadogError('Datadog rejected the keys (HTTP 401). Check DD_API_KEY and DD_APP_KEY.');
      if (status === 403) throw new DatadogError('Datadog refused access (HTTP 403). The application key lacks a permission for this call.');
      if (status === 429) throw new DatadogError('Datadog rate limited the request (HTTP 429).' + retryAfter(response));
      if (status >= 500) throw new DatadogError('Datadog had a server error (HTTP ' + status + '). Try again later.');

      let text: string;
      try {
        text = await readCapped(response, MAX_RESPONSE_BYTES);
      } catch (error) {
        if (error instanceof DatadogError) throw error;
        throw new DatadogError(controller.signal.aborted
          ? 'Datadog did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.'
          : 'Could not read the Datadog response.');
      }

      if (status < 200 || status >= 300) {
        // 400/404 bodies explain a bad query; relay only their error strings, fenced and capped.
        let messages: string[] = [];
        try {
          const parsed = JSON.parse(text) as { errors?: unknown };
          if (Array.isArray(parsed.errors)) {
            messages = parsed.errors.filter((e): e is string => typeof e === 'string').slice(0, 5);
          }
        } catch { /* not JSON */ }
        const head = 'Datadog rejected the request (HTTP ' + status + ').';
        if (messages.length === 0) throw new DatadogError(head);
        throw new DatadogError(head + NL + asUntrustedData('datadog error', capSize(redact(messages.join(NL)), 1000)));
      }

      if (!text) return {} as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new DatadogError('Datadog returned a response that is not JSON.');
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof DatadogError ? error.message : 'The Datadog request failed.');
}

function printable(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 32 || (code >= 127 && code <= 159) ||
        code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

function iso(seconds: unknown): string | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : undefined;
}

function str(value: unknown, max = 500): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

const unixSeconds = z.number().int().min(0).max(4_102_444_800);
const metricsSchema = z.object({
  query: z.string().min(1).max(500).refine(printable),
  from: unixSeconds,
  to: unixSeconds,
});
const monitorsSchema = z.object({
  status: z.enum(['Alert', 'Warn', 'No Data', 'OK']).optional(),
  name: z.string().min(1).max(200).refine(printable).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
const incidentsSchema = z.object({
  state: z.enum(['active', 'stable', 'resolved']).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
const tagSchema = z.string().min(1).max(200).refine(printable);
const eventSchema = z.object({
  title: z.string().min(1).max(100).refine(printable),
  text: z.string().min(1).max(4000),
  alert_type: z.enum(['info', 'warning', 'error', 'success']).default('info'),
  tags: z.array(tagSchema).max(20).optional(),
});
const muteSchema = z.object({
  monitor_id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  // No indefinite mute: a forgotten mute silences every alert from that monitor.
  minutes: z.number().int().min(1).max(10080),
  reason: z.string().min(1).max(500).refine(printable).optional(),
});

interface Series {
  metric?: unknown;
  scope?: unknown;
  expression?: unknown;
  unit?: unknown;
  pointlist?: unknown;
}

function unitName(unit: unknown): string | undefined {
  if (!Array.isArray(unit)) return undefined;
  const first = unit[0] as { short_name?: unknown; name?: unknown } | null | undefined;
  if (!first || typeof first !== 'object') return undefined;
  return str(first.short_name, 50) ?? str(first.name, 50);
}

interface Monitor {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  overall_state?: unknown;
  query?: unknown;
  tags?: unknown;
  options?: { silenced?: unknown };
  matching_downtimes?: unknown;
}

function isMuted(m: Monitor): boolean {
  const silenced = m.options?.silenced;
  if (silenced && typeof silenced === 'object' && Object.keys(silenced).length > 0) return true;
  return Array.isArray(m.matching_downtimes) &&
    m.matching_downtimes.some((d) => d && typeof d === 'object' && (d as { active?: unknown }).active === true);
}

/**
 * Each tool's risk (shared/risk.ts). It sets the MCP annotations the daemon's
 * approval gate reads: only `read` runs without a person.
 */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  datadog_query_metrics: 'read',
  datadog_list_monitors: 'read',
  datadog_list_incidents: 'read',
  datadog_post_event: 'destructive',
  datadog_mute_monitor: 'destructive',  // a mute silences alerting
};

export function registerDatadogTools(
  server: McpServer,
  api: DatadogApi,
  now: () => number = () => Math.floor(Date.now() / 1000),
): void {
  const registerTool = withRisks(server.registerTool.bind(server) as unknown as RegisterTool, TOOL_RISKS);

  registerTool(
    'datadog_query_metrics',
    {
      title: 'Query Datadog metrics',
      description: 'Run a metric query over a window of at most 7 days (unix seconds). ' +
        'Returns each series with its latest points, ' + MAX_POINTS + ' points at most in total.',
      inputSchema: metricsSchema.shape,
    },
    async (raw: never): Promise<ToolResult> => {
      const parsed = metricsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid metric query: query is 1-500 printable characters, from and to are unix seconds.');
      const { query, from, to } = parsed.data;
      if (to <= from) return errorResult('Invalid window: to must be after from.');
      if (to - from > MAX_WINDOW_SECONDS) return errorResult('Invalid window: at most 7 days.');
      if (from < now() - MAX_LOOKBACK_SECONDS) return errorResult('Invalid window: from is older than Datadog keeps metrics (15 months).');
      try {
        const res = await api<{ series?: unknown }>('GET', '/api/v1/query', { from, to, query });
        const all = (Array.isArray(res.series) ? res.series : []) as Series[];
        const series = all.slice(0, MAX_SERIES);
        const perSeries = Math.max(1, Math.floor(MAX_POINTS / Math.max(1, series.length)));
        return dataResult('datadog metrics', {
          seriesCount: all.length,
          ...(all.length > series.length ? { seriesShown: series.length } : {}),
          series: series.map((s) => {
            const points = Array.isArray(s.pointlist) ? s.pointlist : [];
            return {
              metric: str(s.metric, 200),
              scope: str(s.scope, 500),
              expression: str(s.expression, 500),
              unit: unitName(s.unit),
              pointCount: points.length,
              points: points.slice(-perSeries).map((p) => {
                const pair = Array.isArray(p) ? p : [];
                const time = typeof pair[0] === 'number' ? new Date(pair[0]).toISOString() : undefined;
                const value = typeof pair[1] === 'number' ? pair[1] : null;
                return [time, value];
              }),
            };
          }),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'datadog_list_monitors',
    {
      title: 'List Datadog monitors',
      description: 'List monitors, optionally by overall state (Alert, Warn, No Data, OK) or name (default 20, max 50). ' +
        'A state filter looks at the first ' + STATUS_SCAN + ' monitors; add a name to narrow larger accounts.',
      inputSchema: monitorsSchema.shape,
    },
    async (raw: never): Promise<ToolResult> => {
      const parsed = monitorsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid monitor filter: status, name (1-200 characters) or limit (1-50).');
      const { status, name, limit } = parsed.data;
      try {
        // The API has no overall_state filter (group_states filters groups), so a
        // status filter reads one larger page and filters here. 200 keeps the reply
        // well under the 2 MB cap; an account with more monitors should add a name.
        const monitors = await api<unknown>('GET', '/api/v1/monitor', {
          name, with_downtimes: true, page: 0, page_size: status ? STATUS_SCAN : limit,
        });
        const list = (Array.isArray(monitors) ? monitors : []) as Monitor[];
        const matched = status ? list.filter((m) => m.overall_state === status) : list;
        return dataResult('datadog monitors', matched.slice(0, limit).map((m) => ({
          id: typeof m.id === 'number' ? m.id : undefined,
          name: str(m.name, 200),
          type: str(m.type, 50),
          overall_state: str(m.overall_state, 20),
          query: str(m.query, 300),
          tags: Array.isArray(m.tags) ? m.tags.filter((t): t is string => typeof t === 'string').slice(0, 20).map((t) => t.slice(0, 100)) : [],
          muted: isMuted(m),
        })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'datadog_list_incidents',
    {
      title: 'List Datadog incidents',
      description: 'List recent incidents, newest first, optionally by state (default 20, max 50). ' +
        'Needs an application key with the incident_read permission.',
      inputSchema: incidentsSchema.shape,
    },
    async (raw: never): Promise<ToolResult> => {
      const parsed = incidentsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid incident filter: state (active, stable, resolved) or limit (1-50).');
      const { state, limit } = parsed.data;
      try {
        // GET /api/v2/incidents/search (public beta) is the documented way to filter by state;
        // its query is required, so no state means all three.
        const res = await api<{ data?: { attributes?: { incidents?: unknown } } }>('GET', '/api/v2/incidents/search', {
          query: state ? 'state:' + state : 'state:(active OR stable OR resolved)',
          sort: '-created',
          'page[size]': limit,
        });
        const found = res.data?.attributes?.incidents;
        const incidents = (Array.isArray(found) ? found : []).slice(0, limit).map((entry) => {
          const data = (entry as { data?: { id?: unknown; attributes?: Record<string, unknown> } } | null)?.data;
          const a = data?.attributes ?? {};
          return {
            id: str(data?.id, 100),
            title: str(a.title, 300),
            state: str(a.state, 20),
            severity: str(a.severity, 20),
            created: str(a.created, 40),
            customer_impacted: typeof a.customer_impacted === 'boolean' ? a.customer_impacted : undefined,
          };
        });
        return dataResult('datadog incidents', incidents);
      } catch (error) {
        if (error instanceof DatadogError && error.message.includes('HTTP 403')) {
          return errorResult('Datadog refused access to incidents (HTTP 403). The application key needs the incident_read permission.');
        }
        return failure(error);
      }
    },
  );

  registerTool(
    'datadog_post_event',
    {
      title: 'Post a Datadog event',
      description: 'Post an event to the Datadog event stream, always tagged source:vigyl. Requires approval.',
      inputSchema: eventSchema.shape,
    },
    async (raw: never): Promise<ToolResult> => {
      const parsed = eventSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid event: title 1-100 characters, text 1-4000, alert_type, at most 20 tags.');
      const { title, text, alert_type, tags } = parsed.data;
      const allTags = [...new Set([...(tags ?? []), 'source:vigyl'])];
      try {
        // v1 events, as specified for this tool. Datadog marks v1 deprecated and
        // "available only to organizations that have previously used it"; v2 has
        // no info/success types. Revisit against a live account.
        const res = await api<{ event?: { id?: unknown; id_str?: unknown; url?: unknown }; status?: unknown }>(
          'POST', '/api/v1/events', {}, { title, text, alert_type, tags: allTags },
        );
        return dataResult('datadog event posted', {
          id: str(res.event?.id_str, 40) ?? (typeof res.event?.id === 'number' ? String(res.event.id) : undefined),
          url: str(res.event?.url, 300),
          status: str(res.status, 20),
          tags: allTags,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  registerTool(
    'datadog_mute_monitor',
    {
      title: 'Mute a Datadog monitor',
      description: 'Mute a whole monitor for 1 to 10080 minutes (7 days); it unmutes itself. Never indefinite. Requires approval.',
      inputSchema: muteSchema.shape,
    },
    async (raw: never): Promise<ToolResult> => {
      const parsed = muteSchema.safeParse(raw);
      if (!parsed.success) {
        return errorResult('Invalid mute: monitor_id is a positive integer, minutes an integer from 1 to 10080 (no indefinite mute).');
      }
      const { monitor_id, minutes, reason } = parsed.data;
      const end = now() + minutes * 60;
      try {
        // POST /api/v1/monitor/{id}/mute is still documented (not deprecated; the
        // mute-ALL endpoints are), and is used rather than options.silenced, which
        // Datadog marks deprecated. The reference lists scope and end as query
        // parameters; end also goes in the JSON body, which older clients sent, so
        // either reading gets the expiry. No scope mutes the whole monitor. It takes
        // no message, so the reason is returned to the operator, not stored.
        const res = await api<{ id?: unknown }>('POST', '/api/v1/monitor/' + monitor_id + '/mute', { end }, { end });
        return dataResult('datadog monitor muted', {
          monitor_id: typeof res.id === 'number' ? res.id : monitor_id,
          unmute_at: iso(end),
          ...(reason ? { reason } : {}),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const api = createDatadogApi();
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerDatadogTools(server, api);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // Only our own startup messages; they name variables, never their values.
    const message = error instanceof Error && error.message.startsWith('DD_SITE') ? error.message : 'Datadog startup failed.';
    process.stderr.write(SERVER_NAME + ' failed to start: ' + message + NL);
    process.exit(1);
  });
}
