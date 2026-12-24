/**
 * Customer-impact estimator (part 2, feature 95).
 *
 * For an incident's window (opened -> resolved, or now), read two series
 * through the MCP hub, read-only: the error rate (a fraction of requests
 * failing; `error_rate_unit: percent` for 0-100) and the traffic (requests
 * per second). Pair the points by time and estimate:
 *
 *   affected requests = sum over paired points of error_rate(t) x traffic(t) x step
 *
 * where step is the spacing of the points in seconds. With `users_query`
 * (active users at a moment), it also gives the peak of error_rate(t) x users(t):
 * the most users seeing errors at once, which is NOT a count of distinct users.
 *
 * Confidence is high only when both series exist and are complete (a point
 * for at least 90% of the expected steps, no gap over two steps); otherwise
 * it is low, and the gaps are listed. Without both series the answer is
 * "not enough data". The formula and the data points are always shown.
 * Nothing is invented: a missing number stays missing.
 */
import { toolGate, type McpTool, type McpToolCall } from './mcp-guy';
import { extractJson } from './k8s-playbooks';

export const MAX_IMPACT_WINDOW_S = 7 * 24 * 3600;
export const MAX_SHOWN_POINTS = 30;
const NL = String.fromCharCode(10);

export { ImpactConfigSchema, type ImpactConfig } from './team-process-config';
import type { ImpactConfig } from './team-process-config';

export interface Point {
  /** unix seconds */
  t: number;
  v: number;
}

export interface ImpactEstimate {
  status: 'estimate' | 'not_enough_data';
  confidence?: 'high' | 'low';
  from: string;
  to: string;
  stepSeconds?: number;
  affectedRequests?: number;
  peakUsersAffected?: number;
  formula: string;
  /** Why the confidence is what it is, or why there is no estimate. */
  reasons: string[];
  /** The paired points used, at most MAX_SHOWN_POINTS shown. */
  points: Array<{ at: string; errorRate: number; traffic: number; users?: number }>;
  pointCount: number;
}

export const FORMULA = 'affected requests = sum over t of error_rate(t) x traffic(t) x step_seconds';
export const USERS_FORMULA = 'peak users affected = max over t of error_rate(t) x active_users(t) (a peak at one moment, not distinct users)';

/** The step between points: the median spacing. */
export function stepOf(points: readonly Point[]): number | undefined {
  if (points.length < 2) return undefined;
  const gaps: number[] = [];
  for (let i = 1; i < points.length; i++) gaps.push(points[i]!.t - points[i - 1]!.t);
  gaps.sort((a, b) => a - b);
  const mid = gaps[Math.floor(gaps.length / 2)]!;
  return mid > 0 ? mid : undefined;
}

/** Is a series complete over [from, to] at this step? */
export function completeness(points: readonly Point[], from: number, to: number, step: number): { complete: boolean; coverage: number; maxGap: number } {
  const expected = Math.max(1, Math.floor((to - from) / step));
  let maxGap = 0;
  let previous = from;
  for (const point of points) {
    maxGap = Math.max(maxGap, point.t - previous);
    previous = point.t;
  }
  maxGap = Math.max(maxGap, to - previous);
  const coverage = Math.min(1, points.length / expected);
  return { complete: coverage >= 0.9 && maxGap <= 2 * step, coverage, maxGap };
}

export interface EstimateInput {
  from: number;
  to: number;
  errorRate?: readonly Point[];
  traffic?: readonly Point[];
  users?: readonly Point[];
  unit: 'fraction' | 'percent';
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** The estimate from the series. Pure. */
export function estimateImpact(input: EstimateInput): ImpactEstimate {
  const base = { from: iso(input.from), to: iso(input.to), formula: FORMULA + (input.users === undefined ? '' : '; ' + USERS_FORMULA) };
  const inWindow = (series: readonly Point[] | undefined): Point[] =>
    (series ?? []).filter((p) => p.t >= input.from && p.t <= input.to && Number.isFinite(p.v)).sort((a, b) => a.t - b.t);
  const errors = inWindow(input.errorRate);
  const traffic = inWindow(input.traffic);
  const users = input.users === undefined ? undefined : inWindow(input.users);
  const missing: string[] = [];
  if (errors.length === 0) missing.push('no error-rate data in the window');
  if (traffic.length === 0) missing.push('no traffic data in the window');
  if (missing.length > 0) return { status: 'not_enough_data', ...base, reasons: missing, points: [], pointCount: 0 };

  const step = stepOf(traffic) ?? stepOf(errors);
  if (step === undefined) return { status: 'not_enough_data', ...base, reasons: ['too few points to know their spacing'], points: [], pointCount: 0 };

  // Pair by time: each error-rate point with the traffic (and users) point nearest it, within half a step.
  const nearest = (series: readonly Point[], t: number): Point | undefined => {
    let best: Point | undefined;
    for (const p of series) if (Math.abs(p.t - t) * 2 <= step && (best === undefined || Math.abs(p.t - t) < Math.abs(best.t - t))) best = p;
    return best;
  };
  const scale = input.unit === 'percent' ? 0.01 : 1;
  const paired: ImpactEstimate['points'] = [];
  let requests = 0;
  let peakUsers: number | undefined;
  for (const e of errors) {
    const t = nearest(traffic, e.t);
    if (t === undefined) continue;
    const rate = Math.min(1, Math.max(0, e.v * scale));
    const u = users === undefined ? undefined : nearest(users, e.t);
    requests += rate * Math.max(0, t.v) * step;
    if (u !== undefined) peakUsers = Math.max(peakUsers ?? 0, rate * Math.max(0, u.v));
    paired.push({ at: iso(e.t), errorRate: rate, traffic: t.v, ...(u === undefined ? {} : { users: u.v }) });
  }
  if (paired.length === 0) return { status: 'not_enough_data', ...base, reasons: ['the error-rate and traffic points never line up in time'], points: [], pointCount: 0 };

  const reasons: string[] = [];
  const e = completeness(errors, input.from, input.to, step);
  const t = completeness(traffic, input.from, input.to, step);
  if (!e.complete) reasons.push('the error-rate series covers ' + Math.round(e.coverage * 100) + '% of the window (largest gap ' + e.maxGap + ' s)');
  if (!t.complete) reasons.push('the traffic series covers ' + Math.round(t.coverage * 100) + '% of the window (largest gap ' + t.maxGap + ' s)');
  if (paired.length < errors.length) reasons.push((errors.length - paired.length) + ' error-rate point(s) had no traffic point at the same time');
  if (users !== undefined && users.length === 0) reasons.push('no active-users data, so no user estimate');
  const confidence = reasons.length === 0 ? 'high' : 'low';
  if (confidence === 'high') reasons.push('both series exist and cover the whole window');

  return {
    status: 'estimate',
    confidence,
    ...base,
    stepSeconds: step,
    affectedRequests: Math.round(requests),
    ...(peakUsers === undefined ? {} : { peakUsersAffected: Math.round(peakUsers) }),
    reasons,
    points: paired.slice(0, MAX_SHOWN_POINTS),
    pointCount: paired.length,
  };
}

// ---------------------------------------------------------------------------
// Reading the series through the MCP hub
// ---------------------------------------------------------------------------

export interface ImpactHub {
  findTool(name: string): McpTool | undefined;
  callTool(call: McpToolCall): Promise<{ text: string; isError: boolean }>;
}

/** The first series' points from a prom_query_range or datadog_query_metrics answer. */
export function seriesPoints(json: unknown): Point[] | undefined {
  if (json === null || typeof json !== 'object') return undefined;
  const series = (json as { series?: unknown }).series;
  if (!Array.isArray(series) || series.length === 0) return undefined;
  const first = series[0] as { points?: unknown };
  if (!Array.isArray(first?.points)) return undefined;
  const out: Point[] = [];
  for (const point of first.points) {
    if (!Array.isArray(point)) continue;
    const at = typeof point[0] === 'string' ? Date.parse(point[0]) : typeof point[0] === 'number' ? point[0] * 1000 : NaN;
    const raw = point[1];
    const value = typeof raw === 'string' ? Number(raw) : raw;
    if (!Number.isFinite(at) || typeof value !== 'number' || !Number.isFinite(value)) continue;
    out.push({ t: Math.floor(at / 1000), v: value });
  }
  return out;
}

/** One series, read-only, or undefined (tool missing, not read-only, error, no data). */
export async function readSeries(hub: ImpactHub, config: ImpactConfig, query: string, from: number, to: number, triggers: readonly string[] = []): Promise<Point[] | undefined> {
  const tool = config.source === 'prometheus' ? 'prom_query_range' : 'datadog_query_metrics';
  const known = hub.findTool(tool);
  if (known === undefined) return undefined;
  const args: Record<string, unknown> =
    config.source === 'prometheus' ? { query, start: from, end: to, step: config.step_seconds } : { query, from, to };
  const call: McpToolCall = { tool, serverId: known.serverId, args, description: 'customer-impact estimate (read-only)' };
  // Read-only only: a tool the gate would ask about is never called from here.
  if (toolGate(known, call, triggers).needsApproval) return undefined;
  try {
    const result = await hub.callTool(call);
    if (result.isError) return undefined;
    const points = seriesPoints(extractJson(result.text));
    return points === undefined || points.length === 0 ? undefined : points;
  } catch {
    return undefined;
  }
}

export async function estimateFromHub(hub: ImpactHub, config: ImpactConfig, window: { from: number; to: number }, triggers: readonly string[] = []): Promise<ImpactEstimate> {
  const to = window.to;
  const from = Math.max(window.from, to - MAX_IMPACT_WINDOW_S);
  const errorRate = await readSeries(hub, config, config.error_rate_query, from, to, triggers);
  const traffic = await readSeries(hub, config, config.traffic_query, from, to, triggers);
  const users = config.users_query === undefined ? undefined : await readSeries(hub, config, config.users_query, from, to, triggers);
  const estimate = estimateImpact({
    from,
    to,
    unit: config.error_rate_unit,
    ...(errorRate === undefined ? {} : { errorRate }),
    ...(traffic === undefined ? {} : { traffic }),
    ...(config.users_query === undefined ? {} : { users: users ?? [] }),
  });
  if (from > window.from) estimate.reasons.push('the window was cut to the last 7 days (the most one query may read)');
  return estimate;
}

export function formatImpact(estimate: ImpactEstimate, incidentId: string): string {
  if (estimate.status === 'not_enough_data') {
    return ['Customer impact for ' + incidentId + ': not enough data.', ...estimate.reasons.map((reason) => '  - ' + reason), 'Formula: ' + estimate.formula].join(NL);
  }
  const lines = [
    'Customer impact for ' + incidentId + ' (' + estimate.from + ' to ' + estimate.to + ')',
    '  affected requests: about ' + estimate.affectedRequests + ' (confidence: ' + estimate.confidence + ')',
    ...(estimate.peakUsersAffected === undefined ? [] : ['  peak users affected at once: about ' + estimate.peakUsersAffected]),
    'Formula: ' + estimate.formula + ' (step ' + estimate.stepSeconds + ' s)',
    'Why this confidence:',
    ...estimate.reasons.map((reason) => '  - ' + reason),
    'Data points (' + estimate.pointCount + ' paired' + (estimate.pointCount > estimate.points.length ? ', first ' + estimate.points.length + ' shown' : '') + '):',
    ...estimate.points.map((p) => '  ' + p.at + ' error_rate=' + p.errorRate + ' traffic=' + p.traffic + (p.users === undefined ? '' : ' users=' + p.users)),
  ];
  return lines.join(NL);
}
