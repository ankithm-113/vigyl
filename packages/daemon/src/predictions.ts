/**
 * Predictive prevention (part 3, feature 171).
 *
 * When an incident opens, the signals of that moment are kept (.vigyl/incident-signals.json):
 * memory growth, p95 growth, disk use, days to a full disk, queue growth. Later, the current
 * signals are compared with those snapshots. A past incident whose abnormal signals are (mostly)
 * abnormal again now is a match, and two or more matches make a warning:
 *
 *   "this pattern preceded 2 outages (inc-..., inc-...)", with a confidence and the exact signals.
 *
 * A warning only: nothing here can act, open an incident or page. A runbook that matches the
 * signals is suggested by name.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const INCIDENT_SIGNALS_FILENAME = 'incident-signals.json';
export const MAX_SNAPSHOTS = 500;
export const DEFAULT_MIN_MATCHES = 2;
export const DEFAULT_MIN_SIMILARITY = 0.6;

/** Named signals; each has the side of its threshold that counts as abnormal. */
export const SIGNALS = {
  memory_growth_pct: { threshold: 10, abnormal: 'above' },
  p95_growth_pct: { threshold: 25, abnormal: 'above' },
  disk_percent: { threshold: 85, abnormal: 'above' },
  disk_days_to_full: { threshold: 7, abnormal: 'below' },
  queue_growth_pct: { threshold: 50, abnormal: 'above' },
  memory_percent: { threshold: 90, abnormal: 'above' },
} as const;
export type SignalName = keyof typeof SIGNALS;
export type Signals = Partial<Record<SignalName, number>>;

export function isSignalName(name: string): name is SignalName {
  return Object.prototype.hasOwnProperty.call(SIGNALS, name);
}

export function abnormal(signals: Signals): SignalName[] {
  const out: SignalName[] = [];
  for (const [name, value] of Object.entries(signals)) {
    if (!isSignalName(name) || typeof value !== 'number' || !Number.isFinite(value)) continue;
    const rule = SIGNALS[name];
    if (rule.abnormal === 'above' ? value >= rule.threshold : value <= rule.threshold) out.push(name);
  }
  return out.sort();
}

export interface SignalSnapshot {
  incidentId: string;
  title: string;
  service?: string;
  at: string;
  signals: Signals;
}

export interface Prediction {
  text: string;
  /** 0 to 1. */
  confidence: number;
  /** The exact signals used, with their values now and the threshold that made them count. */
  signals: Array<{ name: SignalName; value: number; threshold: number; abnormal: 'above' | 'below' }>;
  incidents: Array<{ id: string; title: string; at: string; similarity: number }>;
  runbook?: string;
}

function jaccard(a: readonly string[], b: readonly string[]): number {
  const left = new Set(a);
  const right = new Set(b);
  let both = 0;
  for (const item of left) if (right.has(item)) both += 1;
  const union = new Set([...left, ...right]).size;
  return union === 0 ? 0 : both / union;
}

export interface PredictOptions {
  minMatches?: number;
  minSimilarity?: number;
  /** A runbook name for these signals (and the matched incidents' titles), if one fits. */
  findRunbook?: (query: string) => string | undefined;
}

/** A warning when the current pattern matches enough past incidents; otherwise undefined. */
export function predict(current: Signals, history: readonly SignalSnapshot[], options: PredictOptions = {}): Prediction | undefined {
  const minMatches = Math.max(1, options.minMatches ?? DEFAULT_MIN_MATCHES);
  const minSimilarity = options.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const now = abnormal(current);
  if (now.length === 0) return undefined;
  const matches: Prediction['incidents'] = [];
  for (const snapshot of history) {
    const then = abnormal(snapshot.signals);
    if (then.length === 0) continue;
    const similarity = jaccard(now, then);
    if (similarity >= minSimilarity) matches.push({ id: snapshot.incidentId, title: snapshot.title, at: snapshot.at, similarity: Math.round(similarity * 100) / 100 });
  }
  if (matches.length < minMatches) return undefined;
  matches.sort((a, b) => b.similarity - a.similarity || b.at.localeCompare(a.at));
  const mean = matches.reduce((sum, match) => sum + match.similarity, 0) / matches.length;
  // More matches make it likelier, but a pattern is never certain.
  const confidence = Math.round(Math.min(0.95, mean * (1 - 1 / (matches.length + 1))) * 100) / 100;
  const used = now.map((name) => ({ name, value: current[name] as number, threshold: SIGNALS[name].threshold, abnormal: SIGNALS[name].abnormal }));
  const shown = matches.slice(0, 5);
  const runbook = options.findRunbook?.(now.join(' ') + ' ' + shown.map((match) => match.title).join(' '));
  return {
    text:
      'This pattern preceded ' + matches.length + ' outage' + (matches.length === 1 ? '' : 's') + ' (' + shown.map((match) => match.id).join(', ') + (matches.length > shown.length ? ', ...' : '') + '). ' +
      'Signals: ' + used.map((signal) => signal.name + ' ' + signal.value + ' (' + signal.abnormal + ' ' + signal.threshold + ')').join(', ') + '. ' +
      'Confidence ' + Math.round(confidence * 100) + '%. A warning only; nothing was changed.' +
      (runbook === undefined ? '' : ' Runbook that may fit: ' + runbook + '.'),
    confidence,
    signals: used,
    incidents: shown,
    ...(runbook === undefined ? {} : { runbook }),
  };
}

export class SignalSnapshots {
  readonly file: string;

  constructor(stateDir: string) {
    this.file = path.join(stateDir, INCIDENT_SIGNALS_FILENAME);
  }

  all(): SignalSnapshot[] {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      if (!Array.isArray(value)) return [];
      return value.filter((item): item is SignalSnapshot => typeof item === 'object' && item !== null && typeof (item as SignalSnapshot).incidentId === 'string' && typeof (item as SignalSnapshot).signals === 'object');
    } catch {
      return [];
    }
  }

  has(incidentId: string): boolean {
    return this.all().some((snapshot) => snapshot.incidentId === incidentId);
  }

  /** Keep the signals at an incident's start. Once per incident. */
  record(snapshot: SignalSnapshot): boolean {
    const all = this.all();
    if (all.some((existing) => existing.incidentId === snapshot.incidentId)) return false;
    const clean: Signals = {};
    for (const [name, value] of Object.entries(snapshot.signals)) if (isSignalName(name) && typeof value === 'number' && Number.isFinite(value)) clean[name] = value;
    all.push({ ...snapshot, title: snapshot.title.slice(0, 200), signals: clean });
    if (all.length > MAX_SNAPSHOTS) all.splice(0, all.length - MAX_SNAPSHOTS);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(all), { mode: 0o600 });
    return true;
  }
}
