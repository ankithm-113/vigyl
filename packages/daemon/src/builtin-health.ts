/**
 * Built-in server health (part 2, features 73-78), the one place the daemon,
 * the chats and the CLI reach it from:
 *
 *   /health              the snapshot (host-stats.ts)
 *   /uptime              response-time history + certificates (uptime-history.ts)
 *   /logs search <q>     natural-language log search (log-search.ts)
 *   /ports               listeners, unexpected ones flagged (ports.ts)
 *   /ports stop <pid>    PROPOSES kill <pid>; the daemon files it for approval
 *   /servicemap          systemd + containers + listeners + catalog (service-map.ts)
 *   /forecast            capacity forecasts (forecast.ts)
 *
 * Everything here is read-only except what /ports stop proposes, and that
 * never runs here: the daemon puts it through the normal approval store as a
 * destructive command. The CLI has the same commands (vigyl health, uptime,
 * logs search, ports, ports baseline, service-map, forecast); `vigyl ports
 * baseline` is the only one that writes, and only on the server itself.
 *
 * The health monitor's tick feeds this (onReading): each probe result goes to
 * the uptime ring, a reading every 30 minutes goes to the forecast history,
 * and a forecast that says a resource fills within alert_within_days alerts
 * once per resource per day.
 */
import * as path from 'node:path';

import { loadCatalog, type Catalog } from './catalog';
import { ForecastAlerter, HealthHistory, establishedConnections, forecastAll, formatForecasts, type Forecast, type ForecastAlert } from './forecast';
import type { HealthMetrics, ServiceStatus, ServiceTarget } from './health';
import { collectDisks, collectSnapshot, formatSnapshot, type HealthSnapshot, type SnapshotDeps } from './host-stats';
import type { LlmProvider } from './llm';
import type { CommandRunner } from './log-analyzer';
import { LogSearchError, searchLogs, type LogSearchResult } from './log-search';
import { logger } from './logger';
import { flagListeners, formatListeners, listListeners, proposeStop, readPortsBaseline, type FlaggedListener, type StopProposal } from './ports';
import { loadRunbooks, type Runbook } from './runbooks';
import { discoverServiceGraph, renderAsciiMap, type ServiceGraph } from './service-map';
import { UptimeStore, certificateStatuses, formatUptime, type CertStatus, type UptimeSummary } from './uptime-history';
import type { CertFetcher } from './cert-watch';
import type { BuiltinHealthConfig } from './builtin-health-config';

export { BuiltinHealthConfigSchema, type BuiltinHealthConfig } from './builtin-health-config';

export type BuiltinHealthRequest =
  | { kind: 'health' }
  | { kind: 'uptime' }
  | { kind: 'log_search'; question: string }
  | { kind: 'ports' }
  | { kind: 'ports_stop'; pid: string }
  | { kind: 'ports_baseline' }
  | { kind: 'service_map' }
  | { kind: 'forecast' };

const COMMAND = new RegExp('^/([a-z_]+)(?:@[A-Za-z0-9_]+)?(?:[ ' + String.fromCharCode(9) + ']+([^]*))?$');

/** The slash commands this module answers, or undefined for anything else. */
export function parseBuiltinHealthCommand(text: string): BuiltinHealthRequest | undefined {
  const match = COMMAND.exec(text.trim());
  if (match === null) return undefined;
  const name = match[1]!;
  const rest = (match[2] ?? '').trim();
  switch (name) {
    case 'health':
      return rest === '' ? { kind: 'health' } : undefined;
    case 'uptime':
      return rest === '' ? { kind: 'uptime' } : undefined;
    case 'forecast':
    case 'forecasts':
      return rest === '' ? { kind: 'forecast' } : undefined;
    case 'servicemap':
    case 'service_map':
      return rest === '' ? { kind: 'service_map' } : undefined;
    case 'ports': {
      if (rest === '') return { kind: 'ports' };
      const [sub, ...args] = rest.split(new RegExp('[ ' + String.fromCharCode(9) + ']+'));
      if (sub === 'stop') return { kind: 'ports_stop', pid: args.join(' ') };
      if (sub === 'baseline') return { kind: 'ports_baseline' };
      return { kind: 'ports_stop', pid: '' };
    }
    case 'logs': {
      const [sub, ...words] = rest.split(' ');
      if (sub !== 'search') return undefined;
      return { kind: 'log_search', question: words.join(' ').trim() };
    }
    default:
      return undefined;
  }
}

export interface BuiltinHealthOptions {
  workspaceRoot: string;
  config: BuiltinHealthConfig;
  /** monitor.services. */
  services: readonly ServiceTarget[];
  analyzePaths: readonly string[];
  watchFiles: ReadonlyArray<{ path: string; name: string }>;
  /** The model /logs search asks for a query (llm.agents.analyzer). */
  llm?: () => LlmProvider;
  /** Capacity alerts, once per resource per day. */
  onForecastAlerts?: (alerts: ForecastAlert[]) => void;
  /** Tests. */
  runner?: CommandRunner;
  platform?: NodeJS.Platform;
  now?: () => number;
  snapshotDeps?: SnapshotDeps;
  fetchCert?: CertFetcher;
  catalog?: () => Catalog | undefined;
  runbooks?: () => Iterable<Runbook>;
  serviceGraph?: () => Promise<ServiceGraph>;
}

/** What a chat gets back: the daemon wraps it as a tool_result. */
export interface HealthReply {
  tool: string;
  description: string;
  text: string;
  isError: boolean;
}

export class BuiltinHealth {
  readonly uptime: UptimeStore;
  readonly history: HealthHistory;
  private alerter: ForecastAlerter | undefined;
  private readonly stateDir: string;
  private recording = false;

  constructor(private readonly options: BuiltinHealthOptions) {
    this.stateDir = path.join(options.workspaceRoot, '.vigyl');
    this.uptime = new UptimeStore({ stateDir: this.stateDir, ...(options.now === undefined ? {} : { now: options.now }) });
    this.history = new HealthHistory(this.stateDir);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private deps(): { platform?: NodeJS.Platform; runner?: CommandRunner } {
    return {
      ...(this.options.platform === undefined ? {} : { platform: this.options.platform }),
      ...(this.options.runner === undefined ? {} : { runner: this.options.runner }),
    };
  }

  /**
   * One health-monitor tick. Never throws and never blocks the tick: the
   * history reading (df, /proc/net/tcp) runs after it, at most one at a time.
   */
  onReading(metrics: HealthMetrics, statuses: readonly ServiceStatus[]): void {
    if (!this.options.config.enabled) return;
    try {
      this.uptime.record(statuses, metrics.at);
    } catch (err) {
      logger.warn('Uptime history failed', { reason: err instanceof Error ? err.message : String(err) });
    }
    if (this.recording || !this.history.due(metrics.at)) return;
    this.recording = true;
    void this.recordHistory(metrics)
      .catch((err: unknown) => logger.warn('Health history failed', { reason: err instanceof Error ? err.message : String(err) }))
      .finally(() => {
        this.recording = false;
      });
  }

  /** Read disks and connections, keep the reading, and alert on what fills soon. Returns the alerts sent. */
  async recordHistory(metrics: HealthMetrics): Promise<ForecastAlert[]> {
    const disks = await collectDisks({ ...this.deps(), ...(this.options.snapshotDeps ?? {}) });
    const connections = await establishedConnections(this.options.platform ?? process.platform);
    const mounts = disks.ok
      ? disks.value.map((d) => ({ mount: d.mount, percent: d.percent }))
      : metrics.diskPercent === undefined
        ? []
        : [{ mount: this.options.workspaceRoot, percent: metrics.diskPercent }];
    this.history.record({
      at: metrics.at,
      memory: metrics.memoryPercent,
      ...(mounts.length === 0 ? {} : { disks: mounts }),
      ...(connections === undefined ? {} : { connections }),
    });
    const forecast = this.options.config.forecast;
    if (!forecast.alerts || this.options.onForecastAlerts === undefined) return [];
    this.alerter ??= new ForecastAlerter(this.stateDir);
    const due = this.alerter.select(this.forecasts(metrics.at), {
      withinDays: forecast.alert_within_days,
      now: metrics.at,
      runbooks: this.runbookList(),
    });
    if (due.length > 0) this.options.onForecastAlerts(due);
    return due;
  }

  private runbookList(): Runbook[] {
    try {
      return [...(this.options.runbooks?.() ?? loadRunbooks(this.options.workspaceRoot).runbooks.values())];
    } catch {
      return [];
    }
  }

  private catalog(): Catalog | undefined {
    if (this.options.catalog !== undefined) return this.options.catalog();
    const loaded = loadCatalog(this.options.workspaceRoot);
    return loaded.ok ? loaded.catalog : undefined;
  }

  async snapshot(): Promise<HealthSnapshot> {
    return collectSnapshot({ ...this.deps(), ...(this.options.snapshotDeps ?? {}) });
  }

  summaries(): UptimeSummary[] {
    const now = this.now();
    return this.options.services.map((service) => this.uptime.summary(service.name, now));
  }

  async certificates(): Promise<Map<string, CertStatus>> {
    return certificateStatuses(this.options.services, this.options.fetchCert, this.now());
  }

  async uptimeText(): Promise<string> {
    return formatUptime(this.options.services, this.summaries(), await this.certificates());
  }

  async ports(): Promise<{ ok: true; listeners: FlaggedListener[]; text: string } | { ok: false; reason: string }> {
    const result = await listListeners(this.deps());
    if (!result.ok) return { ok: false, reason: 'Listening ports: ' + result.reason + '.' };
    const baseline = readPortsBaseline(this.stateDir);
    const listeners = flagListeners(result.listeners, baseline);
    return { ok: true, listeners, text: formatListeners(listeners, baseline) };
  }

  async proposeStop(pid: string): Promise<StopProposal> {
    const result = await listListeners(this.deps());
    if (!result.ok) return { ok: false, reason: 'Listening ports: ' + result.reason + ', so no process can be matched to a port.' };
    return proposeStop(pid, result.listeners, this.options.platform === undefined ? {} : { platform: this.options.platform });
  }

  /** The monitor's last probe per service name, for marking map nodes. */
  probes(): Map<string, boolean> {
    const out = new Map<string, boolean>();
    for (const name of this.uptime.names()) {
      const samples = this.uptime.samples(name);
      const last = samples[samples.length - 1];
      if (last !== undefined) out.set(name, last.up);
    }
    return out;
  }

  async serviceGraph(): Promise<ServiceGraph> {
    if (this.options.serviceGraph !== undefined) return this.options.serviceGraph();
    const catalog = this.catalog();
    return discoverServiceGraph({ ...this.deps(), probes: this.probes(), ...(catalog === undefined ? {} : { catalog }) });
  }

  forecasts(now: number = this.now()): Forecast[] {
    const limit = this.options.config.forecast.connections_limit;
    return forecastAll(this.history.all(), { now, ...(limit === undefined ? {} : { connectionsLimit: limit }) });
  }

  forecastText(): string {
    return formatForecasts(this.forecasts(), this.runbookList());
  }

  async searchLogs(question: string): Promise<LogSearchResult> {
    if (this.options.llm === undefined) throw new LogSearchError('model_failed', 'No model is configured for log search.');
    return searchLogs(question, {
      llm: this.options.llm(),
      config: {
        analyzePaths: this.options.analyzePaths,
        watchFiles: this.options.watchFiles,
        units: this.options.config.log_search.units,
        workspaceRoot: this.options.workspaceRoot,
      },
      ...this.deps(),
      now: () => this.now(),
    });
  }

  /** Every read-only request. ports_stop is the daemon's (it needs the approval store). */
  async handle(request: Exclude<BuiltinHealthRequest, { kind: 'ports_stop' }>): Promise<HealthReply> {
    const reply = (tool: string, description: string, text: string, isError = false): HealthReply => ({ tool, description, text, isError });
    try {
      switch (request.kind) {
        case 'health':
          return reply('health', 'Health snapshot', formatSnapshot(await this.snapshot()));
        case 'uptime':
          return reply('uptime', 'Uptime', await this.uptimeText());
        case 'ports': {
          const ports = await this.ports();
          return ports.ok ? reply('ports', 'Listening ports', ports.text) : reply('ports', 'Listening ports', ports.reason, true);
        }
        case 'ports_baseline':
          return reply(
            'ports',
            'Ports baseline',
            'The baseline is approved on the server itself, not from a chat: run vigyl ports baseline there. A chat that could approve a listener would make the unexpected-listener flag mean nothing.',
            true,
          );
        case 'service_map':
          return reply('service_map', 'Service map', renderAsciiMap(await this.serviceGraph()));
        case 'forecast':
          return reply('forecast', 'Capacity forecasts', this.forecastText());
        case 'log_search': {
          const result = await this.searchLogs(request.question);
          return reply('log_search', 'Log search', result.text);
        }
      }
    } catch (err) {
      if (err instanceof LogSearchError) return reply('log_search', 'Log search', err.message, true);
      logger.warn('Built-in health command failed', { kind: request.kind, reason: err instanceof Error ? err.message : String(err) });
      return reply(request.kind, 'Built-in health', 'That check failed: ' + (err instanceof Error ? err.message.slice(0, 200) : 'unknown error'), true);
    }
  }
}
