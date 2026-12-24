/**
 * Incident mode (part 2, feature 72): what the one-screen incident view shows.
 *
 * The daemon answers `/incident list` and `/incident timeline <id>` as text
 * (incidents.ts formatIncidentLine, incident-timeline.ts formatTimeline),
 * outside the shell path and the model. This parses that text line by line;
 * a line that does not match is skipped, never guessed at.
 *
 * The screen's buttons never decide anything themselves: Approve brings the
 * approval up with the biometric prompt (the same path as a notification's
 * "Approve on phone"), Deny goes through the app's deny path.
 */

export const FEATURE_INCIDENTS = 'incidents';
export const INCIDENT_LIST_COMMAND = '/incident list';
export const TIMELINE_LIMIT = 10;
export const LAST_ACTIONS_LIMIT = 5;
/** How often the open incident is read again while incident mode is on screen. */
export const INCIDENT_REFRESH_MS = 30_000;

export type IncidentSeverity = 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4';
export type IncidentStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';

export interface IncidentSummary {
  id: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  /** "2026-12-24 10:05" (UTC), as the daemon prints it. */
  startedAt: string;
  service: string | null;
  title: string;
}

export interface TimelineItem {
  /** "2026-12-24 10:05:12" (UTC). */
  at: string;
  source: string;
  kind: string;
  text: string;
}

const NL = String.fromCharCode(10);
const ID = '(inc-[0-9]{8}-[0-9a-f]{6})';
const LIST_LINE = new RegExp('^' + ID + '  (SEV[1-4])  (investigating|identified|monitoring|resolved) +([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2})Z  (.*)$');
const SERVICE_NAME = new RegExp('^[A-Za-z0-9._-]{1,64}$');
const TIMELINE_LINE = new RegExp('^([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2})Z  ([a-z]{1,16}) +([a-z_-]{1,32}) +(.*)$');
const INCIDENT_ID = new RegExp('^' + ID + '$');

/** "[checkout] Checkout returns 502" -> service and title. Parsed by hand: a JS class cannot hold "]" without an escape. */
function splitService(rest: string): { service: string | null; title: string } {
  const close = rest.indexOf('] ');
  if (rest.startsWith('[') && close > 1) {
    const name = rest.slice(1, close);
    if (SERVICE_NAME.test(name)) return { service: name, title: rest.slice(close + 2) };
  }
  return { service: null, title: rest };
}

function cleanLine(text: string, max: number): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || (code >= 127 && code < 160) ? ' ' : char;
  }
  const points = [...out.trim()];
  return points.length > max ? points.slice(0, max - 3).join('') + '...' : points.join('');
}

export function isIncidentId(value: unknown): value is string {
  return typeof value === 'string' && INCIDENT_ID.test(value);
}

export function timelineCommand(id: string): string | null {
  return isIncidentId(id) ? '/incident timeline ' + id : null;
}

/** The text of an incident tool result: `data.tool === 'incident'` only. */
export function incidentText(data: unknown): string | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  if (record.status !== 'tool_result' || record.tool !== 'incident' || typeof record.text !== 'string') return null;
  return record.text.length > 60_000 ? null : record.text;
}

export function parseIncidentList(text: string): IncidentSummary[] {
  const out: IncidentSummary[] = [];
  for (const line of text.split(NL)) {
    const match = LIST_LINE.exec(line);
    if (!match) continue;
    const [, id, severity, status, startedAt, rest] = match;
    const { service, title } = splitService(rest ?? '');
    out.push({
      id: id!,
      severity: severity as IncidentSeverity,
      status: status as IncidentStatus,
      startedAt: startedAt!,
      service,
      title: cleanLine(title, 120),
    });
    if (out.length >= 20) break;
  }
  return out;
}

export function parseTimeline(text: string): TimelineItem[] {
  const out: TimelineItem[] = [];
  for (const line of text.split(NL)) {
    const match = TIMELINE_LINE.exec(line);
    if (!match) continue;
    out.push({ at: match[1]!, source: match[2]!, kind: match[3]!, text: cleanLine(match[4] ?? '', 200) });
  }
  return out;
}

const SEVERITY_RANK: Record<IncidentSeverity, number> = { SEV1: 1, SEV2: 2, SEV3: 3, SEV4: 4 };

/** Open incidents, worst first, then newest. */
export function openIncidents(list: readonly IncidentSummary[]): IncidentSummary[] {
  return list
    .filter(incident => incident.status !== 'resolved')
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
}

/** The newest `limit` entries, newest first (the daemon prints oldest first). */
export function latestTimeline(items: readonly TimelineItem[], limit = TIMELINE_LIMIT): TimelineItem[] {
  return items.slice(-limit).reverse();
}

const ROLLBACK = new RegExp('(^|[^a-z])(rollback|roll back|rolling back|revert|undo)([^a-z]|$)', 'i');

export function isRollback(text: string | undefined): boolean {
  return typeof text === 'string' && ROLLBACK.test(text);
}

interface EntryLike {
  id: string;
  text: string;
  status: string;
  timestamp: Date;
  approval?: { approvalId: string; command?: string; message: string; decision?: string };
}

export interface ApprovalChoice {
  entryId: string;
  approvalId: string;
  /** What will run, or the description when there is no command. */
  label: string;
}

export interface IncidentView {
  incident: IncidentSummary;
  timeline: TimelineItem[];
  lastActions: { id: string; text: string; status: string }[];
  /** The oldest pending approval that is not a rollback. */
  pending: ApprovalChoice | null;
  /** The oldest pending approval that rolls something back. */
  rollback: ApprovalChoice | null;
  pendingCount: number;
}

export function deriveIncidentView(
  incident: IncidentSummary,
  timeline: readonly TimelineItem[],
  commands: readonly EntryLike[],
): IncidentView {
  // The store keeps commands newest first.
  const waiting = commands
    .filter(entry => entry.status === 'awaiting_approval' && entry.approval && entry.approval.decision === undefined)
    .slice()
    .reverse();
  const choice = (entry: EntryLike): ApprovalChoice => ({
    entryId: entry.id,
    approvalId: entry.approval!.approvalId,
    label: cleanLine(entry.approval!.command ?? entry.approval!.message, 160),
  });
  const rollback = waiting.find(entry => isRollback(entry.approval?.command) || isRollback(entry.approval?.message));
  const pending = waiting.find(entry => entry !== rollback);
  return {
    incident,
    timeline: latestTimeline(timeline),
    lastActions: commands.slice(0, LAST_ACTIONS_LIMIT).map(entry => ({ id: entry.id, text: cleanLine(entry.text, 80), status: entry.status })),
    pending: pending ? choice(pending) : null,
    rollback: rollback ? choice(rollback) : null,
    pendingCount: waiting.length,
  };
}
