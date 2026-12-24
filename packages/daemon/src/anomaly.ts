/**
 * Anomaly detection on the health monitor's own readings (Month 10).
 *
 * Each metric (cpu, memory, disk, and every service probe's latency) keeps a
 * rolling window of its recent samples in <workspace>/.vigyl/baselines.json.
 * A reading is judged against the window it has not yet joined:
 *
 *   - nothing is judged until the window holds min_samples readings;
 *   - the spread is never taken as less than a floor (1% of the mean, or an
 *     absolute minimum per metric), so a metric that barely moves cannot turn
 *     a rounding wobble into "12 sigma";
 *   - only readings ABOVE the usual level count: a CPU that goes quiet or a
 *     disk that frees up is not an incident;
 *   - one high reading is noise: an alert needs `consecutive` readings in a
 *     row at warn_sigma or more, and is critical at critical_sigma;
 *   - at most one alert per metric per cooldown_minutes.
 *
 * Fixes to the guide's version: it judged a reading after adding it to the
 * window it was judged against; a stddev of zero silently disabled a metric
 * forever, and a stddev of 0.01 made every wobble an anomaly; one reading was
 * enough to alert, with no cooldown; it parsed `top` output with regexes; and
 * it saved to ~/.vigyl with no validation, mode or atomic write.
 *
 * High readings are held out of the window while they last, so a short spike
 * does not widen the spread it is judged by. A shift that lasts RELEARN_AFTER
 * readings is accepted as the new normal.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { logger } from './logger';

export interface AnomalySettings {
  enabled: boolean;
  window_samples: number;
  min_samples: number;
  warn_sigma: number;
  critical_sigma: number;
  consecutive: number;
  cooldown_minutes: number;
}

export const DEFAULT_ANOMALY_SETTINGS: AnomalySettings = {
  enabled: false,
  window_samples: 100,
  min_samples: 20,
  warn_sigma: 3,
  critical_sigma: 4,
  consecutive: 2,
  cooldown_minutes: 30,
};

export const BASELINES_FILENAME = 'baselines.json';
/** High readings in a row after which the new level is learned. */
export const RELEARN_AFTER = 10;

export interface AnomalySample {
  metric: string;
  value: number;
}

export interface AnomalyAlert {
  metric: string;
  value: number;
  mean: number;
  /** The spread used: the window's stddev, or the floor when that is larger. */
  spread: number;
  sigma: number;
  severity: 'warning' | 'critical';
  message: string;
}

/** The smallest spread a metric is judged by, in its own unit. */
export function spreadFloor(metric: string, mean: number): number {
  const absolute =
    metric === 'cpu' ? 2 : metric === 'memory' ? 1 : metric === 'disk' ? 0.5 : metric.startsWith('service:') ? 5 : 1;
  return Math.max(absolute, Math.abs(mean) * 0.01);
}

function describe(metric: string): { label: string; unit: string } {
  if (metric === 'cpu') return { label: 'CPU', unit: '%' };
  if (metric === 'memory') return { label: 'Memory', unit: '%' };
  if (metric === 'disk') return { label: 'Disk', unit: '%' };
  if (metric.startsWith('service:')) return { label: 'Service ' + metric.slice('service:'.length) + ' latency', unit: ' ms' };
  return { label: metric, unit: '' };
}

function round(value: number, places = 1): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

const MetricStateSchema = z.strictObject({
  samples: z.array(z.number().finite()).max(10_000),
  held: z.array(z.number().finite()).max(10_000),
  streak: z.number().int().min(0),
  lastAlertAt: z.number().finite().optional(),
});
type MetricState = z.infer<typeof MetricStateSchema>;

const BaselinesSchema = z.strictObject({
  version: z.literal(1),
  metrics: z.record(z.string().min(1).max(200), MetricStateSchema),
});

export interface AnomalyDetectorOptions {
  /** The workspace's .vigyl directory. Omit for an in-memory detector (tests). */
  stateDir?: string;
  settings?: Partial<AnomalySettings>;
  now?: () => number;
}

export class AnomalyDetector {
  readonly settings: AnomalySettings;
  private readonly file: string | undefined;
  private readonly now: () => number;
  private readonly metrics = new Map<string, MetricState>();

  constructor(options: AnomalyDetectorOptions = {}) {
    this.settings = { ...DEFAULT_ANOMALY_SETTINGS, ...options.settings };
    this.file = options.stateDir === undefined ? undefined : path.join(options.stateDir, BASELINES_FILENAME);
    this.now = options.now ?? Date.now;
    this.load();
  }

  /** The current window for one metric, for tests and /monitor. */
  baseline(metric: string): { samples: number; mean: number; stddev: number } | undefined {
    const state = this.metrics.get(metric);
    if (state === undefined) return undefined;
    const { mean, stddev } = stats(state.samples);
    return { samples: state.samples.length, mean, stddev };
  }

  /** Judge one reading, then learn from it. Returns an alert when one is due. */
  observe(metric: string, value: number): AnomalyAlert | undefined {
    if (!Number.isFinite(value)) return undefined;
    let state = this.metrics.get(metric);
    if (state === undefined) {
      state = { samples: [], held: [], streak: 0 };
      this.metrics.set(metric, state);
    }

    if (state.samples.length < this.settings.min_samples) {
      this.learn(state, value);
      return undefined;
    }

    const { mean, stddev } = stats(state.samples);
    const spread = Math.max(stddev, spreadFloor(metric, mean));
    const sigma = (value - mean) / spread;

    if (sigma < this.settings.warn_sigma) {
      // Back to normal: a short spike's readings are dropped, not learned.
      state.streak = 0;
      state.held = [];
      this.learn(state, value);
      return undefined;
    }

    state.streak += 1;
    state.held.push(value);
    if (state.held.length >= RELEARN_AFTER) {
      for (const held of state.held) this.learn(state, held);
      state.held = [];
    }
    if (state.streak < this.settings.consecutive) return undefined;

    const now = this.now();
    const cooldownMs = this.settings.cooldown_minutes * 60_000;
    if (state.lastAlertAt !== undefined && now - state.lastAlertAt < cooldownMs) return undefined;
    state.lastAlertAt = now;

    const severity = sigma >= this.settings.critical_sigma ? 'critical' : 'warning';
    const { label, unit } = describe(metric);
    return {
      metric,
      value,
      mean,
      spread,
      sigma,
      severity,
      message:
        label + ' anomaly (' + severity + '): ' + round(value) + unit + ', usually ' + round(mean) + unit +
        ' +/- ' + round(spread) + ' (' + round(sigma) + ' sigma above, ' + state.streak + ' readings in a row)',
    };
  }

  /** Judge a tick's readings and save the baselines once. */
  observeAll(samples: readonly AnomalySample[]): AnomalyAlert[] {
    const alerts: AnomalyAlert[] = [];
    for (const sample of samples) {
      const alert = this.observe(sample.metric, sample.value);
      if (alert !== undefined) alerts.push(alert);
    }
    this.save();
    return alerts;
  }

  /** Write baselines.json atomically, owner-only. A failure is logged, never thrown. */
  save(): void {
    if (this.file === undefined) return;
    try {
      const body = { version: 1 as const, metrics: Object.fromEntries(this.metrics) };
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = this.file + '.' + process.pid + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(body), { mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, this.file);
    } catch (err) {
      logger.warn('Could not save anomaly baselines', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  private learn(state: MetricState, value: number): void {
    state.samples.push(value);
    const excess = state.samples.length - this.settings.window_samples;
    if (excess > 0) state.samples.splice(0, excess);
  }

  private load(): void {
    if (this.file === undefined) return;
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    try {
      const parsed = BaselinesSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) throw new Error('does not match the schema');
      for (const [metric, state] of Object.entries(parsed.data.metrics)) {
        const samples = state.samples.slice(-this.settings.window_samples);
        this.metrics.set(metric, {
          samples,
          held: state.held.slice(-RELEARN_AFTER),
          streak: state.streak,
          ...(state.lastAlertAt === undefined ? {} : { lastAlertAt: state.lastAlertAt }),
        });
      }
    } catch (err) {
      // A bad file costs the learned baselines, never the monitor.
      logger.warn('Ignoring unreadable anomaly baselines; learning again', {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function stats(samples: readonly number[]): { mean: number; stddev: number } {
  if (samples.length === 0) return { mean: 0, stddev: 0 };
  const mean = samples.reduce((sum, x) => sum + x, 0) / samples.length;
  const variance = samples.reduce((sum, x) => sum + (x - mean) * (x - mean), 0) / samples.length;
  return { mean, stddev: Math.sqrt(variance) };
}
