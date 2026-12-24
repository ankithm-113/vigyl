/**
 * The incident timeline (Month 13, feature 24): one list, oldest first, of
 * everything that happened around an incident.
 *
 * Sources, all local:
 *   incident  the incident's own events (opened, status and severity changes, notes, updates sent)
 *   audit     audit-log entries in the window: commands (a deploy is a command that says so),
 *             approvals, config changes, daemon starts and stops
 *   alert     alerts the incident captured while it was open, plus the live feed's recent ones
 *   slack     Slack messages already on this machine: the commands Slack users sent, from the
 *             daemon's history.json. Nothing here fetches Slack history.
 *
 * Every entry carries its source and an id that is stable across rebuilds
 * (audit:<seq>, alert:<id>, incident:<incident id>:<event id>, slack:<hash>),
 * so the same thing reached twice (an alert both captured and still in the
 * ring) is listed once.
 */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { AuditEntry, AuditEventType } from './audit-log';
import { cleanIncidentText, type Incident } from './incidents';

export const TIMELINE_SOURCES = ['incident', 'audit', 'alert', 'slack'] as const;
export type TimelineSource = (typeof TIMELINE_SOURCES)[number];

export const MAX_TIMELINE_TEXT = 300;
export const MAX_TIMELINE_ENTRIES = 1000;

export interface TimelineEntry {
  id: string;
  /** ISO 8601. */
  at: string;
  source: TimelineSource;
  /** opened, status, severity, note, update_sent, command, deploy, approval, config, daemon, alert, message */
  kind: string;
  text: string;
  actor?: string;
}

export interface TimelineAlert {
  id: string;
  at: string;
  source: string;
  level: string;
  title: string;
  text: string;
}

export interface CapturedSlackMessage {
  at: number;
  /** slack:<team>:<user> */
  owner: string;
  text: string;
}

export interface TimelineInputs {
  audit?: readonly AuditEntry[];
  alerts?: readonly TimelineAlert[];
  slack?: readonly CapturedSlackMessage[];
  /** Minutes before the start to include (config incidents.timeline_lead_minutes). */
  leadMinutes?: number;
  /** The end of an open incident's window. */
  now?: Date;
}

/** Audit types that belong on a timeline. Incident events come from the incident itself. */
const AUDIT_KINDS: Partial<Record<AuditEventType, string>> = {
  command_run: 'command',
  approval_requested: 'approval',
  approval_granted: 'approval',
  approval_denied: 'approval',
  config_changed: 'config',
  daemon_started: 'daemon',
  daemon_stopped: 'daemon',
};

/** Incident commands are on the incident's own timeline already. */
const INCIDENT_COMMAND = new RegExp('^/(incident|seen-before|seen_before)( |$)', 'i');

const DEPLOY_WORDS = new RegExp('(^|[^a-z])(deploy|rollout|rollback|release|helm upgrade|kubectl apply|argocd app sync)([^a-z]|$)', 'i');

const SOURCE_ORDER: Record<TimelineSource, number> = { incident: 0, audit: 1, alert: 2, slack: 3 };

export function timelineWindow(incident: Incident, leadMinutes = 30, now: Date = new Date()): { from: number; to: number } {
  const started = Date.parse(incident.startedAt);
  const end = incident.resolvedAt === undefined ? now.getTime() : Date.parse(incident.resolvedAt);
  return { from: started - Math.max(0, leadMinutes) * 60_000, to: Math.max(end, started) };
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function auditText(entry: AuditEntry): string {
  const target = entry.target === '' ? '' : ' ' + entry.target;
  switch (entry.type) {
    case 'command_run':
      return 'Ran' + target + ' (' + entry.outcome + ')';
    case 'approval_requested':
      return 'Approval asked for' + target;
    case 'approval_granted':
      return 'Approved' + target;
    case 'approval_denied':
      return 'Denied' + target;
    case 'config_changed': {
      const keys = Array.isArray(entry.detail['keys']) ? (entry.detail['keys'] as unknown[]).map(String).join(', ') : '';
      return 'Config changed' + (keys === '' ? target : ': ' + keys);
    }
    case 'daemon_started':
      return 'Vigyl started';
    case 'daemon_stopped':
      return 'Vigyl stopped';
    default:
      return entry.type + target;
  }
}

/** Merge every source into one list, oldest first, within the incident's window. */
export function buildTimeline(incident: Incident, inputs: TimelineInputs = {}): TimelineEntry[] {
  const { from, to } = timelineWindow(incident, inputs.leadMinutes ?? 30, inputs.now ?? new Date());
  const inWindow = (at: number): boolean => Number.isFinite(at) && at >= from && at <= to;
  const byId = new Map<string, TimelineEntry>();
  const add = (entry: TimelineEntry): void => {
    if (!byId.has(entry.id)) byId.set(entry.id, { ...entry, text: cleanIncidentText(entry.text, MAX_TIMELINE_TEXT) });
  };

  for (const event of incident.events) {
    if (event.kind === 'alert') {
      add({
        id: 'alert:' + (event.alertId ?? incident.id + ':' + event.id),
        at: event.at,
        source: 'alert',
        kind: 'alert',
        text: event.text,
        ...(event.alertSource === undefined ? {} : { actor: event.alertSource }),
      });
      continue;
    }
    // The incident's own events are listed whatever the window: they define it.
    add({ id: 'incident:' + incident.id + ':' + event.id, at: event.at, source: 'incident', kind: event.kind, text: event.text, actor: event.by });
  }

  for (const entry of inputs.audit ?? []) {
    const kind = AUDIT_KINDS[entry.type];
    if (kind === undefined || !inWindow(Date.parse(entry.at))) continue;
    if (entry.type === 'command_run' && INCIDENT_COMMAND.test(entry.target)) continue;
    const deploy = entry.type === 'command_run' && DEPLOY_WORDS.test(entry.target);
    add({ id: 'audit:' + entry.seq, at: entry.at, source: 'audit', kind: deploy ? 'deploy' : kind, text: auditText(entry), actor: entry.actor });
  }

  for (const alert of inputs.alerts ?? []) {
    if (!inWindow(Date.parse(alert.at))) continue;
    add({
      id: 'alert:' + cleanIncidentText(alert.id, 64),
      at: alert.at,
      source: 'alert',
      kind: 'alert',
      text: alert.level + ': ' + alert.title + (alert.text === '' ? '' : ' - ' + alert.text),
      actor: alert.source,
    });
  }

  for (const message of inputs.slack ?? []) {
    if (!inWindow(message.at)) continue;
    add({
      id: 'slack:' + shortHash(message.owner + '|' + message.at + '|' + message.text),
      at: new Date(message.at).toISOString(),
      source: 'slack',
      kind: 'message',
      text: message.text,
      actor: message.owner,
    });
  }

  const entries = [...byId.values()].sort(
    (a, b) => Date.parse(a.at) - Date.parse(b.at) || SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || a.id.localeCompare(b.id),
  );
  return entries.length > MAX_TIMELINE_ENTRIES ? entries.slice(entries.length - MAX_TIMELINE_ENTRIES) : entries;
}

/**
 * The Slack messages already on this machine: what Slack users sent the
 * daemon, as history.json keeps it (owner keys slack:<team>:<user>). A
 * missing or unreadable file means none.
 */
export function loadCapturedSlackMessages(historyFile: string): CapturedSlackMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
  } catch {
    return [];
  }
  const chats = (parsed as { chats?: unknown } | null)?.chats;
  if (chats === null || typeof chats !== 'object') return [];
  const out: CapturedSlackMessage[] = [];
  for (const [owner, entries] of Object.entries(chats as Record<string, unknown>)) {
    if (!owner.startsWith('slack:') || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      const at = (entry as { at?: unknown })?.at;
      const text = (entry as { userMessage?: unknown })?.userMessage;
      if (typeof at === 'number' && typeof text === 'string') out.push({ at, owner, text });
    }
  }
  return out;
}

/** One line per entry for chat and the terminal. */
export function formatTimeline(entries: readonly TimelineEntry[]): string {
  if (entries.length === 0) return 'Nothing on the timeline yet.';
  return entries
    .map((entry) => entry.at.slice(0, 19).replace('T', ' ') + 'Z  ' + entry.source.padEnd(8) + ' ' + entry.kind.padEnd(11) + ' ' + entry.text)
    .join(String.fromCharCode(10));
}
