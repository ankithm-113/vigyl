/**
 * The status page generator (Month 13, feature 29): `vigyl status-page build`
 * writes index.html and status.json into <workspace>/.vigyl/status-page/.
 *
 * Public by design, so private by construction:
 *   - Only the services in status_page.services appear, under their public
 *     names. An incident counts for a service when its own service is one of
 *     that entry's incident_services (or the public name). An incident with
 *     no listed service is left off the page entirely.
 *   - An incident shows its public title when one is set, otherwise a generic
 *     line from its impact ("Partial outage"). Its internal title, notes,
 *     owner, commands and alerts are never read into the page.
 *   - Every text value that reaches the page (public names, public titles,
 *     the page title) is checked for every private string it knows (monitor
 *     service URLs and hosts, the workspace path, this machine's hostname,
 *     MCP server commands and URLs), and any it finds is replaced, so even a
 *     public title typed with an internal hostname in it does not leak.
 *
 * Uptime: from health history when the caller has it (samples of a service
 * up or down); otherwise from incident time, where SEV1 and SEV2 count as
 * down. The daemon does not keep health history yet, so today it is the
 * incident estimate, and status.json says which one was used.
 *
 * Hosting at status.vigyl.dev/<slug> comes later, with the billing server
 * (board X-10). exportStatusPageForHosting() is the seam it will call; it is
 * not called by anything here and nothing is uploaded.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import type { StatusPageConfig } from './config';
import { cleanIncidentText, writeFileAtomic, type Incident, type IncidentSeverity } from './incidents';

export const STATUS_PAGE_DIRNAME = 'status-page';
const NL = String.fromCharCode(10);
const DAY_MS = 86_400_000;
const HIDDEN = '[hidden]';

export const SERVICE_STATES = ['operational', 'degraded', 'partial_outage', 'major_outage'] as const;
export type ServiceState = (typeof SERVICE_STATES)[number];

const STATE_LABEL: Record<ServiceState, string> = {
  operational: 'Operational',
  degraded: 'Degraded performance',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
};

const STATE_RANK: Record<ServiceState, number> = { operational: 0, degraded: 1, partial_outage: 2, major_outage: 3 };

export function severityState(severity: IncidentSeverity): ServiceState {
  if (severity === 'SEV1') return 'major_outage';
  if (severity === 'SEV2') return 'partial_outage';
  return 'degraded';
}

export interface HealthSample {
  /** epoch ms */
  at: number;
  /** The internal service name, as monitor.services calls it. */
  service: string;
  up: boolean;
}

export interface StatusPageDay {
  date: string;
  state: ServiceState;
}

export interface StatusPageService {
  name: string;
  state: ServiceState;
  /** Percent over the window, two decimals. */
  uptime: number;
  days: StatusPageDay[];
}

export interface StatusPageIncident {
  id: string;
  title: string;
  impact: ServiceState;
  status: string;
  startedAt: string;
  resolvedAt?: string;
  services: string[];
}

export interface StatusPageData {
  version: 1;
  title: string;
  generatedAt: string;
  overall: ServiceState;
  windowDays: number;
  uptimeSource: 'health' | 'incidents';
  services: StatusPageService[];
  incidents: StatusPageIncident[];
}

/** What must never appear on the page. Strings shorter than 4 characters are ignored. */
export interface PrivateStrings {
  values: string[];
}

/** Collect the private strings a config knows about. */
export function privateStringsFromConfig(config: {
  workspace_root?: string;
  monitor?: { services?: ReadonlyArray<{ name: string; url?: string; host?: string }> };
  mcp_servers?: ReadonlyArray<{ command: string; args?: readonly string[] }>;
}, extra: readonly string[] = []): PrivateStrings {
  const values: string[] = [...extra];
  if (config.workspace_root !== undefined) values.push(config.workspace_root);
  try {
    values.push(os.hostname());
  } catch {
    // No hostname to hide.
  }
  for (const service of config.monitor?.services ?? []) {
    if (service.host !== undefined) values.push(service.host);
    if (service.url !== undefined) {
      values.push(service.url);
      try {
        values.push(new URL(service.url).host, new URL(service.url).hostname);
      } catch {
        // Not a URL; the raw value is enough.
      }
    }
  }
  for (const server of config.mcp_servers ?? []) {
    values.push(server.command);
    for (const arg of server.args ?? []) if (arg.includes('://') || arg.includes('.')) values.push(arg);
  }
  return { values: [...new Set(values.map((value) => value.trim()).filter((value) => value.length >= 4))] };
}

/** Replace every private string, longest first, case-insensitively. */
export function scrubPrivate(text: string, secrets: PrivateStrings): string {
  let out = text;
  for (const value of [...secrets.values].sort((a, b) => b.length - a.length)) {
    const lower = value.toLowerCase();
    let index = out.toLowerCase().indexOf(lower);
    while (index !== -1) {
      out = out.slice(0, index) + HIDDEN + out.slice(index + value.length);
      index = out.toLowerCase().indexOf(lower, index + HIDDEN.length);
    }
  }
  return out;
}

function publicServicesFor(incident: Incident, config: StatusPageConfig): string[] {
  if (incident.service === undefined) return [];
  const service = incident.service.toLowerCase();
  return config.services
    .filter((entry) => (entry.incident_services.length === 0 ? [entry.name] : entry.incident_services).some((name) => name.toLowerCase() === service))
    .map((entry) => entry.name);
}

function overlap(start: number, end: number, from: number, to: number): number {
  return Math.max(0, Math.min(end, to) - Math.max(start, from));
}

export interface BuildStatusPageOptions {
  now?: Date;
  health?: readonly HealthSample[];
  privateStrings?: PrivateStrings;
}

/** Turn incidents into the page's data. Pure: nothing is read or written. */
export function buildStatusPageData(
  incidents: readonly Incident[],
  config: StatusPageConfig,
  options: BuildStatusPageOptions = {},
): StatusPageData {
  const now = options.now ?? new Date();
  const days = config.history_days;
  const to = now.getTime();
  const from = to - days * DAY_MS;
  const secrets = options.privateStrings ?? { values: [] };
  const safe = (value: string, limit: number): string => scrubPrivate(cleanIncidentText(value, limit), secrets);

  const relevant = incidents
    .map((incident) => ({ incident, services: publicServicesFor(incident, config) }))
    .filter(({ incident, services }) => {
      if (services.length === 0) return false;
      const end = incident.resolvedAt === undefined ? to : Date.parse(incident.resolvedAt);
      return end >= from;
    });

  const useHealth = (options.health ?? []).length > 0;
  const services: StatusPageService[] = config.services.map((entry) => {
    const mine = relevant.filter(({ services: names }) => names.includes(entry.name)).map(({ incident }) => incident);
    const open = mine.filter((incident) => incident.status !== 'resolved');
    const state = open.reduce<ServiceState>((worst, incident) => {
      const next = severityState(incident.severity);
      return STATE_RANK[next] > STATE_RANK[worst] ? next : worst;
    }, 'operational');

    const dayList: StatusPageDay[] = [];
    for (let index = days - 1; index >= 0; index--) {
      const dayEnd = to - index * DAY_MS;
      const dayStart = dayEnd - DAY_MS;
      let dayState: ServiceState = 'operational';
      for (const incident of mine) {
        const end = incident.resolvedAt === undefined ? to : Date.parse(incident.resolvedAt);
        if (overlap(Date.parse(incident.startedAt), end, dayStart, dayEnd) <= 0) continue;
        const next = severityState(incident.severity);
        if (STATE_RANK[next] > STATE_RANK[dayState]) dayState = next;
      }
      dayList.push({ date: new Date(dayEnd).toISOString().slice(0, 10), state: dayState });
    }

    let uptime: number;
    if (useHealth) {
      const names = new Set((entry.incident_services.length === 0 ? [entry.name] : entry.incident_services).map((name) => name.toLowerCase()));
      const samples = (options.health ?? []).filter((sample) => names.has(sample.service.toLowerCase()) && sample.at >= from && sample.at <= to);
      uptime = samples.length === 0 ? 100 : (100 * samples.filter((sample) => sample.up).length) / samples.length;
    } else {
      let down = 0;
      for (const incident of mine) {
        if (incident.severity !== 'SEV1' && incident.severity !== 'SEV2') continue;
        const end = incident.resolvedAt === undefined ? to : Date.parse(incident.resolvedAt);
        down += overlap(Date.parse(incident.startedAt), end, from, to);
      }
      uptime = 100 * (1 - Math.min(down, to - from) / (to - from));
    }
    return { name: safe(entry.name, 64), state, uptime: Math.floor(uptime * 100) / 100, days: dayList };
  });

  const overall = services.reduce<ServiceState>((worst, service) => (STATE_RANK[service.state] > STATE_RANK[worst] ? service.state : worst), 'operational');

  const pageIncidents: StatusPageIncident[] = relevant
    .sort((a, b) => Date.parse(b.incident.startedAt) - Date.parse(a.incident.startedAt))
    .map(({ incident, services: names }) => {
      const impact = severityState(incident.severity);
      return {
        id: incident.id,
        // Never the internal title: the public one, or a line from the impact.
        title: safe(incident.publicTitle ?? STATE_LABEL[impact], 120),
        impact,
        status: incident.status,
        startedAt: incident.startedAt,
        ...(incident.resolvedAt === undefined ? {} : { resolvedAt: incident.resolvedAt }),
        services: names.map((name) => safe(name, 64)),
      };
    });

  return {
    version: 1,
    title: safe(config.title, 80),
    generatedAt: now.toISOString(),
    overall,
    windowDays: days,
    uptimeSource: useHealth ? 'health' : 'incidents',
    services,
    incidents: pageIncidents,
  };
}

function escapeHtml(value: string): string {
  return value
    .split('&').join('&amp;')
    .split('<').join('&lt;')
    .split('>').join('&gt;')
    .split('"').join('&quot;')
    .split("'").join('&#39;');
}

const STATE_COLOR: Record<ServiceState, string> = {
  operational: 'var(--ok)',
  degraded: 'var(--warn)',
  partial_outage: 'var(--bad)',
  major_outage: 'var(--down)',
};

/** A static page: no scripts, no external requests, light and dark. */
export function renderStatusPageHtml(data: StatusPageData): string {
  const css = [
    ':root{--bg:#ffffff;--fg:#1b1f24;--muted:#5b6470;--line:#e3e6ea;--ok:#1f9d55;--warn:#d4a017;--bad:#e07b00;--down:#d12c2c;}',
    '@media (prefers-color-scheme: dark){:root{--bg:#111418;--fg:#e8eaed;--muted:#9aa3ad;--line:#2a3038;}}',
    'body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;}',
    'main{max-width:760px;margin:0 auto;padding:24px 16px;}',
    'h1{font-size:22px;margin:0 0 16px;}h2{font-size:17px;margin:28px 0 8px;}',
    '.overall{padding:12px 16px;border-radius:8px;color:#fff;font-weight:600;}',
    '.svc{border-top:1px solid var(--line);padding:12px 0;}',
    '.row{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;}',
    '.bars{display:flex;gap:1px;margin-top:8px;height:24px;}',
    '.bars span{flex:1;border-radius:1px;min-width:1px;}',
    '.muted{color:var(--muted);font-size:13px;}',
    '.inc{border-top:1px solid var(--line);padding:10px 0;}',
  ].join('');
  const services = data.services
    .map((service) => {
      const bars = service.days
        .map((day) => '<span title="' + escapeHtml(day.date + ': ' + STATE_LABEL[day.state]) + '" style="background:' + STATE_COLOR[day.state] + '"></span>')
        .join('');
      return (
        '<div class="svc"><div class="row"><strong>' + escapeHtml(service.name) + '</strong><span>' +
        escapeHtml(STATE_LABEL[service.state]) + '</span></div><div class="bars">' + bars + '</div><div class="muted">' +
        escapeHtml(service.uptime.toFixed(2) + '% uptime over ' + data.windowDays + ' days') + '</div></div>'
      );
    })
    .join(NL);
  const incidents =
    data.incidents.length === 0
      ? '<p class="muted">No incidents in the last ' + data.windowDays + ' days.</p>'
      : data.incidents
          .map(
            (incident) =>
              '<div class="inc"><div class="row"><strong>' + escapeHtml(incident.title) + '</strong><span>' + escapeHtml(incident.status) +
              '</span></div><div class="muted">' +
              escapeHtml(
                incident.services.join(', ') + ' - ' + STATE_LABEL[incident.impact] + ' - started ' + incident.startedAt.slice(0, 16).replace('T', ' ') + ' UTC' +
                  (incident.resolvedAt === undefined ? '' : ', resolved ' + incident.resolvedAt.slice(0, 16).replace('T', ' ') + ' UTC'),
              ) +
              '</div></div>',
          )
          .join(NL);
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>' + escapeHtml(data.title) + '</title><style>' + css + '</style></head><body><main>',
    '<h1>' + escapeHtml(data.title) + '</h1>',
    '<div class="overall" style="background:' + STATE_COLOR[data.overall] + '">' +
      escapeHtml(data.overall === 'operational' ? 'All systems operational' : STATE_LABEL[data.overall]) + '</div>',
    '<h2>Services</h2>',
    services === '' ? '<p class="muted">No public services configured.</p>' : services,
    '<h2>Incidents</h2>',
    incidents,
    '<p class="muted">Updated ' + escapeHtml(data.generatedAt.slice(0, 16).replace('T', ' ')) + ' UTC</p>',
    '</main></body></html>',
    '',
  ].join(NL);
}

export interface StatusPageFiles {
  html: string;
  json: string;
}

/**
 * Render both files. Every free-text value was scrubbed when the data was
 * built; the rest is enums, dates and generated ids. No pass over the whole
 * output: a hostname that happens to be a word such as "status" would break
 * the markup and the JSON keys.
 */
export function renderStatusPage(data: StatusPageData): StatusPageFiles {
  return { html: renderStatusPageHtml(data), json: JSON.stringify(data, null, 2) + NL };
}

export function statusPageDir(stateDir: string): string {
  return path.join(stateDir, STATUS_PAGE_DIRNAME);
}

/** Write index.html and status.json (0600, atomically). Returns the folder. */
export function writeStatusPage(stateDir: string, files: StatusPageFiles): string {
  const dir = statusPageDir(stateDir);
  writeFileAtomic(path.join(dir, 'index.html'), files.html);
  writeFileAtomic(path.join(dir, 'status.json'), files.json);
  return dir;
}

export interface StatusPageHostingBundle {
  slug: string;
  files: Array<{ path: 'index.html' | 'status.json'; contentType: string; body: string }>;
}

const SLUG_PATTERN = new RegExp('^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$');

/**
 * For later: what the billing server will take to host the page at
 * status.vigyl.dev/<slug> (board X-10). Builds the upload bundle only; it
 * sends nothing and nothing calls it yet.
 */
export function exportStatusPageForHosting(slug: string, files: StatusPageFiles): StatusPageHostingBundle {
  if (!SLUG_PATTERN.test(slug)) throw new Error('A status page slug is 1-40 lower-case letters, digits or dashes.');
  return {
    slug,
    files: [
      { path: 'index.html', contentType: 'text/html; charset=utf-8', body: files.html },
      { path: 'status.json', contentType: 'application/json', body: files.json },
    ],
  };
}
