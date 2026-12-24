/**
 * SLOs and error budgets (part 2, feature 96).
 *
 * .vigyl/slos.json names each objective:
 *
 *   { "slos": [
 *     { "service": "api", "objective": 99.9, "window": "30d", "sli": { "source": "uptime" } },
 *     { "service": "web", "objective": 99.5, "window": "28d",
 *       "sli": { "source": "prometheus",
 *                "good_query": "sum(increase(http_requests_ok_total[$window]))",
 *                "total_query": "sum(increase(http_requests_total[$window]))" } } ] }
 *
 * An uptime SLI is read from Vigyl's own probes of monitor.services (the
 * service name must be one of them): SloSampler records one up/down sample per
 * service every slo.sample_seconds in .vigyl/slo/<service>.jsonl. A Prometheus
 * SLI is good/total, each query run read-only through the MCP hub's
 * prom_query with $window replaced by 1h, 6h and the SLO window.
 *
 * The maths, for an objective of O percent:
 *   budget           = 1 - O/100                       (the allowed bad fraction)
 *   bad(w)           = bad samples / samples in w      (uptime), or 1 - good/total (Prometheus)
 *   burn rate(w)     = bad(w) / budget                 (1 = spending exactly on pace)
 *   budget remaining = 1 - bad(window) / budget        (<= 0 is exhausted)
 * Fast burn is a 1h burn rate of at least 14.4 (2% of a 30-day budget in an
 * hour); slow burn a 6h burn rate of at least 6 (5% in six hours).
 *
 * Deploys: when any budget is below slo.low_budget_percent (25), a deploy
 * gets an approval reason ("error budget low"). It is never refused on that
 * alone: only slo.block_when_exhausted, with a budget at or below zero, refuses.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

export const SLO_FILE = 'slos.json';
export const SLO_SAMPLES_DIR = 'slo';
export const SLO_STATUS_FILE = 'status.json';
export const FAST_BURN = 14.4;
export const SLOW_BURN = 6;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_WINDOW_MS = 90 * DAY_MS;
const NL = String.fromCharCode(10);
const SERVICE = new RegExp('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
const WINDOW = new RegExp('^([0-9]{1,3})([dh])$');

export const SloConfigSchema = z
  .object({
    /** A budget below this percentage adds "error budget low" to deploys. */
    low_budget_percent: z.number().min(0).max(100).default(25),
    /** Refuse deploys while a budget is exhausted. Off: only a reason is added. */
    block_when_exhausted: z.boolean().default(false),
    /** How often the uptime probes are sampled for uptime SLIs. */
    sample_seconds: z.number().int().min(10).max(3600).default(60),
  })
  .strict();

export type SloConfig = z.infer<typeof SloConfigSchema>;

const UptimeSli = z.object({ source: z.literal('uptime') }).strict();
const PrometheusSli = z
  .object({
    source: z.literal('prometheus'),
    good_query: z.string().min(1).max(500),
    total_query: z.string().min(1).max(500),
  })
  .strict();

const SloSchema = z
  .object({
    service: z.string().regex(SERVICE),
    objective: z.number().gt(0).lt(100),
    window: z.string().regex(WINDOW).default('30d'),
    sli: z.union([UptimeSli, PrometheusSli]),
  })
  .strict()
  .refine((slo) => windowMs(slo.window) <= MAX_WINDOW_MS && windowMs(slo.window) >= HOUR_MS, { message: 'window is 1h to 90d' });

export const SlosFileSchema = z.object({ slos: z.array(SloSchema).max(50) }).strict();

export type Slo = z.infer<typeof SloSchema>;

export function windowMs(window: string): number {
  const match = WINDOW.exec(window);
  if (match === null) return 0;
  return Number(match[1]) * (match[2] === 'd' ? DAY_MS : HOUR_MS);
}

export type SloLoad = { status: 'missing'; slos: [] } | { status: 'ok'; slos: Slo[] } | { status: 'invalid'; slos: []; errors: string[] };

export function sloFile(stateDir: string): string {
  return path.join(stateDir, SLO_FILE);
}

/** Read .vigyl/slos.json. A missing file is "no SLOs"; a broken one says why. */
export function loadSlos(stateDir: string): SloLoad {
  let raw: string;
  try {
    raw = fs.readFileSync(sloFile(stateDir), 'utf8');
  } catch {
    return { status: 'missing', slos: [] };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { status: 'invalid', slos: [], errors: [SLO_FILE + ' is not valid JSON'] };
  }
  const parsed = SlosFileSchema.safeParse(json);
  if (!parsed.success) {
    return { status: 'invalid', slos: [], errors: parsed.error.issues.slice(0, 10).map((issue) => issue.path.join('.') + ': ' + issue.message) };
  }
  return { status: 'ok', slos: parsed.data.slos };
}

// ---------------------------------------------------------------------------
// Uptime samples
// ---------------------------------------------------------------------------

export interface UptimeSample {
  /** ms since the epoch. */
  t: number;
  up: boolean;
}

function samplesFile(stateDir: string, service: string): string {
  if (!SERVICE.test(service)) throw new Error('not a service name');
  return path.join(stateDir, SLO_SAMPLES_DIR, service + '.jsonl');
}

export function appendSample(stateDir: string, service: string, sample: UptimeSample): void {
  const file = samplesFile(stateDir, service);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ t: sample.t, up: sample.up }) + NL, { mode: 0o600 });
}

/** Samples at or after `since`, oldest first. Unreadable lines are skipped. */
export function readSamples(stateDir: string, service: string, since: number): UptimeSample[] {
  let raw: string;
  try {
    raw = fs.readFileSync(samplesFile(stateDir, service), 'utf8');
  } catch {
    return [];
  }
  const out: UptimeSample[] = [];
  for (const line of raw.split(NL)) {
    if (line === '') continue;
    try {
      const value = JSON.parse(line) as { t?: unknown; up?: unknown };
      if (typeof value.t === 'number' && Number.isFinite(value.t) && typeof value.up === 'boolean' && value.t >= since) out.push({ t: value.t, up: value.up });
    } catch {
      continue;
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Drop samples older than `keepMs`. Returns how many were kept. */
export function pruneSamples(stateDir: string, service: string, now: number, keepMs: number): number {
  const kept = readSamples(stateDir, service, now - keepMs);
  const file = samplesFile(stateDir, service);
  const text = kept.map((sample) => JSON.stringify(sample)).join(NL) + (kept.length === 0 ? '' : NL);
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return kept.length;
}

/** The bad fraction of the samples in (now - ms, now], and how many there were. */
export function uptimeBadFraction(samples: readonly UptimeSample[], now: number, ms: number): { bad: number | undefined; count: number } {
  let total = 0;
  let down = 0;
  for (const sample of samples) {
    // (now - ms, now]: a sample exactly one window ago belongs to the window before.
    if (sample.t <= now - ms || sample.t > now) continue;
    total += 1;
    if (!sample.up) down += 1;
  }
  return { bad: total === 0 ? undefined : down / total, count: total };
}

// ---------------------------------------------------------------------------
// The maths
// ---------------------------------------------------------------------------

export type BurnState = 'fast' | 'slow' | 'ok' | 'unknown';

export interface SloStatus {
  service: string;
  objective: number;
  window: string;
  source: 'uptime' | 'prometheus';
  /** The allowed bad fraction: 1 - objective/100. */
  budget: number;
  /** Bad fraction over the whole window; undefined without data. */
  badFraction?: number;
  /** 1 - badFraction/budget; undefined without data. */
  budgetRemaining?: number;
  burn1h?: number;
  burn6h?: number;
  burn: BurnState;
  /** Below the low-budget line. */
  low: boolean;
  exhausted: boolean;
  /** How much of the window the data covers, 0-1, for uptime SLIs. */
  coverage?: number;
  notes: string[];
  evaluatedAt: string;
}

export interface BadFractions {
  window?: number;
  h1?: number;
  h6?: number;
  coverage?: number;
  notes?: string[];
}

export function errorBudget(objective: number): number {
  return 1 - objective / 100;
}

export function burnRate(bad: number | undefined, budget: number): number | undefined {
  if (bad === undefined || !(budget > 0)) return undefined;
  return bad / budget;
}

export function burnState(burn1h: number | undefined, burn6h: number | undefined): BurnState {
  if (burn1h === undefined && burn6h === undefined) return 'unknown';
  if (burn1h !== undefined && burn1h >= FAST_BURN) return 'fast';
  if (burn6h !== undefined && burn6h >= SLOW_BURN) return 'slow';
  return 'ok';
}

/** Turn the bad fractions into the status. Pure. */
export function sloStatus(slo: Slo, fractions: BadFractions, settings: Pick<SloConfig, 'low_budget_percent'>, now: Date): SloStatus {
  const budget = errorBudget(slo.objective);
  const remaining = fractions.window === undefined ? undefined : 1 - fractions.window / budget;
  const burn1h = burnRate(fractions.h1, budget);
  const burn6h = burnRate(fractions.h6, budget);
  const notes = [...(fractions.notes ?? [])];
  if (fractions.window === undefined) notes.push('no data for the window yet');
  return {
    service: slo.service,
    objective: slo.objective,
    window: slo.window,
    source: slo.sli.source,
    budget,
    ...(fractions.window === undefined ? {} : { badFraction: fractions.window }),
    ...(remaining === undefined ? {} : { budgetRemaining: remaining }),
    ...(burn1h === undefined ? {} : { burn1h }),
    ...(burn6h === undefined ? {} : { burn6h }),
    burn: burnState(burn1h, burn6h),
    low: remaining !== undefined && remaining * 100 < settings.low_budget_percent,
    exhausted: remaining !== undefined && remaining <= 0,
    ...(fractions.coverage === undefined ? {} : { coverage: fractions.coverage }),
    notes,
    evaluatedAt: now.toISOString(),
  };
}

/** The bad fractions of an uptime SLI from the recorded samples. */
export function uptimeFractions(slo: Slo, samples: readonly UptimeSample[], now: number, sampleSeconds: number): BadFractions {
  const ms = windowMs(slo.window);
  const window = uptimeBadFraction(samples, now, ms);
  const h1 = uptimeBadFraction(samples, now, HOUR_MS);
  const h6 = uptimeBadFraction(samples, now, 6 * HOUR_MS);
  const expected = Math.max(1, Math.floor(ms / (sampleSeconds * 1000)));
  const coverage = Math.min(1, window.count / expected);
  const notes: string[] = [];
  if (window.count > 0 && coverage < 0.5) notes.push('samples cover ' + Math.round(coverage * 100) + '% of the window: read it as a partial picture');
  return {
    ...(window.bad === undefined ? {} : { window: window.bad }),
    ...(h1.bad === undefined ? {} : { h1: h1.bad }),
    ...(h6.bad === undefined ? {} : { h6: h6.bad }),
    coverage,
    notes,
  };
}

/** $window in a query, as Prometheus writes durations. */
export function withWindow(query: string, window: string): string {
  return query.split('$window').join(window);
}

/** 1 - good/total, or undefined when either is missing or total is not positive. */
export function ratioBadFraction(good: number | undefined, total: number | undefined): number | undefined {
  if (good === undefined || total === undefined || !(total > 0)) return undefined;
  return Math.min(1, Math.max(0, 1 - good / total));
}

// ---------------------------------------------------------------------------
// Deploys
// ---------------------------------------------------------------------------

export interface DeployBudgetCheck {
  /** Approval reasons to add. */
  reasons: string[];
  /** Set only with block_when_exhausted and an exhausted budget. */
  block?: string;
}

function percent(value: number): string {
  return (Math.round(value * 1000) / 10).toFixed(1) + '%';
}

/** What the error budgets say about a deploy. */
export function deployBudgetCheck(statuses: readonly SloStatus[], settings: Pick<SloConfig, 'low_budget_percent' | 'block_when_exhausted'>): DeployBudgetCheck {
  const reasons: string[] = [];
  const exhausted: string[] = [];
  for (const status of statuses) {
    if (status.budgetRemaining === undefined) continue;
    if (status.exhausted) exhausted.push(status.service);
    if (status.low) {
      reasons.push(
        'error budget low: ' + status.service + ' has ' + percent(Math.max(0, status.budgetRemaining)) + ' of its ' + status.window +
          ' budget left (below ' + settings.low_budget_percent + '%); consider slowing risky releases',
      );
    }
  }
  if (settings.block_when_exhausted && exhausted.length > 0) {
    return { reasons, block: 'Deploys are paused: the error budget is exhausted for ' + exhausted.join(', ') + ' (slo.block_when_exhausted).' };
  }
  return { reasons };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function rate(value: number | undefined): string {
  return value === undefined ? 'n/a' : (Math.round(value * 100) / 100).toString() + 'x';
}

export function formatSloStatus(status: SloStatus): string {
  const lines = [
    status.service + ': objective ' + status.objective + '% over ' + status.window + ' (' + status.source + ')',
    '  budget remaining: ' + (status.budgetRemaining === undefined ? 'unknown' : percent(status.budgetRemaining)) +
      (status.exhausted ? ' (exhausted)' : status.low ? ' (low)' : ''),
    '  burn rate: 1h ' + rate(status.burn1h) + ', 6h ' + rate(status.burn6h) + ' (' + status.burn + ')',
  ];
  if (status.coverage !== undefined) lines.push('  data: ' + Math.round(status.coverage * 100) + '% of the window sampled');
  for (const note of status.notes) lines.push('  note: ' + note);
  return lines.join(NL);
}

export function formatSloReport(statuses: readonly SloStatus[]): string {
  if (statuses.length === 0) return 'No SLOs. Define them in .vigyl/slos.json (docs/SLO.md).';
  return statuses.map(formatSloStatus).join(NL + NL);
}

/** The daemon's last evaluation, for `vigyl slo` (Prometheus SLIs need the running daemon's MCP hub). */
export function writeSloStatusCache(stateDir: string, statuses: readonly SloStatus[]): void {
  const file = path.join(stateDir, SLO_SAMPLES_DIR, SLO_STATUS_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ statuses }, null, 2) + NL, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readSloStatusCache(stateDir: string): SloStatus[] {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(stateDir, SLO_SAMPLES_DIR, SLO_STATUS_FILE), 'utf8')) as { statuses?: unknown };
    return Array.isArray(value.statuses) ? (value.statuses as SloStatus[]) : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// The evaluator
// ---------------------------------------------------------------------------

export interface SloEvaluatorOptions {
  stateDir: string;
  settings: SloConfig;
  /** One read-only Prometheus instant query; undefined when not connected or not a number. */
  promScalar?: (query: string) => Promise<number | undefined>;
  now?: () => Date;
}

/** Evaluate every SLO in slos.json. Never throws: a broken file or source becomes a note. */
export async function evaluateSlos(options: SloEvaluatorOptions): Promise<{ load: SloLoad; statuses: SloStatus[] }> {
  const now = (options.now ?? (() => new Date()))();
  const load = loadSlos(options.stateDir);
  const statuses: SloStatus[] = [];
  for (const slo of load.slos) {
    let fractions: BadFractions;
    if (slo.sli.source === 'uptime') {
      const samples = readSamples(options.stateDir, slo.service, now.getTime() - windowMs(slo.window));
      fractions = uptimeFractions(slo, samples, now.getTime(), options.settings.sample_seconds);
    } else if (options.promScalar === undefined) {
      fractions = { notes: ['the Prometheus MCP server is not connected (prom_query)'] };
    } else {
      const sli = slo.sli;
      const read = async (window: string): Promise<number | undefined> => {
        try {
          const good = await options.promScalar!(withWindow(sli.good_query, window));
          const total = await options.promScalar!(withWindow(sli.total_query, window));
          return ratioBadFraction(good, total);
        } catch {
          return undefined;
        }
      };
      const window = await read(slo.window);
      const h1 = await read('1h');
      const h6 = await read('6h');
      fractions = {
        ...(window === undefined ? {} : { window }),
        ...(h1 === undefined ? {} : { h1 }),
        ...(h6 === undefined ? {} : { h6 }),
      };
    }
    statuses.push(sloStatus(slo, fractions, options.settings, now));
  }
  return { load, statuses };
}
