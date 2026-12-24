/**
 * Capacity forecasts (part 2, feature 78): "Disk / will be full in about 6
 * days (R² 0.93, 14 days of data)".
 *
 * History: every health-monitor tick offers a reading (disk % per mount from
 * df, memory %, and on Linux the count of established TCP connections from
 * /proc/net/tcp); one is kept per 30 minutes for 30 days, in
 * .vigyl/health-history.json (0600, written atomically).
 *
 * Forecast: an ordinary least-squares line through the last 14 days of one
 * resource, x in days. It is only believed when R² >= 0.7 AND the readings
 * span at least 3 days; anything else is "not enough data", never a guess.
 * Days to full = (limit - the line's value now) / slope, for a rising line.
 * Disk and memory fill at 100 %; connections only have a limit when
 * builtin_health.forecast.connections_limit sets one.
 *
 * Alerts: when a resource will be full within alert_within_days, at most one
 * alert per resource per day (UTC), remembered in .vigyl/forecast-alerts.json
 * so a restart does not repeat it. The suggested fix is a runbook whose
 * trigger matches (runbooks.ts matchRunbooks), else a plain hint. Nothing is
 * run.
 */
import { promises as fsp } from 'node:fs';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomic } from './incidents';
import { logger } from './logger';
import { matchRunbooks, type Runbook } from './runbooks';

const NL = String.fromCharCode(10);
const WS = new RegExp('[ ' + String.fromCharCode(9) + ']+');

export const HISTORY_FILENAME = 'health-history.json';
export const FORECAST_ALERTS_FILENAME = 'forecast-alerts.json';
export const HISTORY_STEP_MS = 30 * 60_000;
export const HISTORY_DAYS = 30;
export const FORECAST_WINDOW_DAYS = 14;
export const MIN_R2 = 0.7;
export const MIN_DAYS = 3;
const DAY_MS = 86_400_000;
const MAX_SAMPLES = (HISTORY_DAYS * DAY_MS) / HISTORY_STEP_MS;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_MOUNTS = 16;

export interface HistorySample {
  at: number;
  memory?: number;
  disks?: Array<{ mount: string; percent: number }>;
  connections?: number;
}

export function historyPath(stateDir: string): string {
  return path.join(stateDir, HISTORY_FILENAME);
}

export function forecastAlertsPath(stateDir: string): string {
  return path.join(stateDir, FORECAST_ALERTS_FILENAME);
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function cleanSample(value: unknown): HistorySample | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (!finite(v.at)) return undefined;
  const sample: HistorySample = { at: v.at };
  if (finite(v.memory)) sample.memory = v.memory;
  if (finite(v.connections)) sample.connections = v.connections;
  if (Array.isArray(v.disks)) {
    sample.disks = v.disks
      .filter((d): d is { mount: string; percent: number } => typeof d === 'object' && d !== null && typeof (d as { mount?: unknown }).mount === 'string' && finite((d as { percent?: unknown }).percent))
      .slice(0, MAX_MOUNTS);
  }
  return sample;
}

/** Health readings over time, one per 30 minutes, 30 days. */
export class HealthHistory {
  private samples: HistorySample[] = [];
  private readonly file: string | undefined;

  constructor(stateDir?: string) {
    this.file = stateDir === undefined ? undefined : historyPath(stateDir);
    if (this.file === undefined) return;
    try {
      const stats = fs.statSync(this.file);
      if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: unknown; samples?: unknown };
      if (raw.version === 1 && Array.isArray(raw.samples)) {
        this.samples = raw.samples.map(cleanSample).filter((s): s is HistorySample => s !== undefined).slice(-MAX_SAMPLES);
      }
    } catch {
      // Missing or unreadable: start empty.
    }
  }

  /** True when a reading at `at` would be kept (the step since the last one has passed). */
  due(at: number): boolean {
    const last = this.samples[this.samples.length - 1];
    return last === undefined || at - last.at >= HISTORY_STEP_MS;
  }

  /** Keep a reading if the step has passed. Returns whether it was kept. */
  record(sample: HistorySample): boolean {
    if (!this.due(sample.at)) return false;
    this.samples.push(sample);
    const cutoff = sample.at - HISTORY_DAYS * DAY_MS;
    this.samples = this.samples.filter((s) => s.at >= cutoff).slice(-MAX_SAMPLES);
    if (this.file !== undefined) {
      try {
        writeFileAtomic(this.file, JSON.stringify({ version: 1, samples: this.samples }));
      } catch (err) {
        logger.warn('Could not save health history', { reason: err instanceof Error ? err.message : String(err) });
      }
    }
    return true;
  }

  all(): readonly HistorySample[] {
    return this.samples;
  }
}

/** /proc/net/tcp and tcp6: a header, then one row per socket; the 4th column is the state, 01 = ESTABLISHED. */
export function countEstablished(text: string): number {
  let count = 0;
  for (const line of text.split(NL).slice(1)) {
    const parts = line.trim().split(WS);
    if (parts.length > 3 && parts[3] === '01') count += 1;
  }
  return count;
}

/** Established TCP connections on Linux; undefined elsewhere (no probe gives them). */
export async function establishedConnections(platform: NodeJS.Platform = process.platform, read: (file: string) => Promise<string> = (file) => fsp.readFile(file, 'utf8')): Promise<number | undefined> {
  if (platform !== 'linux') return undefined;
  let total = 0;
  let any = false;
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      total += countEstablished(await read(file));
      any = true;
    } catch {
      // tcp6 is absent when IPv6 is off.
    }
  }
  return any ? total : undefined;
}

// ---------------------------------------------------------------------------
// The math
// ---------------------------------------------------------------------------

export interface Regression {
  slope: number;
  intercept: number;
  /** Undefined when every y is the same (nothing to explain). */
  r2: number | undefined;
  n: number;
}

/** Ordinary least squares, y = intercept + slope * x. */
export function linearRegression(points: ReadonlyArray<{ x: number; y: number }>): Regression | undefined {
  const n = points.length;
  if (n < 2) return undefined;
  const meanX = points.reduce((s, p) => s + p.x, 0) / n;
  const meanY = points.reduce((s, p) => s + p.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of points) {
    sxx += (p.x - meanX) ** 2;
    sxy += (p.x - meanX) * (p.y - meanY);
    syy += (p.y - meanY) ** 2;
  }
  if (sxx === 0) return undefined;
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  if (syy === 0) return { slope, intercept, r2: undefined, n };
  let ssRes = 0;
  for (const p of points) ssRes += (p.y - (intercept + slope * p.x)) ** 2;
  return { slope, intercept, r2: Math.max(0, 1 - ssRes / syy), n };
}

export type ResourceKind = 'disk' | 'memory' | 'connections';

export interface Forecast {
  /** "disk:/", "memory", "connections". */
  resource: string;
  kind: ResourceKind;
  label: string;
  status: 'filling' | 'steady' | 'not_enough_data';
  /** The latest reading. */
  current?: number;
  slopePerDay?: number;
  r2?: number;
  days?: number;
  /** Days until the limit; only for a rising line with a limit. */
  daysToFull?: number;
  limit?: number;
  text: string;
}

function round(value: number, places: number): number {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

/** One resource's forecast from its readings (at in epoch ms). */
export function forecastSeries(
  resource: string,
  kind: ResourceKind,
  label: string,
  series: ReadonlyArray<{ at: number; value: number }>,
  limit: number | undefined,
  now: number,
): Forecast {
  const window = series.filter((s) => s.at >= now - FORECAST_WINDOW_DAYS * DAY_MS).sort((a, b) => a.at - b.at);
  const base: Forecast = { resource, kind, label, status: 'not_enough_data', text: '' };
  if (window.length > 0) base.current = window[window.length - 1]!.value;
  if (limit !== undefined) base.limit = limit;
  const span = window.length < 2 ? 0 : (window[window.length - 1]!.at - window[0]!.at) / DAY_MS;
  base.days = round(span, 1);
  if (window.length < 3 || span < MIN_DAYS) {
    return { ...base, text: label + ': not enough data (' + round(span, 1) + ' of ' + MIN_DAYS + ' days needed).' };
  }
  const start = window[0]!.at;
  const fit = linearRegression(window.map((s) => ({ x: (s.at - start) / DAY_MS, y: s.value })));
  if (fit === undefined || fit.r2 === undefined) {
    return { ...base, status: 'steady', slopePerDay: 0, text: label + ': steady, no trend (' + Math.round(span) + ' days of data).' };
  }
  base.r2 = round(fit.r2, 2);
  base.slopePerDay = round(fit.slope, 3);
  const r2Text = 'R² ' + fit.r2.toFixed(2) + ', ' + Math.round(span) + ' days of data';
  if (fit.r2 < MIN_R2) {
    return { ...base, text: label + ': not enough data for a trend (' + r2Text + '; R² under ' + MIN_R2 + ').' };
  }
  if (fit.slope <= 0) {
    return { ...base, status: 'steady', text: label + ': not growing (' + r2Text + ').' };
  }
  const unit = kind === 'connections' ? '' : '%';
  if (limit === undefined) {
    return { ...base, status: 'filling', text: label + ': growing by ' + round(fit.slope, 1) + unit + ' a day (' + r2Text + '); no limit set.' };
  }
  const xNow = (now - start) / DAY_MS;
  const fittedNow = fit.intercept + fit.slope * xNow;
  const daysToFull = Math.max(0, (limit - fittedNow) / fit.slope);
  const daysText = daysToFull < 1 ? 'less than a day' : 'about ' + Math.round(daysToFull) + ' day' + (Math.round(daysToFull) === 1 ? '' : 's');
  return {
    ...base,
    status: 'filling',
    daysToFull: round(daysToFull, 1),
    text: label + ' will be full in ' + daysText + ' (' + r2Text + ').',
  };
}

export interface ForecastOptions {
  connectionsLimit?: number;
  now?: number;
}

/** Forecasts for every resource the history holds: each disk mount, memory, connections. */
export function forecastAll(samples: readonly HistorySample[], options: ForecastOptions = {}): Forecast[] {
  const now = options.now ?? Date.now();
  const out: Forecast[] = [];
  const mounts = new Map<string, Array<{ at: number; value: number }>>();
  const memory: Array<{ at: number; value: number }> = [];
  const connections: Array<{ at: number; value: number }> = [];
  for (const sample of samples) {
    for (const disk of sample.disks ?? []) mounts.set(disk.mount, [...(mounts.get(disk.mount) ?? []), { at: sample.at, value: disk.percent }]);
    if (sample.memory !== undefined) memory.push({ at: sample.at, value: sample.memory });
    if (sample.connections !== undefined) connections.push({ at: sample.at, value: sample.connections });
  }
  for (const [mount, series] of mounts) out.push(forecastSeries('disk:' + mount, 'disk', 'Disk ' + mount, series, 100, now));
  if (memory.length > 0) out.push(forecastSeries('memory', 'memory', 'Memory', memory, 100, now));
  if (connections.length > 0) out.push(forecastSeries('connections', 'connections', 'Connections', connections, options.connectionsLimit, now));
  return out;
}

const HINTS: Record<ResourceKind, string> = {
  disk: 'Find what is growing (the largest directories under that mount), then rotate or compress logs, prune old releases and images, or grow the volume.',
  memory: 'Check the top processes by memory (/health) for one that keeps growing; restart it or fix the leak, or add memory.',
  connections: 'Look for a connection leak: a pool that never closes, or a client retry storm; raise the limit only once that is ruled out.',
};

const MATCH_TEXT: Record<ResourceKind, string> = {
  disk: 'disk full disk space disk usage low disk',
  memory: 'memory high out of memory oom memory leak',
  connections: 'connections connection leak too many connections',
};

export interface Suggestion {
  runbook?: { id: string; title: string };
  hint: string;
}

export function suggestFix(forecast: Forecast, runbooks: Iterable<Runbook> = []): Suggestion {
  const match = matchRunbooks(MATCH_TEXT[forecast.kind] + ' ' + forecast.label, runbooks, 1)[0];
  if (match !== undefined) {
    return { runbook: { id: match.runbook.id, title: match.runbook.title }, hint: 'Runbook "' + match.runbook.title + '" matches: /runbook run ' + match.runbook.id + ' --dry-run to see its steps.' };
  }
  return { hint: HINTS[forecast.kind] };
}

// ---------------------------------------------------------------------------
// Alerts: once per resource per day
// ---------------------------------------------------------------------------

export interface ForecastAlert {
  resource: string;
  title: string;
  text: string;
}

function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export class ForecastAlerter {
  private sent = new Map<string, string>();
  private readonly file: string | undefined;

  constructor(stateDir?: string) {
    this.file = stateDir === undefined ? undefined : forecastAlertsPath(stateDir);
    if (this.file === undefined) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: unknown; sent?: unknown };
      if (raw.version === 1 && Array.isArray(raw.sent)) {
        for (const entry of raw.sent.slice(0, 200)) {
          if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') this.sent.set(entry[0], entry[1]);
        }
      }
    } catch {
      // Missing: nothing sent yet.
    }
  }

  /** The alerts due now: within the window, and not already sent for that resource today. */
  select(forecasts: readonly Forecast[], options: { withinDays: number; now: number; runbooks?: Iterable<Runbook> }): ForecastAlert[] {
    const today = utcDay(options.now);
    const due: ForecastAlert[] = [];
    for (const forecast of forecasts) {
      if (forecast.status !== 'filling' || forecast.daysToFull === undefined || forecast.daysToFull > options.withinDays) continue;
      if (this.sent.get(forecast.resource) === today) continue;
      this.sent.set(forecast.resource, today);
      const fix = suggestFix(forecast, options.runbooks ?? []);
      due.push({ resource: forecast.resource, title: 'Capacity: ' + forecast.label, text: forecast.text + ' ' + fix.hint });
    }
    if (due.length > 0 && this.file !== undefined) {
      try {
        writeFileAtomic(this.file, JSON.stringify({ version: 1, sent: [...this.sent.entries()] }));
      } catch (err) {
        logger.warn('Could not save forecast alert state', { reason: err instanceof Error ? err.message : String(err) });
      }
    }
    return due;
  }
}

export function formatForecasts(forecasts: readonly Forecast[], runbooks: Iterable<Runbook> = []): string {
  if (forecasts.length === 0) return 'No health history yet: the daemon keeps a reading every 30 minutes while it runs. Forecasts need at least 3 days.';
  const list = [...runbooks];
  const lines = ['Capacity forecasts (linear trend over the last ' + FORECAST_WINDOW_DAYS + ' days; believed only at R² >= ' + MIN_R2 + ' and ' + MIN_DAYS + '+ days)'];
  for (const forecast of forecasts) {
    lines.push('  ' + forecast.text);
    if (forecast.status === 'filling' && forecast.daysToFull !== undefined) lines.push('    Suggested: ' + suggestFix(forecast, list).hint);
  }
  return lines.join(NL);
}
