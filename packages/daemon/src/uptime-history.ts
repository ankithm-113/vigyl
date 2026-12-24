/**
 * Uptime history (part 2, feature 74). The health monitor already probes
 * monitor.services every tick (health.ts probeService: HTTP status or a TCP
 * connect) and alerts, throttled, when one is down. This keeps what those
 * probes saw:
 *
 *   - a ring of the last 288 samples per service (a day at the default
 *     five-minute interval): when, up or down, and the response time;
 *   - one bucket per hour for the last 168 hours (seven days): checks, how
 *     many were up, and that hour's p50/p95, so the 7-day view survives the
 *     ring wrapping.
 *
 * Both live in .vigyl/uptime.json, written atomically and 0600. Service names
 * are keys in a Map, never object properties, so a service called
 * "__proto__" is just a name.
 *
 * Certificates: an https target's certificate is read with cert-watch's
 * fetchCertificate (a TLS hello, nothing else) when the uptime view is asked
 * for. Nothing is renewed or changed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { daysLeft, fetchCertificate, parseHostEntry, type CertFetcher, type CertInfo, type HostTarget } from './cert-watch';
import type { ServiceStatus, ServiceTarget } from './health';
import { writeFileAtomic } from './incidents';
import { logger } from './logger';

const NL = String.fromCharCode(10);

export const UPTIME_FILENAME = 'uptime.json';
export const UPTIME_RING = 288;
export const UPTIME_HOURS = 168;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_SERVICES = 200;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const CERT_TIMEOUT_MS = 5_000;

export interface UptimeSample {
  at: number;
  up: boolean;
  /** Response time, when the service answered. */
  ms?: number;
}

export interface HourBucket {
  /** Start of the hour, epoch ms. */
  hour: number;
  total: number;
  up: number;
  p50?: number;
  p95?: number;
}

interface ServiceHistory {
  samples: UptimeSample[];
  hours: HourBucket[];
}

interface UptimeFileShape {
  version: 1;
  services: Array<{ name: string; samples: UptimeSample[]; hours: HourBucket[] }>;
}

export function uptimePath(stateDir: string): string {
  return path.join(stateDir, UPTIME_FILENAME);
}

/** Nearest-rank percentile of the values; undefined for none. */
export function percentile(values: readonly number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1];
}

function isSample(value: unknown): value is UptimeSample {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.at === 'number' && Number.isFinite(v.at) && typeof v.up === 'boolean' && (v.ms === undefined || (typeof v.ms === 'number' && Number.isFinite(v.ms)));
}

function isBucket(value: unknown): value is HourBucket {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.hour === 'number' && typeof v.total === 'number' && typeof v.up === 'number' && v.total >= v.up && v.up >= 0;
}

export interface UptimeStoreOptions {
  stateDir?: string;
  now?: () => number;
}

export class UptimeStore {
  private readonly services = new Map<string, ServiceHistory>();
  private readonly file: string | undefined;
  private readonly now: () => number;

  constructor(options: UptimeStoreOptions = {}) {
    this.file = options.stateDir === undefined ? undefined : uptimePath(options.stateDir);
    this.now = options.now ?? Date.now;
    this.load();
  }

  private load(): void {
    if (this.file === undefined) return;
    let raw: unknown;
    try {
      const stats = fs.statSync(this.file);
      if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return;
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return;
    }
    const shape = raw as Partial<UptimeFileShape>;
    if (shape.version !== 1 || !Array.isArray(shape.services)) return;
    for (const entry of shape.services.slice(0, MAX_SERVICES)) {
      if (typeof entry !== 'object' || entry === null || typeof entry.name !== 'string' || entry.name === '') continue;
      const samples = Array.isArray(entry.samples) ? entry.samples.filter(isSample).slice(-UPTIME_RING) : [];
      const hours = Array.isArray(entry.hours) ? entry.hours.filter(isBucket).slice(-UPTIME_HOURS) : [];
      this.services.set(entry.name.slice(0, 200), { samples, hours });
    }
  }

  save(): void {
    if (this.file === undefined) return;
    const shape: UptimeFileShape = {
      version: 1,
      services: [...this.services.entries()].map(([name, history]) => ({ name, samples: history.samples, hours: history.hours })),
    };
    try {
      writeFileAtomic(this.file, JSON.stringify(shape));
    } catch (err) {
      logger.warn('Could not save uptime history', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  /** One tick's probe results. Saved at once: a restart must not lose the day. */
  record(statuses: readonly ServiceStatus[], at: number = this.now()): void {
    if (statuses.length === 0) return;
    for (const status of statuses) {
      let history = this.services.get(status.name);
      if (history === undefined) {
        if (this.services.size >= MAX_SERVICES) continue;
        history = { samples: [], hours: [] };
        this.services.set(status.name, history);
      }
      const sample: UptimeSample = { at, up: status.up, ...(status.up && status.latencyMs !== undefined ? { ms: status.latencyMs } : {}) };
      history.samples.push(sample);
      if (history.samples.length > UPTIME_RING) history.samples.splice(0, history.samples.length - UPTIME_RING);

      const hour = Math.floor(at / HOUR_MS) * HOUR_MS;
      let bucket = history.hours[history.hours.length - 1];
      if (bucket === undefined || bucket.hour !== hour) {
        bucket = { hour, total: 0, up: 0 };
        history.hours.push(bucket);
        if (history.hours.length > UPTIME_HOURS) history.hours.splice(0, history.hours.length - UPTIME_HOURS);
      }
      bucket.total += 1;
      if (status.up) bucket.up += 1;
      const times = history.samples.filter((s) => s.at >= hour && s.at < hour + HOUR_MS && s.ms !== undefined).map((s) => s.ms!);
      const p50 = percentile(times, 50);
      const p95 = percentile(times, 95);
      if (p50 !== undefined) bucket.p50 = p50;
      if (p95 !== undefined) bucket.p95 = p95;
    }
    this.save();
  }

  names(): string[] {
    return [...this.services.keys()];
  }

  samples(name: string): readonly UptimeSample[] {
    return this.services.get(name)?.samples ?? [];
  }

  hours(name: string): readonly HourBucket[] {
    return this.services.get(name)?.hours ?? [];
  }

  /** p50/p95 and up % for the last 24 hours (samples) and 7 days (hourly buckets). */
  summary(name: string, now: number = this.now()): UptimeSummary {
    const samples = this.samples(name);
    const day = samples.filter((s) => s.at > now - DAY_MS);
    const times = day.filter((s) => s.ms !== undefined).map((s) => s.ms!);
    const week = this.hours(name).filter((b) => b.hour > now - 7 * DAY_MS);
    const weekTotal = week.reduce((sum, b) => sum + b.total, 0);
    const weekUp = week.reduce((sum, b) => sum + b.up, 0);
    const last = samples[samples.length - 1];
    const summary: UptimeSummary = {
      name,
      checks24h: day.length,
      checks7d: weekTotal,
    };
    if (last !== undefined) summary.last = last;
    if (day.length > 0) summary.upPercent24h = round2((day.filter((s) => s.up).length / day.length) * 100);
    const p50 = percentile(times, 50);
    const p95 = percentile(times, 95);
    if (p50 !== undefined) summary.p50ms24h = p50;
    if (p95 !== undefined) summary.p95ms24h = p95;
    if (weekTotal > 0) summary.upPercent7d = round2((weekUp / weekTotal) * 100);
    const weekP50 = percentile(week.filter((b) => b.p50 !== undefined).map((b) => b.p50!), 50);
    const weekP95 = percentile(week.filter((b) => b.p95 !== undefined).map((b) => b.p95!), 95);
    if (weekP50 !== undefined) summary.p50ms7d = weekP50;
    if (weekP95 !== undefined) summary.p95ms7d = weekP95;
    return summary;
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface UptimeSummary {
  name: string;
  last?: UptimeSample;
  checks24h: number;
  checks7d: number;
  upPercent24h?: number;
  upPercent7d?: number;
  p50ms24h?: number;
  p95ms24h?: number;
  /** From hourly values: the median of the hours' p50s and the p95 of their p95s. */
  p50ms7d?: number;
  p95ms7d?: number;
}

// ---------------------------------------------------------------------------
// Certificates for https targets
// ---------------------------------------------------------------------------

/** The host:port of an https url, or undefined for anything else. */
export function certTargetOf(url: string | undefined): HostTarget | undefined {
  if (url === undefined || url === '') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:') return undefined;
  return parseHostEntry(parsed.hostname + ':' + (parsed.port === '' ? '443' : parsed.port));
}

export interface CertStatus {
  host: string;
  port: number;
  daysLeft?: number;
  validTo?: string;
  trusted?: boolean;
  nameMatches?: boolean;
  error?: string;
}

/** The certificate of each https service, by service name. */
export async function certificateStatuses(
  services: readonly ServiceTarget[],
  fetchCert: CertFetcher = fetchCertificate,
  now: number = Date.now(),
  timeoutMs = CERT_TIMEOUT_MS,
): Promise<Map<string, CertStatus>> {
  const out = new Map<string, CertStatus>();
  await Promise.all(
    services.map(async (service) => {
      const target = certTargetOf(service.url);
      if (target === undefined) return;
      const status: CertStatus = { host: target.host, port: target.port };
      try {
        const info: CertInfo = await fetchCert(target, timeoutMs);
        status.validTo = info.validTo;
        status.daysLeft = daysLeft(info.validTo, now);
        status.trusted = info.trusted;
        status.nameMatches = info.nameMatches;
      } catch (err) {
        status.error = err instanceof Error ? err.message.slice(0, 120) : 'TLS check failed';
      }
      out.set(service.name, status);
    }),
  );
  return out;
}

function ms(value: number | undefined): string {
  return value === undefined ? '-' : Math.round(value) + ' ms';
}

function pct(value: number | undefined): string {
  return value === undefined ? '-' : value.toFixed(2) + '%';
}

function certText(cert: CertStatus | undefined): string {
  if (cert === undefined) return '';
  if (cert.error !== undefined) return 'cert: ' + cert.error;
  const problems = [cert.trusted === false ? 'untrusted' : '', cert.nameMatches === false ? 'name mismatch' : ''].filter((p) => p !== '');
  const days = cert.daysLeft ?? 0;
  const when = days < 0 ? 'expired ' + -days + 'd ago' : days + 'd left';
  return 'cert: ' + when + (problems.length > 0 ? ' (' + problems.join(', ') + ')' : '');
}

/** The `vigyl uptime` and /uptime table. */
export function formatUptime(
  services: readonly ServiceTarget[],
  summaries: readonly UptimeSummary[],
  certs: ReadonlyMap<string, CertStatus> = new Map(),
): string {
  if (services.length === 0) return 'No services in monitor.services, so nothing is pinged. See docs/BUILT-IN-HEALTH.md.';
  const lines: string[] = ["Uptime (from the health monitor's probes)"];
  for (const service of services) {
    const summary = summaries.find((s) => s.name === service.name);
    const target = service.url ?? (service.host ?? '127.0.0.1') + ':' + String(service.port ?? '');
    const now = summary?.last === undefined ? 'no checks yet' : summary.last.up ? 'UP' : 'DOWN';
    lines.push('');
    lines.push(service.name + '  ' + now + '  ' + target);
    if (summary !== undefined && summary.checks24h + summary.checks7d > 0) {
      lines.push('  24h  up ' + pct(summary.upPercent24h) + '  p50 ' + ms(summary.p50ms24h) + '  p95 ' + ms(summary.p95ms24h) + '  (' + summary.checks24h + ' checks)');
      lines.push('  7d   up ' + pct(summary.upPercent7d) + '  p50 ' + ms(summary.p50ms7d) + '  p95 ' + ms(summary.p95ms7d) + '  (' + summary.checks7d + ' checks, hourly)');
    }
    const cert = certText(certs.get(service.name));
    if (cert !== '') lines.push('  ' + cert);
  }
  return lines.join(NL);
}
