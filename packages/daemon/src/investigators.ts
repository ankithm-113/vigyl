/**
 * Background investigators (part 3, feature 170): periodic read-only checks for problems that
 * build slowly, which no threshold alert catches.
 *
 *   memory   memory use rising hour after hour (the health history, every 30 minutes)
 *   latency  a service's hourly p95 creeping up (the uptime history)
 *   queue    a queue depth that keeps growing (an operator-supplied series, e.g. a Prometheus template)
 *   disk     a disk forecast to fill within the warning window (forecast.ts)
 *
 * What they may do is fixed by what they are given: series to read and one openNote function.
 * There is no tool, no command, no alert and no pager in InvestigatorDeps, so an investigator
 * cannot act or page whatever it finds. The daemon's openNote opens a SEV4 incident and moves it
 * straight to "monitoring" with the evidence, which pages nobody.
 *
 * Rate limit: one note per signal (per resource) per day, kept in .vigyl/investigators.json.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const INVESTIGATORS_FILENAME = 'investigators.json';
export const NOTE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface Point {
  at: number;
  value: number;
}

export interface Finding {
  /** memory, latency, queue, disk. */
  signal: 'memory' | 'latency' | 'queue' | 'disk';
  /** One per resource: memory, latency:api, queue:jobs, disk:/. The rate limit key. */
  key: string;
  service?: string;
  title: string;
  evidence: string[];
}

export interface InvestigatorSettings {
  memory_min_hours: number;
  memory_min_growth_pct: number;
  latency_min_hours: number;
  latency_min_growth_pct: number;
  queue_min_points: number;
  queue_min_growth_pct: number;
  disk_warn_days: number;
}

export const DEFAULT_INVESTIGATOR_SETTINGS: InvestigatorSettings = {
  memory_min_hours: 4,
  memory_min_growth_pct: 10,
  latency_min_hours: 4,
  latency_min_growth_pct: 25,
  queue_min_points: 6,
  queue_min_growth_pct: 50,
  disk_warn_days: 14,
};

function round(value: number, places = 1): number {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

/** Hourly averages, oldest first. */
export function hourly(points: readonly Point[]): Point[] {
  const buckets = new Map<number, { sum: number; n: number }>();
  for (const point of points) {
    if (!Number.isFinite(point.value) || !Number.isFinite(point.at)) continue;
    const hour = Math.floor(point.at / HOUR_MS) * HOUR_MS;
    const bucket = buckets.get(hour) ?? { sum: 0, n: 0 };
    bucket.sum += point.value;
    bucket.n += 1;
    buckets.set(hour, bucket);
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([at, bucket]) => ({ at, value: bucket.sum / bucket.n }));
}

/**
 * The last `count` points never go down and end at least `minGrowthPct` above where they started.
 * Undefined when there are not enough points or the line is not monotonic.
 */
export function monotonicGrowth(points: readonly Point[], count: number, minGrowthPct: number): { first: Point; last: Point; growthPct: number } | undefined {
  if (points.length < count || count < 2) return undefined;
  const tail = points.slice(-count);
  for (let i = 1; i < tail.length; i += 1) if ((tail[i]?.value ?? 0) < (tail[i - 1]?.value ?? 0)) return undefined;
  const first = tail[0];
  const last = tail[tail.length - 1];
  if (first === undefined || last === undefined || !(first.value > 0)) return undefined;
  const growthPct = ((last.value - first.value) / first.value) * 100;
  if (!(growthPct >= minGrowthPct)) return undefined;
  return { first, last, growthPct };
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

export function memoryGrowth(samples: readonly Point[], settings: InvestigatorSettings): Finding | undefined {
  const hours = hourly(samples);
  const growth = monotonicGrowth(hours, settings.memory_min_hours + 1, settings.memory_min_growth_pct);
  if (growth === undefined) return undefined;
  return {
    signal: 'memory',
    key: 'memory',
    title: 'Memory has grown for ' + settings.memory_min_hours + ' hours without a drop',
    evidence: [
      'memory ' + round(growth.first.value) + '% at ' + iso(growth.first.at) + ', ' + round(growth.last.value) + '% at ' + iso(growth.last.at) + ' (+' + round(growth.growthPct) + '%)',
      'hourly averages: ' + hours.slice(-(settings.memory_min_hours + 1)).map((point) => round(point.value)).join(', '),
    ],
  };
}

export function latencyCreep(service: string, hours: ReadonlyArray<{ hour: number; p95?: number }>, settings: InvestigatorSettings): Finding | undefined {
  const points = hours.filter((bucket) => typeof bucket.p95 === 'number').map((bucket) => ({ at: bucket.hour, value: bucket.p95 as number }));
  const growth = monotonicGrowth(points, settings.latency_min_hours + 1, settings.latency_min_growth_pct);
  if (growth === undefined) return undefined;
  return {
    signal: 'latency',
    key: 'latency:' + service,
    service,
    title: service + ': p95 latency has crept up for ' + settings.latency_min_hours + ' hours',
    evidence: [
      'p95 ' + round(growth.first.value, 0) + ' ms at ' + iso(growth.first.at) + ', ' + round(growth.last.value, 0) + ' ms at ' + iso(growth.last.at) + ' (+' + round(growth.growthPct) + '%)',
      'hourly p95: ' + points.slice(-(settings.latency_min_hours + 1)).map((point) => round(point.value, 0)).join(', ') + ' ms',
    ],
  };
}

export function queueGrowth(name: string, samples: readonly Point[], settings: InvestigatorSettings): Finding | undefined {
  const growth = monotonicGrowth([...samples].sort((a, b) => a.at - b.at), settings.queue_min_points, settings.queue_min_growth_pct);
  if (growth === undefined) return undefined;
  return {
    signal: 'queue',
    key: 'queue:' + name,
    title: 'Queue ' + name + ' keeps growing',
    evidence: ['depth ' + round(growth.first.value, 0) + ' at ' + iso(growth.first.at) + ', ' + round(growth.last.value, 0) + ' at ' + iso(growth.last.at) + ' (+' + round(growth.growthPct) + '%), never shrinking in ' + settings.queue_min_points + ' readings'],
  };
}

export interface DiskForecast {
  resource: string;
  label: string;
  status: string;
  current?: number;
  daysToFull?: number;
  slopePerDay?: number;
  r2?: number;
}

export function diskGrowth(forecasts: readonly DiskForecast[], settings: InvestigatorSettings): Finding[] {
  const out: Finding[] = [];
  for (const forecast of forecasts) {
    if (!forecast.resource.startsWith('disk:')) continue;
    if (forecast.status !== 'filling' || forecast.daysToFull === undefined || !(forecast.daysToFull <= settings.disk_warn_days)) continue;
    out.push({
      signal: 'disk',
      key: forecast.resource,
      title: forecast.label + ' is forecast to fill in about ' + round(forecast.daysToFull) + ' days',
      evidence: [
        'now ' + round(forecast.current ?? 0) + '%, rising ' + round(forecast.slopePerDay ?? 0, 2) + ' points a day' + (forecast.r2 === undefined ? '' : ' (fit r2 ' + round(forecast.r2, 2) + ')'),
      ],
    });
  }
  return out;
}

/** Read-only sources. Each may be absent (that investigator then does nothing). */
export interface InvestigatorSources {
  memory?: () => readonly Point[];
  latency?: () => ReadonlyArray<{ service: string; hours: ReadonlyArray<{ hour: number; p95?: number }> }>;
  queues?: () => ReadonlyArray<{ name: string; samples: readonly Point[] }>;
  disks?: () => readonly DiskForecast[];
}

export interface InvestigatorDeps {
  stateDir: string;
  sources: InvestigatorSources;
  /** Opens a LOW-priority note (a SEV4 incident in monitoring, or an inbox item). Returns its id. */
  openNote(finding: Finding): string | undefined | Promise<string | undefined>;
  settings?: Partial<InvestigatorSettings>;
  now?: () => number;
}

export interface InvestigatorRun {
  findings: Finding[];
  opened: Array<{ key: string; id: string }>;
  rateLimited: string[];
}

export class Investigators {
  readonly settings: InvestigatorSettings;
  private readonly file: string;
  private readonly now: () => number;

  constructor(private readonly deps: InvestigatorDeps) {
    this.settings = { ...DEFAULT_INVESTIGATOR_SETTINGS, ...(deps.settings ?? {}) };
    this.file = path.join(deps.stateDir, INVESTIGATORS_FILENAME);
    this.now = deps.now ?? Date.now;
  }

  /** Every finding right now, without opening anything. */
  findings(): Finding[] {
    const out: Finding[] = [];
    const sources = this.deps.sources;
    const tryRead = <T>(read: (() => T) | undefined): T | undefined => {
      if (read === undefined) return undefined;
      try {
        return read();
      } catch {
        return undefined;
      }
    };
    const memory = tryRead(sources.memory);
    if (memory !== undefined) {
      const finding = memoryGrowth(memory, this.settings);
      if (finding !== undefined) out.push(finding);
    }
    for (const entry of tryRead(sources.latency) ?? []) {
      const finding = latencyCreep(entry.service, entry.hours, this.settings);
      if (finding !== undefined) out.push(finding);
    }
    for (const queue of tryRead(sources.queues) ?? []) {
      const finding = queueGrowth(queue.name, queue.samples, this.settings);
      if (finding !== undefined) out.push(finding);
    }
    out.push(...diskGrowth(tryRead(sources.disks) ?? [], this.settings));
    return out;
  }

  private loadSent(): Record<string, number> {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
      const out: Record<string, number> = {};
      for (const [key, at] of Object.entries(value as Record<string, unknown>)) if (typeof at === 'number' && Number.isFinite(at)) out[key] = at;
      return out;
    } catch {
      return {};
    }
  }

  private saveSent(sent: Record<string, number>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(sent), { mode: 0o600 });
  }

  /** One pass. Never throws; a failed openNote is not counted against the rate limit. */
  async tick(): Promise<InvestigatorRun> {
    const findings = this.findings();
    const run: InvestigatorRun = { findings, opened: [], rateLimited: [] };
    if (findings.length === 0) return run;
    const sent = this.loadSent();
    const now = this.now();
    for (const finding of findings) {
      const last = sent[finding.key];
      if (last !== undefined && now - last < NOTE_INTERVAL_MS) {
        run.rateLimited.push(finding.key);
        continue;
      }
      try {
        const id = await this.deps.openNote(finding);
        if (id !== undefined) {
          sent[finding.key] = now;
          run.opened.push({ key: finding.key, id });
        }
      } catch {
        // A note that could not be opened is tried again next pass.
      }
    }
    try {
      this.saveSent(sent);
    } catch {
      // A read-only state dir only loses the rate limit.
    }
    return run;
  }
}

/** The text of the note an investigator opens. */
export function noteText(finding: Finding): string {
  const NL = String.fromCharCode(10);
  return ['Background investigator (' + finding.signal + '): ' + finding.title, ...finding.evidence.map((line) => '- ' + line), 'Low priority: nothing was paged and nothing was changed.'].join(NL);
}
