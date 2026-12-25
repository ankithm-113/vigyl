/**
 * Part 3, feature 165: generative dashboards. "Show me checkout health"
 * becomes a saved panel built from data sources the daemon already has.
 *
 * The model never writes a query. It picks from a CLOSED menu:
 *
 *   - panel types: stat, timeseries, status_list, table;
 *   - data sources and their templates (TEMPLATES below): health, uptime,
 *     Prometheus query templates, Datadog metric templates, incidents,
 *     deploys;
 *   - parameters, each checked against the template: a service name (the
 *     pattern, and panels.services when that list is set), a window from a
 *     fixed list, an uptime check name.
 *
 * Anything else (an unknown template, an extra or missing parameter, a
 * window off the list, a type the template does not draw) is refused, and a
 * plan with no valid panel is refused whole. The PromQL and Datadog queries
 * are built here from the template with the checked values, and they go
 * only to the read-only tools (prom_query, datadog_query_metrics).
 *
 * Every number shown carries its source ("prometheus: error_rate(service=
 * checkout, window=5m)"). Specs are saved to .vigyl/panels/<id>.json (0600)
 * and drawn on the dashboard as plain SVG and HTML, and in the app as text.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod/v4';
import type { LlmProvider } from './llm';
import { escapeHtml } from './dashboard-shared';
import { fence } from './supervisor';

export const PANEL_TYPES = ['stat', 'timeseries', 'status_list', 'table'] as const;
export type PanelType = (typeof PANEL_TYPES)[number];
export const PANEL_SOURCES = ['health', 'uptime', 'prometheus', 'datadog', 'incidents', 'deploys'] as const;
export type PanelSource = (typeof PANEL_SOURCES)[number];
export const WINDOWS = ['5m', '15m', '1h', '6h', '24h'] as const;
export type PanelWindow = (typeof WINDOWS)[number];
export const MAX_PANELS = 6;

const WINDOW_SECONDS: Readonly<Record<PanelWindow, number>> = { '5m': 300, '15m': 900, '1h': 3600, '6h': 21600, '24h': 86400 };
const SERVICE = new RegExp('^[a-z0-9][a-z0-9_-]{0,63}$');
const CHECK = new RegExp('^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$');

export type ParamName = 'service' | 'window' | 'check';

export interface PanelParams {
  service?: string;
  window?: PanelWindow;
  check?: string;
}

interface Template {
  source: PanelSource;
  params: readonly ParamName[];
  types: readonly PanelType[];
  unit: string;
  describe: string;
  /** Prometheus and Datadog only: the query, from checked parameters. */
  query?: (p: Required<Pick<PanelParams, 'service' | 'window'>>) => string;
}

/** source.template, the whole menu. */
export const TEMPLATES: Readonly<Record<string, Template>> = {
  'health.cpu': { source: 'health', params: [], types: ['stat'], unit: '%', describe: 'CPU in use on this server' },
  'health.memory': { source: 'health', params: [], types: ['stat'], unit: '%', describe: 'memory in use on this server' },
  'health.disk': { source: 'health', params: [], types: ['stat'], unit: '%', describe: 'disk in use on this server' },
  'uptime.all': { source: 'uptime', params: [], types: ['status_list', 'table'], unit: '%', describe: 'every uptime check, up or down, with 24 h uptime' },
  'uptime.check': { source: 'uptime', params: ['check'], types: ['stat', 'status_list'], unit: '%', describe: 'one uptime check by its name: 24 h uptime' },
  'prometheus.error_rate': {
    source: 'prometheus', params: ['service', 'window'], types: ['stat', 'timeseries'], unit: '%', describe: 'HTTP 5xx share of requests',
    query: (p) => '100 * sum(rate(http_requests_total{service="' + p.service + '",code=~"5.."}[' + p.window + '])) / sum(rate(http_requests_total{service="' + p.service + '"}[' + p.window + ']))',
  },
  'prometheus.request_rate': {
    source: 'prometheus', params: ['service', 'window'], types: ['stat', 'timeseries'], unit: 'req/s', describe: 'requests per second',
    query: (p) => 'sum(rate(http_requests_total{service="' + p.service + '"}[' + p.window + ']))',
  },
  'prometheus.latency_p95': {
    source: 'prometheus', params: ['service', 'window'], types: ['stat', 'timeseries'], unit: 's', describe: '95th percentile request latency',
    query: (p) => 'histogram_quantile(0.95, sum(rate(http_request_duration_seconds_bucket{service="' + p.service + '"}[' + p.window + '])) by (le))',
  },
  'prometheus.up': {
    source: 'prometheus', params: ['service', 'window'], types: ['stat', 'timeseries'], unit: 'targets', describe: 'scrape targets up for the job',
    query: (p) => 'sum(max_over_time(up{job="' + p.service + '"}[' + p.window + ']))',
  },
  'datadog.error_rate': {
    source: 'datadog', params: ['service', 'window'], types: ['stat', 'timeseries'], unit: 'err/s', describe: 'APM errors per second',
    query: (p) => 'sum:trace.http.request.errors{service:' + p.service + '}.as_rate()',
  },
  'datadog.request_rate': {
    source: 'datadog', params: ['service', 'window'], types: ['stat', 'timeseries'], unit: 'req/s', describe: 'APM requests per second',
    query: (p) => 'sum:trace.http.request.hits{service:' + p.service + '}.as_rate()',
  },
  'datadog.latency_p95': {
    source: 'datadog', params: ['service', 'window'], types: ['stat', 'timeseries'], unit: 's', describe: 'APM p95 latency',
    query: (p) => 'p95:trace.http.request.duration{service:' + p.service + '}',
  },
  'datadog.cpu': {
    source: 'datadog', params: ['service', 'window'], types: ['stat', 'timeseries'], unit: '%', describe: 'host CPU for the service',
    query: (p) => 'avg:system.cpu.user{service:' + p.service + '}',
  },
  'incidents.open': { source: 'incidents', params: [], types: ['stat', 'table'], unit: 'open', describe: 'open incidents' },
  'incidents.service': { source: 'incidents', params: ['service'], types: ['stat', 'table'], unit: 'open', describe: 'open incidents for one service' },
  'deploys.recent': { source: 'deploys', params: [], types: ['table', 'stat'], unit: 'deploys', describe: 'recent deploy requests and how they ended' },
};

/** One panel, validated. */
export interface PanelDef {
  title: string;
  type: PanelType;
  template: string;
  params: PanelParams;
}

export interface PanelSpec {
  version: 1;
  id: string;
  title: string;
  /** What the person asked, as written (capped). */
  ask: string;
  createdAt: string;
  panels: PanelDef[];
}

export interface ValidationContext {
  /** panels.services; empty: any name that passes the pattern. */
  services?: readonly string[];
}

function printable(text: string, max: number): string {
  let out = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    out += code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f) ? ' ' : char;
  }
  out = out.trim();
  return out.length > max ? out.slice(0, max) : out;
}

/** The checked panel, or why it is refused. */
export function validatePanelDef(raw: unknown, context: ValidationContext = {}): { ok: true; panel: PanelDef } | { ok: false; reason: string } {
  if (typeof raw !== 'object' || raw === null) return { ok: false, reason: 'not an object' };
  const r = raw as Record<string, unknown>;
  const template = typeof r.template === 'string' ? r.template : '';
  const def = Object.prototype.hasOwnProperty.call(TEMPLATES, template) ? TEMPLATES[template] : undefined;
  if (def === undefined) return { ok: false, reason: 'unknown template "' + printable(template, 40) + '"' };
  const type = r.type;
  if (typeof type !== 'string' || !(PANEL_TYPES as readonly string[]).includes(type)) return { ok: false, reason: 'unknown panel type' };
  if (!def.types.includes(type as PanelType)) return { ok: false, reason: template + ' cannot be drawn as ' + type };
  const given = typeof r.params === 'object' && r.params !== null && !Array.isArray(r.params) ? (r.params as Record<string, unknown>) : {};
  const params: PanelParams = {};
  for (const key of Object.keys(given)) {
    const value = given[key];
    if (value === null || value === undefined || value === '') continue;
    if (!(def.params as readonly string[]).includes(key)) return { ok: false, reason: template + ' takes no parameter "' + printable(key, 20) + '"' };
  }
  for (const name of def.params) {
    const value = given[name];
    if (typeof value !== 'string' || value === '') return { ok: false, reason: template + ' needs ' + name };
    if (name === 'service') {
      if (!SERVICE.test(value)) return { ok: false, reason: 'service must be lower-case letters, digits, - or _' };
      const allowed = context.services ?? [];
      if (allowed.length > 0 && !allowed.includes(value)) return { ok: false, reason: 'service "' + value + '" is not in panels.services' };
      params.service = value;
    } else if (name === 'window') {
      if (!(WINDOWS as readonly string[]).includes(value)) return { ok: false, reason: 'window must be one of ' + WINDOWS.join(', ') };
      params.window = value as PanelWindow;
    } else {
      if (!CHECK.test(value)) return { ok: false, reason: 'check must be an uptime check name' };
      params.check = value;
    }
  }
  const title = printable(typeof r.title === 'string' ? r.title : '', 80) || TEMPLATES[template]?.describe || template;
  return { ok: true, panel: { title, type: type as PanelType, template, params } };
}

/** The query a template builds, for prometheus and datadog panels. */
export function panelQuery(panel: PanelDef): string | undefined {
  const def = TEMPLATES[panel.template];
  if (def?.query === undefined || panel.params.service === undefined || panel.params.window === undefined) return undefined;
  return def.query({ service: panel.params.service, window: panel.params.window });
}

/** "prometheus: error_rate(service=checkout, window=5m)": what every number is based on. */
export function sourceLabel(panel: PanelDef): string {
  const [source, name] = panel.template.split('.');
  const args = (['service', 'window', 'check'] as const).filter((k) => panel.params[k] !== undefined).map((k) => k + '=' + panel.params[k]);
  return (source ?? '') + ': ' + (name ?? '') + (args.length === 0 ? '' : '(' + args.join(', ') + ')');
}

// ---------------------------------------------------------------------------
// The model's plan
// ---------------------------------------------------------------------------

export const PanelPlanSchema = z.object({
  title: z.string().describe('A short title for the whole panel set'),
  panels: z
    .array(
      z.object({
        title: z.string().describe('A short title for this panel'),
        type: z.string().describe('One of: ' + PANEL_TYPES.join(', ')),
        template: z.string().describe('One template name from the menu, such as prometheus.error_rate'),
        paramsJson: z.string().describe('The template parameters as a JSON object, {} when it takes none'),
      }),
    )
    .describe('At most ' + MAX_PANELS + ' panels'),
});

export type PanelPlan = z.infer<typeof PanelPlanSchema>;

export interface PlanValidation {
  spec?: PanelSpec;
  refused: Array<{ index: number; reason: string }>;
}

export function panelId(title: string): string {
  const slug = title.toLowerCase().replace(new RegExp('[^a-z0-9]+', 'g'), '-').replace(new RegExp('^-+|-+$', 'g'), '').slice(0, 40);
  return (slug === '' ? 'panel' : slug) + '-' + randomBytes(3).toString('hex');
}

const PANEL_ID = new RegExp('^[a-z0-9][a-z0-9-]{0,63}$');

export function isPanelId(value: unknown): value is string {
  return typeof value === 'string' && PANEL_ID.test(value);
}

/** The plan, panel by panel, against the menu. */
export function validatePanelPlan(plan: PanelPlan, ask: string, context: ValidationContext = {}, now: () => number = Date.now): PlanValidation {
  const refused: PlanValidation['refused'] = [];
  const panels: PanelDef[] = [];
  plan.panels.forEach((entry, index) => {
    if (panels.length >= MAX_PANELS) {
      refused.push({ index, reason: 'more than ' + MAX_PANELS + ' panels' });
      return;
    }
    let params: unknown;
    try {
      params = JSON.parse(entry.paramsJson === '' ? '{}' : entry.paramsJson);
    } catch {
      refused.push({ index, reason: 'parameters are not JSON' });
      return;
    }
    const checked = validatePanelDef({ title: entry.title, type: entry.type, template: entry.template, params }, context);
    if (checked.ok) panels.push(checked.panel);
    else refused.push({ index, reason: checked.reason });
  });
  if (panels.length === 0) return { refused };
  const title = printable(plan.title, 80) || 'Panel';
  return {
    spec: { version: 1, id: panelId(title), title, ask: printable(ask, 300), createdAt: new Date(now()).toISOString(), panels },
    refused,
  };
}

function menuText(context: ValidationContext): string {
  const NL = String.fromCharCode(10);
  const lines = Object.entries(TEMPLATES).map(
    ([name, t]) => '- ' + name + ' (' + t.types.join('/') + '): ' + t.describe + (t.params.length === 0 ? '. No parameters.' : '. Parameters: ' + t.params.join(', ') + '.'),
  );
  return [
    'Templates:',
    ...lines,
    'Parameter values: service is a lower-case service name' + ((context.services ?? []).length > 0 ? ' from: ' + (context.services ?? []).join(', ') : '') + '; window is one of ' + WINDOWS.join(', ') + '; check is the name of an uptime check.',
  ].join(NL);
}

/** Ask the model for a plan and check it. Throws SupervisorError from the provider. */
export async function planPanels(provider: LlmProvider, ask: string, context: ValidationContext = {}, now: () => number = Date.now): Promise<PlanValidation> {
  const response = await provider.structured({
    schemaName: 'panel_plan',
    schema: PanelPlanSchema,
    system: [
      'You build a small dashboard for an operator from a fixed menu. You never write a query: you pick templates and give their parameters.',
      'Use only template names from the menu, only the types each lists, and only the parameters each takes. At most ' + MAX_PANELS + ' panels.',
      menuText(context),
    ].join(String.fromCharCode(10)),
    user: 'The operator asked:' + String.fromCharCode(10) + fence(printable(ask, 300), 'panel request'),
    maxTokens: 800,
    timeoutMs: 30_000,
    what: 'plan the panels',
  });
  if (response.parsed === undefined) return { refused: [{ index: -1, reason: 'the model gave no plan (' + response.stopReason + ')' }] };
  return validatePanelPlan(response.parsed, ask, context, now);
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

export const PANELS_DIRNAME = 'panels';

const SpecSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(PANEL_ID),
  title: z.string().max(80),
  ask: z.string().max(300),
  createdAt: z.string(),
  panels: z.array(z.unknown()).min(1).max(MAX_PANELS),
});

export class PanelStore {
  readonly dir: string;

  constructor(stateDir: string, private readonly maxSaved = 50) {
    this.dir = path.join(stateDir, PANELS_DIRNAME);
  }

  save(spec: PanelSpec): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!isPanelId(spec.id)) throw new Error('not a panel id');
    const existing = this.list();
    if (existing.length >= this.maxSaved && !existing.some((s) => s.id === spec.id)) {
      throw new Error('panels.max_saved (' + this.maxSaved + ') reached; delete one from .vigyl/panels first');
    }
    fs.writeFileSync(path.join(this.dir, spec.id + '.json'), JSON.stringify(spec, null, 2), { mode: 0o600 });
  }

  /** A saved spec, re-validated panel by panel (the file may have been edited by hand). */
  get(id: string, context: ValidationContext = {}): PanelSpec | undefined {
    if (!isPanelId(id)) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(this.dir, id + '.json'), 'utf8'));
    } catch {
      return undefined;
    }
    const shape = SpecSchema.safeParse(parsed);
    if (!shape.success || shape.data.id !== id) return undefined;
    const panels: PanelDef[] = [];
    for (const raw of shape.data.panels) {
      const checked = validatePanelDef(raw, context);
      if (!checked.ok) return undefined;
      panels.push(checked.panel);
    }
    return { version: 1, id, title: shape.data.title, ask: shape.data.ask, createdAt: shape.data.createdAt, panels };
  }

  list(context: ValidationContext = {}): PanelSpec[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    return names
      .filter((name) => name.endsWith('.json'))
      .map((name) => this.get(name.slice(0, -5), context))
      .filter((spec): spec is PanelSpec => spec !== undefined)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

export interface SeriesReading {
  latest?: number;
  /** Oldest first. */
  series?: number[];
}

/** The daemon's data, read-only. Any of them may be absent: that panel says so. */
export interface PanelFetchers {
  health?(): Promise<{ cpuPercent: number; memoryPercent: number; diskPercent?: number }>;
  uptime?(): ReadonlyArray<{ name: string; upPercent24h?: number; last?: { up: boolean } }>;
  incidents?(): ReadonlyArray<{ id: string; title: string; severity: string; status: string; service?: string }>;
  deploys?(): ReadonlyArray<{ at: number; what: string; status: string }>;
  prometheus?(query: string, windowSeconds: number): Promise<SeriesReading>;
  datadog?(query: string, windowSeconds: number): Promise<SeriesReading>;
}

export interface PanelValue {
  label: string;
  value: number | string;
  unit: string;
  /** What this number is based on. Always set. */
  source: string;
}

export interface ResolvedPanel {
  panel: PanelDef;
  status: 'ok' | 'unavailable';
  /** Why it is unavailable. */
  reason?: string;
  source: string;
  /** The query that was sent, for prometheus and datadog. */
  query?: string;
  values: PanelValue[];
  series?: number[];
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export async function resolvePanel(panel: PanelDef, fetchers: PanelFetchers): Promise<ResolvedPanel> {
  const def = TEMPLATES[panel.template];
  const source = sourceLabel(panel);
  const unavailable = (reason: string, query?: string): ResolvedPanel => ({ panel, status: 'unavailable', reason, source, ...(query === undefined ? {} : { query }), values: [] });
  if (def === undefined) return unavailable('unknown template');
  const one = (label: string, value: number | string, unit = def.unit): PanelValue => ({ label, value: typeof value === 'number' ? round(value) : value, unit, source });
  try {
    switch (def.source) {
      case 'health': {
        if (fetchers.health === undefined) return unavailable('health checks are not available');
        const h = await fetchers.health();
        const value = panel.template === 'health.cpu' ? h.cpuPercent : panel.template === 'health.memory' ? h.memoryPercent : h.diskPercent;
        if (value === undefined) return unavailable('no reading');
        return { panel, status: 'ok', source, values: [one(panel.title, value)] };
      }
      case 'uptime': {
        if (fetchers.uptime === undefined) return unavailable('built-in uptime checks are not configured');
        const rows = fetchers.uptime().filter((row) => panel.params.check === undefined || row.name === panel.params.check);
        if (rows.length === 0) return unavailable(panel.params.check === undefined ? 'no uptime checks' : 'no uptime check named ' + panel.params.check);
        return {
          panel,
          status: 'ok',
          source,
          values: rows.slice(0, 20).map((row) => one(row.name + (row.last === undefined ? '' : row.last.up ? ' (up)' : ' (down)'), row.upPercent24h ?? 'no data')),
        };
      }
      case 'incidents': {
        if (fetchers.incidents === undefined) return unavailable('incidents are not available');
        const open = fetchers.incidents().filter((i) => i.status !== 'resolved' && (panel.params.service === undefined || i.service === panel.params.service));
        if (panel.type === 'stat') return { panel, status: 'ok', source, values: [one(panel.title, open.length)] };
        return { panel, status: 'ok', source, values: open.slice(0, 20).map((i) => one(i.severity + ' ' + i.title.slice(0, 60), i.status, '')) };
      }
      case 'deploys': {
        if (fetchers.deploys === undefined) return unavailable('deploy history is not available');
        const rows = fetchers.deploys().slice(0, 10);
        if (panel.type === 'stat') return { panel, status: 'ok', source, values: [one(panel.title, rows.length)] };
        return { panel, status: 'ok', source, values: rows.map((d) => one(new Date(d.at).toISOString().slice(0, 16).replace('T', ' ') + ' ' + d.what.slice(0, 60), d.status, '')) };
      }
      case 'prometheus':
      case 'datadog': {
        const query = panelQuery(panel);
        const fetch = def.source === 'prometheus' ? fetchers.prometheus : fetchers.datadog;
        if (query === undefined) return unavailable('missing parameters');
        if (fetch === undefined) return unavailable((def.source === 'prometheus' ? 'Prometheus' : 'Datadog') + ' is not configured (its MCP server is not connected)', query);
        const reading = await fetch(query, WINDOW_SECONDS[panel.params.window ?? '1h']);
        if (reading.latest === undefined) return unavailable('no data for this query', query);
        return {
          panel,
          status: 'ok',
          source,
          query,
          values: [one(panel.title, reading.latest)],
          ...(reading.series === undefined ? {} : { series: reading.series.slice(-120).map(round) }),
        };
      }
    }
  } catch (err) {
    return unavailable('the source failed: ' + printable(err instanceof Error ? err.message : String(err), 120));
  }
}

export function resolvePanels(spec: PanelSpec, fetchers: PanelFetchers): Promise<ResolvedPanel[]> {
  return Promise.all(spec.panels.map((panel) => resolvePanel(panel, fetchers)));
}

/** The latest number and a short series from a fenced read-tool result (prom_query, datadog_query_metrics). */
export function readingFromToolJson(value: unknown): SeriesReading {
  const numbers: number[] = [];
  const visit = (node: unknown, depth: number): void => {
    if (depth > 8 || numbers.length > 500) return;
    if (Array.isArray(node)) {
      // A Prometheus [time, "value"] pair or a Datadog [time, value] point.
      if (node.length === 2 && typeof node[0] === 'number') {
        const v = typeof node[1] === 'string' ? Number(node[1]) : node[1];
        if (typeof v === 'number' && Number.isFinite(v)) {
          numbers.push(v);
          return;
        }
      }
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node === 'object' && node !== null) for (const item of Object.values(node)) visit(item, depth + 1);
  };
  visit(value, 0);
  if (numbers.length === 0) return {};
  return { latest: numbers[numbers.length - 1], series: numbers };
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

/** For the app and chats: every value with its source. */
export function panelsText(spec: PanelSpec, resolved: readonly ResolvedPanel[]): string {
  const NL = String.fromCharCode(10);
  const lines = [spec.title];
  for (const r of resolved) {
    if (r.status === 'unavailable') {
      lines.push('- ' + r.panel.title + ': unavailable (' + (r.reason ?? '') + ') [' + r.source + ']');
      continue;
    }
    for (const v of r.values) lines.push('- ' + v.label + ': ' + v.value + (v.unit === '' ? '' : ' ' + v.unit) + ' [' + v.source + ']');
  }
  return lines.join(NL);
}

function sparkline(series: readonly number[]): string {
  const width = 240;
  const height = 48;
  if (series.length < 2) return '';
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = max - min === 0 ? 1 : max - min;
  const points = series
    .map((v, i) => (i * (width / (series.length - 1))).toFixed(1) + ',' + (height - ((v - min) / span) * (height - 4) - 2).toFixed(1))
    .join(' ');
  return '<svg class="spark" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="trend"><polyline fill="none" stroke="currentColor" stroke-width="2" points="' + points + '"/></svg>';
}

/** One panel set as HTML for the dashboard: no script, every number with its source. */
export function renderPanelsBody(spec: PanelSpec, resolved: readonly ResolvedPanel[]): string {
  const cards = resolved.map((r) => {
    const head = '<div class="meta">' + escapeHtml(r.panel.title) + ' &middot; ' + escapeHtml(r.panel.type) + '</div>';
    if (r.status === 'unavailable') {
      return '<div class="row">' + head + '<p>Unavailable: ' + escapeHtml(r.reason ?? '') + '</p><div class="meta">source: ' + escapeHtml(r.source) + '</div></div>';
    }
    let body: string;
    if (r.panel.type === 'stat' || r.panel.type === 'timeseries') {
      const v = r.values[0];
      body = '<p><strong>' + escapeHtml(v === undefined ? '-' : String(v.value)) + '</strong> ' + escapeHtml(v?.unit ?? '') + '</p>' + (r.series === undefined ? '' : sparkline(r.series));
    } else {
      body = '<table>' + r.values.map((v) => '<tr><td>' + escapeHtml(v.label) + '</td><td>' + escapeHtml(String(v.value)) + (v.unit === '' ? '' : ' ' + escapeHtml(v.unit)) + '</td></tr>').join('') + '</table>';
    }
    return '<div class="row">' + head + body + '<div class="meta">source: ' + escapeHtml(r.source) + (r.query === undefined ? '' : ' &middot; query: <code>' + escapeHtml(r.query) + '</code>') + '</div></div>';
  });
  return [
    '<p><a href="/panels">&larr; panels</a></p>',
    '<h1>' + escapeHtml(spec.title) + '</h1>',
    '<p class="note">Asked: ' + escapeHtml(spec.ask) + '. Built from fixed templates; every number shows its source.</p>',
    ...cards,
  ].join(String.fromCharCode(10));
}

export function renderPanelListBody(specs: readonly PanelSpec[]): string {
  return [
    '<p><a href="/">&larr; history</a></p>',
    '<h1>Saved panels</h1>',
    '<p class="note">Made with /panel in the app. Read-only.</p>',
    specs.length === 0
      ? '<p>No saved panels yet.</p>'
      : '<ul>' + specs.map((s) => '<li><a href="/panels/' + escapeHtml(s.id) + '">' + escapeHtml(s.title) + '</a> <span class="meta">' + escapeHtml(s.createdAt) + '</span></li>').join('') + '</ul>',
  ].join(String.fromCharCode(10));
}

// ---------------------------------------------------------------------------
// The service the WebSocket server and the dashboard use
// ---------------------------------------------------------------------------

export interface PanelServiceOptions {
  stateDir: string;
  provider?: LlmProvider;
  fetchers: PanelFetchers;
  services?: readonly string[];
  maxSaved?: number;
  now?: () => number;
}

export type PanelOutcome =
  | { status: 'panel'; spec: PanelSpec; resolved: ResolvedPanel[]; refused: PlanValidation['refused']; text: string }
  | { status: 'refused'; message: string; refused?: PlanValidation['refused'] };

export class PanelService {
  readonly store: PanelStore;

  constructor(private readonly options: PanelServiceOptions) {
    this.store = new PanelStore(options.stateDir, options.maxSaved);
  }

  private get context(): ValidationContext {
    return { services: this.options.services ?? [] };
  }

  /** "/panel show me checkout health": plan, check, save, read. */
  async create(ask: string): Promise<PanelOutcome> {
    const provider = this.options.provider;
    if (provider === undefined) return { status: 'refused', message: 'No model is configured for panels.' };
    if (ask.trim() === '') return { status: 'refused', message: 'Say what the panel should show: /panel checkout health.' };
    const plan = await planPanels(provider, ask, this.context, this.options.now);
    if (plan.spec === undefined) {
      return { status: 'refused', message: 'No panel could be built from the fixed templates: ' + plan.refused.map((r) => r.reason).join('; ') + '.', refused: plan.refused };
    }
    this.store.save(plan.spec);
    const resolved = await resolvePanels(plan.spec, this.options.fetchers);
    return { status: 'panel', spec: plan.spec, resolved, refused: plan.refused, text: panelsText(plan.spec, resolved) };
  }

  async show(id: string): Promise<PanelOutcome> {
    const spec = this.store.get(id, this.context);
    if (spec === undefined) return { status: 'refused', message: 'No saved panel with that id.' };
    const resolved = await resolvePanels(spec, this.options.fetchers);
    return { status: 'panel', spec, resolved, refused: [], text: panelsText(spec, resolved) };
  }

  list(): PanelSpec[] {
    return this.store.list(this.context);
  }
}
