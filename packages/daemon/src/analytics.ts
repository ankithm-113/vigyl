/**
 * Team analytics (Month 16, feature 56): MTTR, self-heal success, approval
 * latency, the services that fail most, and per-person counts, computed on
 * this machine from what it already keeps: the audit log (.vigyl/audit) and
 * the incidents (.vigyl/incidents). Nothing is sent anywhere.
 *
 * Honesty rules:
 *
 *   - every metric says how many data points it used, and with fewer than
 *     MIN_DATA_POINTS it shows "not enough data" instead of a number;
 *   - "estimated time saved" exists only when the operator sets
 *     analytics.minutes_per_heal, and is always labelled as their own
 *     assumption times a counted number of heals. With the default 0 it is
 *     not shown at all. Nothing here invents a figure.
 *
 * Definitions (also in docs/ANALYTICS.md):
 *
 *   - MTTR: incidents resolved in the window, startedAt to resolvedAt.
 *   - self-heal: command_run entries with attempts > 1 (a patch was written
 *     and the command re-run): completed = healed, failed = gave up. The same
 *     rule the daemon's own counters use.
 *   - approval latency: approval_requested to its decision (approval_granted
 *     or approval_denied), paired by detail.approvalRef (Month 16); older
 *     entries without it pair with the next decision by the same actor on the
 *     same target. Claims that failed (expired, unknown) are not decisions.
 *   - median: the middle value (the mean of the two middle values for an even
 *     count). p90: nearest rank, the value at position ceil(0.9 * n).
 */
import type { AuditEntry } from './audit-log';
import { approvalRef } from './audit-log';
import { escapeHtml } from './dashboard-shared';
import type { Incident } from './incidents';

export const MIN_DATA_POINTS = 5;
export const DEFAULT_ANALYTICS_DAYS = 30;
export const MAX_ANALYTICS_DAYS = 3650;
export const TOP_SERVICES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const NL = String.fromCharCode(10);
const SERVICE_DOWN = 'Service down: ';

export interface DurationMetric {
  points: number;
  enough: boolean;
  medianMs?: number;
  p90Ms?: number;
}

export interface SelfHealMetric {
  points: number;
  enough: boolean;
  healed: number;
  gaveUp: number;
  /** healed / points, 0..1; only with enough data. */
  rate?: number;
}

export interface ChannelLatency extends DurationMetric {
  channel: string;
}

export interface ServiceFailures {
  service: string;
  incidents: number;
  alerts: number;
}

export interface PersonCounts {
  /** The owner key. Never shown whole: use label. */
  owner: string;
  label: string;
  requests: number;
  commandsRun: number;
  approvalsRequested: number;
  approvalsDecided: number;
  approvalsGranted: number;
  approvalsDenied: number;
}

export interface TimeSavedAssumption {
  /** Always true: this number is the operator's assumption, not a measurement. */
  assumption: true;
  minutesPerHeal: number;
  heals: number;
  minutes: number;
}

export interface TeamAnalytics {
  days: number;
  since: string;
  until: string;
  minPoints: number;
  mttr: DurationMetric;
  selfHeal: SelfHealMetric;
  approvalLatency: DurationMetric & { byChannel: ChannelLatency[] };
  topFailingServices: { points: number; enough: boolean; services: ServiceFailures[] };
  perPerson: PersonCounts[];
  /** Only when analytics.minutes_per_heal > 0. */
  timeSaved?: TimeSavedAssumption;
}

export interface AnalyticsInput {
  audit: readonly AuditEntry[];
  incidents: readonly Incident[];
  now: number;
  days?: number;
  minutesPerHeal?: number;
  /** How an owner key is shown (team-usage ownerLabel). Owner keys are never shown whole. */
  label: (owner: string) => string;
}

/** The middle value; the mean of the two middle values for an even count. */
export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** Nearest-rank percentile, p in (0, 1]. */
export function percentile(values: readonly number[], p: number): number | undefined {
  if (values.length === 0 || !(p > 0 && p <= 1)) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(p * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

function durations(values: readonly number[], minPoints: number): DurationMetric {
  const enough = values.length >= minPoints;
  if (!enough) return { points: values.length, enough };
  return { points: values.length, enough, medianMs: median(values) ?? 0, p90Ms: percentile(values, 0.9) ?? 0 };
}

/** Which channel an owner key came from, when its prefix shows it. */
export function channelOf(owner: string): string {
  if (/^-?[0-9]+$/.test(owner)) return 'telegram';
  if (owner.startsWith('slack:')) return 'slack';
  if (owner.startsWith('saml:')) return 'dashboard (SSO)';
  if (owner.startsWith('dashboard:')) return 'dashboard';
  if (owner.startsWith('webhook:')) return 'webhook';
  if (owner.startsWith('api:')) return 'api';
  if (owner.startsWith('whatsapp:')) return 'whatsapp';
  if (owner.startsWith('email:')) return 'email';
  if (owner === 'system' || owner === 'terminal') return 'system';
  if (/^[0-9a-f]{16,}$/i.test(owner)) return 'app';
  return 'other';
}

function inWindow(at: number, since: number, until: number): boolean {
  return Number.isFinite(at) && at >= since && at <= until;
}

function detailString(entry: AuditEntry, key: string): string | undefined {
  const value = entry.detail[key];
  return typeof value === 'string' ? value : undefined;
}

function serviceFromAlert(text: string, fallback: string | undefined): string | undefined {
  const at = text.indexOf(SERVICE_DOWN);
  if (at !== -1) {
    const rest = text.slice(at + SERVICE_DOWN.length);
    const name = rest.split(' ')[0] ?? '';
    if (name !== '') return name;
  }
  return fallback;
}

/** Compute every metric. Pure: same input, same output. */
export function computeAnalytics(input: AnalyticsInput): TeamAnalytics {
  const days = Math.min(MAX_ANALYTICS_DAYS, Math.max(1, Math.floor(input.days ?? DEFAULT_ANALYTICS_DAYS)));
  const until = input.now;
  const since = until - days * DAY_MS;
  const entries = input.audit.filter((entry) => inWindow(Date.parse(entry.at), since, until));

  // MTTR
  const repairs: number[] = [];
  for (const incident of input.incidents) {
    if (incident.resolvedAt === undefined) continue;
    const start = Date.parse(incident.startedAt);
    const end = Date.parse(incident.resolvedAt);
    if (!Number.isFinite(start) || !inWindow(end, since, until) || end < start) continue;
    repairs.push(end - start);
  }

  // Self-heal
  let healed = 0;
  let gaveUp = 0;
  for (const entry of entries) {
    if (entry.type !== 'command_run') continue;
    const attempts = entry.detail['attempts'];
    if (typeof attempts !== 'number' || attempts <= 1) continue;
    const status = detailString(entry, 'status');
    if (status === 'completed') healed += 1;
    else if (status === 'failed') gaveUp += 1;
  }
  const healPoints = healed + gaveUp;
  const selfHeal: SelfHealMetric = {
    points: healPoints,
    enough: healPoints >= MIN_DATA_POINTS,
    healed,
    gaveUp,
    ...(healPoints >= MIN_DATA_POINTS ? { rate: healed / healPoints } : {}),
  };

  // Approval latency. Requests may come from before the window; decisions count when they fall in it.
  const sorted = [...input.audit].sort((a, b) => a.seq - b.seq || Date.parse(a.at) - Date.parse(b.at));
  const openByRef = new Map<string, AuditEntry>();
  const openByKey = new Map<string, AuditEntry[]>();
  const latencies: Array<{ ms: number; channel: string }> = [];
  for (const entry of sorted) {
    if (entry.type === 'approval_requested') {
      const ref = detailString(entry, 'approvalRef');
      if (ref !== undefined) openByRef.set(ref, entry);
      else {
        const key = entry.actor + NL + entry.target;
        const list = openByKey.get(key) ?? [];
        list.push(entry);
        openByKey.set(key, list);
      }
      continue;
    }
    if (entry.type !== 'approval_granted' && entry.type !== 'approval_denied') continue;
    if (entry.detail['failure'] !== undefined) continue;
    // A deny's target is the approval id itself, so its ref can be derived when the detail lacks one.
    const ref = detailString(entry, 'approvalRef') ?? (entry.type === 'approval_denied' ? approvalRef(entry.target) : undefined);
    let request: AuditEntry | undefined;
    if (ref !== undefined && openByRef.has(ref)) {
      request = openByRef.get(ref);
      openByRef.delete(ref);
    } else {
      const list = openByKey.get(entry.actor + NL + entry.target);
      request = list?.shift();
    }
    if (request === undefined) continue;
    const decidedAt = Date.parse(entry.at);
    const ms = decidedAt - Date.parse(request.at);
    if (!inWindow(decidedAt, since, until) || !Number.isFinite(ms) || ms < 0) continue;
    latencies.push({ ms, channel: channelOf(entry.actor) });
  }
  const channels = new Map<string, number[]>();
  for (const { ms, channel } of latencies) {
    const list = channels.get(channel) ?? [];
    list.push(ms);
    channels.set(channel, list);
  }
  const byChannel: ChannelLatency[] = [...channels.entries()]
    .map(([channel, values]) => ({ channel, ...durations(values, MIN_DATA_POINTS) }))
    .sort((a, b) => b.points - a.points || a.channel.localeCompare(b.channel));

  // Top failing services: incidents opened in the window, and the alerts captured on them.
  const services = new Map<string, ServiceFailures>();
  const slot = (service: string): ServiceFailures => {
    let row = services.get(service);
    if (row === undefined) {
      row = { service, incidents: 0, alerts: 0 };
      services.set(service, row);
    }
    return row;
  };
  let servicePoints = 0;
  const seenAlerts = new Set<string>();
  for (const incident of input.incidents) {
    if (incident.service !== undefined && inWindow(Date.parse(incident.startedAt), since, until)) {
      slot(incident.service).incidents += 1;
      servicePoints += 1;
    }
    for (const event of incident.events) {
      if (event.kind !== 'alert' || !inWindow(Date.parse(event.at), since, until)) continue;
      const service = serviceFromAlert(event.text, incident.service);
      if (service === undefined) continue;
      const key = (event.alertId ?? incident.id + ':' + event.id) + NL + service;
      if (seenAlerts.has(key)) continue;
      seenAlerts.add(key);
      slot(service).alerts += 1;
      servicePoints += 1;
    }
  }
  const top = [...services.values()]
    .sort((a, b) => b.incidents + b.alerts - (a.incidents + a.alerts) || a.service.localeCompare(b.service))
    .slice(0, TOP_SERVICES);

  // Per person: counts only.
  const people = new Map<string, PersonCounts>();
  const person = (owner: string): PersonCounts => {
    let row = people.get(owner);
    if (row === undefined) {
      row = { owner, label: input.label(owner), requests: 0, commandsRun: 0, approvalsRequested: 0, approvalsDecided: 0, approvalsGranted: 0, approvalsDenied: 0 };
      people.set(owner, row);
    }
    return row;
  };
  for (const entry of entries) {
    if (entry.actor === 'system') continue;
    if (entry.type === 'command_run') {
      const row = person(entry.actor);
      row.requests += 1;
      const status = detailString(entry, 'status');
      if (status === 'completed' || status === 'failed') row.commandsRun += 1;
    } else if (entry.type === 'approval_requested') {
      person(entry.actor).approvalsRequested += 1;
    } else if ((entry.type === 'approval_granted' || entry.type === 'approval_denied') && entry.detail['failure'] === undefined) {
      const row = person(entry.actor);
      row.approvalsDecided += 1;
      if (entry.type === 'approval_granted' && entry.outcome === 'success') row.approvalsGranted += 1;
      else row.approvalsDenied += 1;
    }
  }
  const perPerson = [...people.values()].sort((a, b) => b.requests - a.requests || a.label.localeCompare(b.label));

  const minutesPerHeal = input.minutesPerHeal ?? 0;
  const result: TeamAnalytics = {
    days,
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    minPoints: MIN_DATA_POINTS,
    mttr: durations(repairs, MIN_DATA_POINTS),
    selfHeal,
    approvalLatency: { ...durations(latencies.map((item) => item.ms), MIN_DATA_POINTS), byChannel },
    topFailingServices: { points: servicePoints, enough: servicePoints >= MIN_DATA_POINTS, services: servicePoints >= MIN_DATA_POINTS ? top : [] },
    perPerson,
  };
  if (minutesPerHeal > 0 && Number.isFinite(minutesPerHeal)) {
    result.timeSaved = { assumption: true, minutesPerHeal, heals: healed, minutes: healed * minutesPerHeal };
  }
  return result;
}

/** 95 s, 12.5 min, 3.2 h, 2.1 d. */
export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 120) return Math.round(seconds) + ' s';
  const minutes = seconds / 60;
  if (minutes < 120) return minutes.toFixed(1) + ' min';
  const hours = minutes / 60;
  if (hours < 48) return hours.toFixed(1) + ' h';
  return (hours / 24).toFixed(1) + ' d';
}

function points(count: number): string {
  return count + (count === 1 ? ' data point' : ' data points');
}

function notEnough(count: number, minPoints: number): string {
  return 'not enough data (' + points(count) + '; ' + minPoints + ' needed)';
}

export function durationLine(metric: DurationMetric, minPoints = MIN_DATA_POINTS): string {
  if (!metric.enough || metric.medianMs === undefined || metric.p90Ms === undefined) return notEnough(metric.points, minPoints);
  return 'median ' + formatDuration(metric.medianMs) + ', p90 ' + formatDuration(metric.p90Ms) + ' (' + points(metric.points) + ')';
}

export function selfHealLine(metric: SelfHealMetric, minPoints = MIN_DATA_POINTS): string {
  if (!metric.enough || metric.rate === undefined) return notEnough(metric.points, minPoints);
  return Math.round(metric.rate * 100) + '% healed (' + metric.healed + ' healed, ' + metric.gaveUp + ' gave up; ' + points(metric.points) + ')';
}

export function timeSavedLine(saved: TimeSavedAssumption): string {
  return (
    'Estimated time saved (an assumption, not a measurement): ' + saved.heals + ' successful heals x ' +
    saved.minutesPerHeal + ' min each (analytics.minutes_per_heal, your setting) = ' + formatDuration(saved.minutes * 60_000)
  );
}

/** The terminal report. */
export function formatAnalytics(result: TeamAnalytics): string {
  const lines = [
    'Team analytics, last ' + result.days + ' days (' + result.since.slice(0, 10) + ' to ' + result.until.slice(0, 10) + '), from this machine only',
    '',
    'MTTR (incident opened to resolved): ' + durationLine(result.mttr, result.minPoints),
    'Self-heal success: ' + selfHealLine(result.selfHeal, result.minPoints),
    'Approval latency (requested to decided): ' + durationLine(result.approvalLatency, result.minPoints),
  ];
  for (const channel of result.approvalLatency.byChannel) {
    lines.push('  ' + channel.channel + ': ' + durationLine(channel, result.minPoints));
  }
  lines.push('');
  if (!result.topFailingServices.enough) {
    lines.push('Top failing services: ' + notEnough(result.topFailingServices.points, result.minPoints));
  } else {
    lines.push('Top failing services (' + points(result.topFailingServices.points) + '):');
    for (const row of result.topFailingServices.services) {
      lines.push('  ' + row.service + ': ' + row.incidents + ' incidents, ' + row.alerts + ' alerts');
    }
  }
  lines.push('');
  if (result.perPerson.length === 0) lines.push('Per person: no commands or approvals in the window.');
  else {
    lines.push('Per person (counts only):');
    for (const row of result.perPerson) {
      lines.push(
        '  ' + row.label + ': ' + row.requests + ' requests, ' + row.commandsRun + ' commands run, ' +
          row.approvalsRequested + ' approvals requested, ' + row.approvalsGranted + ' approved, ' + row.approvalsDenied + ' denied',
      );
    }
  }
  if (result.timeSaved !== undefined) {
    lines.push('');
    lines.push(timeSavedLine(result.timeSaved));
  }
  return lines.join(NL);
}

/** What --json prints: the metrics, with owner keys left out (labels only). */
export function analyticsJson(result: TeamAnalytics): Record<string, unknown> {
  return {
    ...result,
    perPerson: result.perPerson.map(({ owner: _owner, ...rest }) => rest),
  };
}

/** The section the Team usage page adds. Everything dynamic is escaped. */
export function renderAnalyticsSection(result: TeamAnalytics): string {
  const row = (name: string, value: string): string => '<tr><td>' + escapeHtml(name) + '</td><td>' + escapeHtml(value) + '</td></tr>';
  const rows = [
    row('MTTR (incident opened to resolved)', durationLine(result.mttr, result.minPoints)),
    row('Self-heal success', selfHealLine(result.selfHeal, result.minPoints)),
    row('Approval latency (requested to decided)', durationLine(result.approvalLatency, result.minPoints)),
    ...result.approvalLatency.byChannel.map((channel) => row('  via ' + channel.channel, durationLine(channel, result.minPoints))),
  ];
  const services = !result.topFailingServices.enough
    ? '<p>Top failing services: ' + escapeHtml(notEnough(result.topFailingServices.points, result.minPoints)) + '</p>'
    : '<table><thead><tr><th>Service</th><th>Incidents</th><th>Alerts</th></tr></thead><tbody>' +
      result.topFailingServices.services
        .map((item) => '<tr><td>' + escapeHtml(item.service) + '</td><td>' + item.incidents + '</td><td>' + item.alerts + '</td></tr>')
        .join('') +
      '</tbody></table>';
  return [
    '<h2>Analytics</h2>',
    '<p class="note">The last ' + escapeHtml(result.days) + ' days, from this server&#39;s audit log and incidents. ' +
      'A metric with fewer than ' + escapeHtml(result.minPoints) + ' data points shows &quot;not enough data&quot;.</p>',
    '<table><tbody>' + rows.join('') + '</tbody></table>',
    services,
    result.timeSaved === undefined ? '' : '<p class="note">' + escapeHtml(timeSavedLine(result.timeSaved)) + '</p>',
  ].join(NL);
}
