/**
 * Change risk scoring (part 3, feature 172).
 *
 * Every deploy or pull request gets a score from 0 to 100, from:
 *
 *   size              files and lines changed (diff stats, when known)
 *   components        the catalog tier of each touched service (tier 1 weighs most); the repo graph's
 *                     dependents when present
 *   past failures     incidents on those services in the last 30 days
 *   timing            late night, Friday afternoon, the weekend
 *   freeze            a deploy freeze is on now
 *   error budget      the SLO budget left
 *   open incidents    anything still open
 *
 * A high score ADDS an approval reason to the deploy ("high change risk: ...") and suggests a
 * canary. The score can never remove an approval: changeRiskReasons only returns reasons to add,
 * and a low score returns none.
 */

export const DEFAULT_HIGH_RISK = 60;
export const DEFAULT_MEDIUM_RISK = 30;

export interface ChangeComponent {
  name: string;
  /** Catalog tier: 1 is the most important. */
  tier?: number;
  /** Incidents on it in the last 30 days. */
  pastFailures?: number;
  /** Services that depend on it (repo graph or catalog). */
  dependents?: number;
}

export interface ChangeRiskInput {
  files?: number;
  linesChanged?: number;
  components: readonly ChangeComponent[];
  at: Date;
  /** For the time of day and week; the machine's zone when absent. */
  timeZone?: string;
  freezeActive: boolean;
  /** Error budget left, 0 to 1, when an SLO is set. */
  errorBudgetRemaining?: number;
  openIncidents: number;
}

export interface RiskFactor {
  name: string;
  points: number;
  detail: string;
}

export interface ChangeRisk {
  score: number;
  level: 'low' | 'medium' | 'high';
  factors: RiskFactor[];
  canary: boolean;
}

function localParts(at: Date, timeZone: string | undefined): { weekday: number; hour: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(at);
    const weekdayName = parts.find((part) => part.type === 'weekday')?.value ?? '';
    const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '12');
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayName);
    return { weekday: weekday === -1 ? at.getDay() : weekday, hour: Number.isFinite(hour) ? hour : at.getHours() };
  } catch {
    return { weekday: at.getDay(), hour: at.getHours() };
  }
}

export function scoreChange(input: ChangeRiskInput, thresholds: { high?: number; medium?: number } = {}): ChangeRisk {
  const factors: RiskFactor[] = [];
  const add = (name: string, points: number, detail: string): void => {
    if (points > 0) factors.push({ name, points: Math.round(points), detail });
  };

  const lines = Math.max(0, input.linesChanged ?? 0);
  const files = Math.max(0, input.files ?? 0);
  if (lines > 0 || files > 0) {
    const sizePoints = Math.min(25, (lines >= 1000 ? 20 : lines >= 300 ? 12 : lines >= 100 ? 6 : lines > 0 ? 2 : 0) + (files >= 30 ? 5 : files >= 10 ? 3 : 0));
    add('size', sizePoints, files + ' file(s), ' + lines + ' line(s) changed');
  }

  let tierPoints = 0;
  let failurePoints = 0;
  let dependentPoints = 0;
  for (const component of input.components) {
    if (component.tier !== undefined) tierPoints = Math.max(tierPoints, component.tier === 1 ? 20 : component.tier === 2 ? 12 : component.tier === 3 ? 5 : 0);
    failurePoints += Math.min(10, 4 * Math.max(0, component.pastFailures ?? 0));
    dependentPoints = Math.max(dependentPoints, Math.min(10, 2 * Math.max(0, component.dependents ?? 0)));
  }
  const tiers = input.components.filter((component) => component.tier !== undefined).map((component) => component.name + ' tier ' + component.tier);
  add('components', tierPoints, tiers.join(', '));
  add('past failures', Math.min(20, failurePoints), input.components.filter((c) => (c.pastFailures ?? 0) > 0).map((c) => c.name + ': ' + c.pastFailures + ' incident(s) in 30 days').join(', '));
  add('dependents', dependentPoints, input.components.filter((c) => (c.dependents ?? 0) > 0).map((c) => c.name + ': ' + c.dependents + ' dependent service(s)').join(', '));

  const { weekday, hour } = localParts(input.at, input.timeZone);
  if (weekday === 0 || weekday === 6) add('timing', 10, 'a weekend');
  else if (weekday === 5 && hour >= 15) add('timing', 10, 'Friday afternoon');
  else if (hour >= 22 || hour < 6) add('timing', 8, 'late at night (' + hour + ':00)');

  if (input.freezeActive) add('freeze', 25, 'a deploy freeze is on');
  if (input.errorBudgetRemaining !== undefined) {
    const left = input.errorBudgetRemaining;
    add('error budget', left <= 0 ? 20 : left < 0.25 ? 12 : left < 0.5 ? 5 : 0, Math.round(Math.max(0, left) * 100) + '% of the error budget left');
  }
  if (input.openIncidents > 0) add('open incidents', Math.min(15, 8 + 3 * (input.openIncidents - 1)), input.openIncidents + ' incident(s) open');

  const score = Math.min(100, factors.reduce((sum, factor) => sum + factor.points, 0));
  const high = thresholds.high ?? DEFAULT_HIGH_RISK;
  const medium = thresholds.medium ?? DEFAULT_MEDIUM_RISK;
  const level = score >= high ? 'high' : score >= medium ? 'medium' : 'low';
  return { score, level, factors: factors.sort((a, b) => b.points - a.points), canary: level === 'high' };
}

/** Reasons to ADD to the deploy's approval. Never anything to remove. */
export function changeRiskReasons(risk: ChangeRisk): string[] {
  if (risk.level !== 'high') return [];
  const top = risk.factors.slice(0, 3).map((factor) => factor.name + ' (' + factor.detail + ')');
  return ['high change risk (score ' + risk.score + '/100): ' + top.join('; ') + '. Consider a canary first'];
}

export function formatChangeRisk(risk: ChangeRisk): string {
  const NL = String.fromCharCode(10);
  return [
    'Change risk: ' + risk.score + '/100 (' + risk.level + ')' + (risk.canary ? '. Suggest a canary.' : ''),
    ...risk.factors.map((factor) => '- ' + factor.name + ' +' + factor.points + ': ' + factor.detail),
  ].join(NL);
}
