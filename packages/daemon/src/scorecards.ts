/**
 * Blameless review scorecards (part 2, feature 94).
 *
 * Per incident, from the incident file and its postmortem only:
 *   time to detect       first alert before the incident -> the incident opened
 *   time to acknowledge  opened -> the first action by a person (status, note,
 *                        severity or details; alerts and system events do not count)
 *   time to mitigate     opened -> the first status "monitoring"
 *   time to resolve      opened -> resolved
 *   follow-ups           checked / all checkboxes in .vigyl/postmortems/<id>.md
 *
 * Team trends are the same numbers over the last 90 days: medians, counts and
 * the follow-up completion rate, by severity and in total.
 *
 * Blameless on purpose: nothing here is per person. No scorecard holds a name,
 * an owner key or who did what, and nothing is ranked. A number that cannot
 * be worked out from the data is "not known", never a guess.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Incident } from './incidents';

export const TREND_DAYS = 90;
/** An alert this long before the incident opened still counts as its detection. */
export const DETECTION_LOOKBACK_MS = 6 * 60 * 60_000;
const NL = String.fromCharCode(10);
const DAY_MS = 24 * 60 * 60_000;

export interface AlertTime {
  at: string;
}

export interface FollowUps {
  done: number;
  total: number;
}

export interface Scorecard {
  incidentId: string;
  severity: string;
  status: string;
  /** All durations in ms; undefined is "not known". */
  timeToDetectMs?: number;
  timeToAcknowledgeMs?: number;
  timeToMitigateMs?: number;
  timeToResolveMs?: number;
  followUps?: FollowUps;
}

/** Count "- [ ]" and "- [x]" lines in a postmortem. */
export function countFollowUps(markdown: string): FollowUps {
  let done = 0;
  let total = 0;
  for (const raw of markdown.split(NL)) {
    const line = raw.trim();
    if (!(line.startsWith('- [') || line.startsWith('* ['))) continue;
    const mark = line.slice(3, 4);
    if (line.slice(4, 5) !== ']') continue;
    if (mark === ' ') total += 1;
    else if (mark === 'x' || mark === 'X') {
      total += 1;
      done += 1;
    }
  }
  return { done, total };
}

export function postmortemFile(stateDir: string, incidentId: string): string {
  return path.join(stateDir, 'postmortems', incidentId + '.md');
}

export function readFollowUps(stateDir: string, incidentId: string): FollowUps | undefined {
  try {
    return countFollowUps(fs.readFileSync(postmortemFile(stateDir, incidentId), 'utf8'));
  } catch {
    return undefined;
  }
}

function ms(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
}

const PERSON_EVENTS = new Set(['status', 'note', 'severity', 'details']);

/** One incident's scorecard. Pure. */
export function scorecard(incident: Incident, options: { alerts?: readonly AlertTime[]; followUps?: FollowUps } = {}): Scorecard {
  const opened = ms(incident.startedAt);
  const card: Scorecard = { incidentId: incident.id, severity: incident.severity, status: incident.status };
  if (opened === undefined) return card;

  // Detection: the earliest alert at or before the opening, within the lookback.
  const alertTimes = [
    ...incident.events.filter((event) => event.kind === 'alert').map((event) => ms(event.at)),
    ...(options.alerts ?? []).map((alert) => ms(alert.at)),
  ].filter((t): t is number => t !== undefined && t <= opened && t >= opened - DETECTION_LOOKBACK_MS);
  if (alertTimes.length > 0) card.timeToDetectMs = opened - Math.min(...alertTimes);

  const after = incident.events.filter((event) => event.kind !== 'opened').map((event) => ({ event, t: ms(event.at) }));
  const ack = after.find(({ event, t }) => t !== undefined && t >= opened && event.by !== 'system' && PERSON_EVENTS.has(event.kind));
  if (ack?.t !== undefined) card.timeToAcknowledgeMs = ack.t - opened;
  const mitigated = after.find(({ event, t }) => t !== undefined && event.kind === 'status' && event.status === 'monitoring');
  if (mitigated?.t !== undefined) card.timeToMitigateMs = Math.max(0, mitigated.t - opened);
  const resolved = ms(incident.resolvedAt);
  if (incident.status === 'resolved' && resolved !== undefined) card.timeToResolveMs = Math.max(0, resolved - opened);
  if (options.followUps !== undefined) card.followUps = { ...options.followUps };
  return card;
}

export interface TrendGroup {
  incidents: number;
  medianDetectMs?: number;
  medianAcknowledgeMs?: number;
  medianMitigateMs?: number;
  medianResolveMs?: number;
  /** checked / total over every postmortem with checkboxes; undefined with none. */
  followUpCompletion?: number;
  followUpsDone: number;
  followUpsTotal: number;
}

export interface TeamTrends {
  days: number;
  from: string;
  to: string;
  total: TrendGroup;
  bySeverity: Record<string, TrendGroup>;
}

export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function group(cards: readonly Scorecard[]): TrendGroup {
  const pick = (key: 'timeToDetectMs' | 'timeToAcknowledgeMs' | 'timeToMitigateMs' | 'timeToResolveMs'): number | undefined =>
    median(cards.map((card) => card[key]).filter((v): v is number => v !== undefined));
  const done = cards.reduce((sum, card) => sum + (card.followUps?.done ?? 0), 0);
  const total = cards.reduce((sum, card) => sum + (card.followUps?.total ?? 0), 0);
  const out: TrendGroup = { incidents: cards.length, followUpsDone: done, followUpsTotal: total };
  const d = pick('timeToDetectMs');
  const a = pick('timeToAcknowledgeMs');
  const m = pick('timeToMitigateMs');
  const r = pick('timeToResolveMs');
  if (d !== undefined) out.medianDetectMs = d;
  if (a !== undefined) out.medianAcknowledgeMs = a;
  if (m !== undefined) out.medianMitigateMs = m;
  if (r !== undefined) out.medianResolveMs = r;
  if (total > 0) out.followUpCompletion = done / total;
  return out;
}

/** The team's numbers over the last `days` (by when each incident opened). Pure. */
export function teamTrends(cards: ReadonlyArray<Scorecard & { startedAt: string }>, now: number, days = TREND_DAYS): TeamTrends {
  const from = now - days * DAY_MS;
  const inWindow = cards.filter((card) => {
    const t = Date.parse(card.startedAt);
    return Number.isFinite(t) && t >= from && t <= now;
  });
  const bySeverity: Record<string, TrendGroup> = {};
  for (const severity of [...new Set(inWindow.map((card) => card.severity))].sort()) {
    bySeverity[severity] = group(inWindow.filter((card) => card.severity === severity));
  }
  return { days, from: new Date(from).toISOString(), to: new Date(now).toISOString(), total: group(inWindow), bySeverity };
}

export function formatDuration(value: number | undefined): string {
  if (value === undefined) return 'not known';
  const minutes = Math.round(value / 60_000);
  if (minutes < 60) return minutes + ' min';
  const hours = Math.floor(minutes / 60);
  return hours + ' h ' + (minutes % 60) + ' min';
}

export function formatScorecard(card: Scorecard): string {
  return [
    'Scorecard ' + card.incidentId + ' (' + card.severity + ', ' + card.status + ')',
    '  time to detect:      ' + formatDuration(card.timeToDetectMs),
    '  time to acknowledge: ' + formatDuration(card.timeToAcknowledgeMs),
    '  time to mitigate:    ' + formatDuration(card.timeToMitigateMs),
    '  time to resolve:     ' + formatDuration(card.timeToResolveMs),
    '  follow-ups:          ' + (card.followUps === undefined ? 'no postmortem yet' : card.followUps.done + ' of ' + card.followUps.total + ' done'),
    'Blameless: process numbers only, never per person.',
  ].join(NL);
}

function formatGroup(label: string, g: TrendGroup): string {
  return (
    label + ': ' + g.incidents + ' incident(s); median detect ' + formatDuration(g.medianDetectMs) + ', acknowledge ' + formatDuration(g.medianAcknowledgeMs) +
    ', mitigate ' + formatDuration(g.medianMitigateMs) + ', resolve ' + formatDuration(g.medianResolveMs) + '; follow-ups ' +
    (g.followUpCompletion === undefined ? 'none tracked' : Math.round(g.followUpCompletion * 100) + '% done (' + g.followUpsDone + '/' + g.followUpsTotal + ')')
  );
}

export function formatTrends(trends: TeamTrends): string {
  return [
    'Team trends, last ' + trends.days + ' days',
    formatGroup('  all', trends.total),
    ...Object.entries(trends.bySeverity).map(([severity, g]) => formatGroup('  ' + severity, g)),
    'Blameless: process numbers only, never per person.',
  ].join(NL);
}

/** Every incident's scorecard plus the trends, from the state directory. */
export function scorecardsFrom(stateDir: string, incidents: readonly Incident[], now: number): { cards: Array<Scorecard & { startedAt: string }>; trends: TeamTrends } {
  const cards = incidents.map((incident) => {
    const followUps = readFollowUps(stateDir, incident.id);
    return { ...scorecard(incident, followUps === undefined ? {} : { followUps }), startedAt: incident.startedAt };
  });
  return { cards, trends: teamTrends(cards, now) };
}
