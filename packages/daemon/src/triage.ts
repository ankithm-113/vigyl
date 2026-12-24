/**
 * Triage (Month 13, feature 27): how bad an alert is, SEV1 to SEV4, and
 * whether it needs someone now or can wait for working hours.
 *
 * Deterministic on purpose: no model call. The same alert with the same
 * catalog at the same hour always gets the same answer, and every point of
 * the score is shown as a reason, so a person can see why it was ranked so
 * and disagree with it.
 *
 * The score: the alert's own level (info 1, warning 2, error 3, critical 4),
 * plus the service's tier (1: +2, 2: +1, 3: 0, 4: -1), plus the blast radius
 * (5 or more dependents +2, 2 to 4 +1), plus repeats (5 or more in 24 hours
 * +1). 6 and up is SEV1, 4-5 SEV2, 3 SEV3, the rest SEV4. SEV1 and SEV2 are
 * always "act now"; SEV3 is "act now" in working hours and "defer" outside
 * them; SEV4 is always "defer".
 */
import { impact, type Catalog } from './catalog';

export type Severity = 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4';
export type TriageAction = 'act-now' | 'defer';
export type TriageLevel = 'info' | 'warning' | 'error' | 'critical';

export interface TriageAlert {
  level: TriageLevel;
  /** Catalog service name, when the alert is about one. */
  service?: string;
  /** What identifies "the same alert" for repeats. */
  key: string;
}

export interface WorkingHours {
  /** Local hour working hours start, 0-23. */
  start: number;
  /** Local hour they end, 1-24 (exclusive). */
  end: number;
  /** Saturday and Sunday count as off hours. */
  weekendsOff: boolean;
}

export const DEFAULT_WORKING_HOURS: WorkingHours = { start: 8, end: 20, weekendsOff: true };

export interface TriageContext {
  catalog?: Catalog;
  /** How many times this alert fired in the last 24 hours, this one included. */
  repeats24h?: number;
  now?: Date;
  hours?: WorkingHours;
}

export interface TriageResult {
  severity: Severity;
  action: TriageAction;
  score: number;
  reasons: string[];
}

const LEVEL_POINTS: Record<TriageLevel, number> = { info: 1, warning: 2, error: 3, critical: 4 };
const TIER_POINTS: Record<number, number> = { 1: 2, 2: 1, 3: 0, 4: -1 };

export function isWorkingHours(now: Date, hours: WorkingHours = DEFAULT_WORKING_HOURS): boolean {
  const day = now.getDay();
  if (hours.weekendsOff && (day === 0 || day === 6)) return false;
  const hour = now.getHours();
  return hour >= hours.start && hour < hours.end;
}

function plural(n: number, word: string): string {
  return n + ' ' + word + (n === 1 ? '' : 's');
}

export function triage(alert: TriageAlert, context: TriageContext = {}): TriageResult {
  const reasons: string[] = [];
  let score = LEVEL_POINTS[alert.level];
  reasons.push(alert.level + ' alert (+' + LEVEL_POINTS[alert.level] + ')');

  const service = alert.service === undefined ? undefined : context.catalog?.services.get(alert.service);
  if (service !== undefined) {
    const points = TIER_POINTS[service.tier] ?? 0;
    score += points;
    reasons.push('tier ' + service.tier + ' service "' + service.name + '" (' + (points >= 0 ? '+' : '') + points + ')');
    const dependents = impact(context.catalog as Catalog, service.name).length;
    if (dependents >= 5) {
      score += 2;
      reasons.push(plural(dependents, 'service') + ' depend on it (+2)');
    } else if (dependents >= 2) {
      score += 1;
      reasons.push(plural(dependents, 'service') + ' depend on it (+1)');
    } else {
      reasons.push(dependents === 0 ? 'nothing depends on it (+0)' : '1 service depends on it (+0)');
    }
  } else if (alert.service !== undefined) {
    reasons.push('"' + alert.service + '" is not in the catalog, so no tier or blast radius (+0)');
  } else {
    reasons.push('no service named, so no tier or blast radius (+0)');
  }

  const repeats = Math.max(1, context.repeats24h ?? 1);
  if (repeats >= 5) {
    score += 1;
    reasons.push('fired ' + repeats + ' times in 24 hours (+1)');
  } else if (repeats > 1) {
    reasons.push('fired ' + repeats + ' times in 24 hours (+0)');
  }

  const severity: Severity = score >= 6 ? 'SEV1' : score >= 4 ? 'SEV2' : score === 3 ? 'SEV3' : 'SEV4';
  const now = context.now ?? new Date();
  const working = isWorkingHours(now, context.hours ?? DEFAULT_WORKING_HOURS);
  let action: TriageAction;
  if (severity === 'SEV1' || severity === 'SEV2') {
    action = 'act-now';
  } else if (severity === 'SEV3') {
    action = working ? 'act-now' : 'defer';
    reasons.push(working ? 'in working hours, so SEV3 is act now' : 'outside working hours, so SEV3 can wait until morning');
  } else {
    action = 'defer';
  }
  return { severity, action, score, reasons };
}

/** One line for an alert's text: "SEV2, act now: error alert (+3); tier 1 ...". */
export function formatTriage(result: TriageResult): string {
  return result.severity + ', ' + (result.action === 'act-now' ? 'act now' : 'can wait') + ': ' + result.reasons.join('; ');
}

/** How often each alert fired in the last 24 hours. In memory; a restart starts it again. */
export class RepeatCounter {
  private readonly seen = new Map<string, number[]>();

  constructor(private readonly windowMs = 24 * 60 * 60 * 1000, private readonly maxKeys = 500) {}

  /** Record one firing and return how many there were in the window, this one included. */
  note(key: string, at: number = Date.now()): number {
    const since = at - this.windowMs;
    const times = (this.seen.get(key) ?? []).filter((t) => t > since);
    times.push(at);
    this.seen.delete(key);
    this.seen.set(key, times.slice(-1000));
    if (this.seen.size > this.maxKeys) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return times.length;
  }
}
