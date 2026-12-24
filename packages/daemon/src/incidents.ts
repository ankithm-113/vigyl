/**
 * The incident store (Month 13, features 23-29 build on it).
 *
 * One file per incident: <workspace>/.vigyl/incidents/<id>.json, owner-only
 * (0600), replaced atomically (a temp file in the same folder, then rename),
 * so a crash or a full disk mid-write leaves the old file whole rather than a
 * half-written one. The folder is 0700.
 *
 * Every string that reaches an incident (a title typed in chat, a note, an
 * alert's text) is redacted with the logger's secret patterns, stripped of
 * control bytes and capped before it is stored, so the file is safe to show
 * and to hand to a model fenced as data.
 *
 * Two writers can meet here (the daemon and a `vigyl incident` command in
 * another terminal). Each write replaces the whole file, so the later write
 * wins; neither can leave a torn file.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { redactSecrets } from './logger';

export const INCIDENT_SEVERITIES = ['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const INCIDENT_STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const INCIDENT_EVENT_KINDS = ['opened', 'status', 'severity', 'note', 'alert', 'details', 'update_sent'] as const;
export type IncidentEventKind = (typeof INCIDENT_EVENT_KINDS)[number];

export const INCIDENTS_DIRNAME = 'incidents';
export const MAX_INCIDENT_TITLE = 120;
export const MAX_INCIDENT_NOTE = 1000;
export const MAX_INCIDENT_DETAIL = 2000;
export const MAX_INCIDENT_EVENTS = 500;
export const MAX_ACTOR = 128;

const NL = String.fromCharCode(10);
const ELLIPSIS = String.fromCharCode(0x2026);
const ID_PATTERN = new RegExp('^inc-[0-9]{8}-[0-9a-f]{6}$');
const SERVICE_PATTERN = new RegExp('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');

export interface IncidentEvent {
  /** ev-1, ev-2, ...: stable within the incident. */
  id: string;
  at: string;
  kind: IncidentEventKind;
  /** Who did it: a chat, device, email or `system`. */
  by: string;
  text: string;
  status?: IncidentStatus;
  severity?: IncidentSeverity;
  /** For kind 'alert': the alert's id, so one alert is captured once. */
  alertId?: string;
  /** For kind 'alert': log, health or escalation. */
  alertSource?: string;
}

export interface Incident {
  version: 1;
  id: string;
  title: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  service?: string;
  startedAt: string;
  resolvedAt?: string;
  /** Who opened it. */
  owner: string;
  /** What the status page shows instead of the title, when set. */
  publicTitle?: string;
  symptoms?: string;
  rootCause?: string;
  fix?: string;
  events: IncidentEvent[];
}

const EventSchema = z.object({
  id: z.string(),
  at: z.string(),
  kind: z.enum(INCIDENT_EVENT_KINDS),
  by: z.string(),
  text: z.string(),
  status: z.enum(INCIDENT_STATUSES).optional(),
  severity: z.enum(INCIDENT_SEVERITIES).optional(),
  alertId: z.string().optional(),
  alertSource: z.string().optional(),
});

const IncidentSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(ID_PATTERN),
  title: z.string(),
  severity: z.enum(INCIDENT_SEVERITIES),
  status: z.enum(INCIDENT_STATUSES),
  service: z.string().optional(),
  startedAt: z.string(),
  resolvedAt: z.string().optional(),
  owner: z.string(),
  publicTitle: z.string().optional(),
  symptoms: z.string().optional(),
  rootCause: z.string().optional(),
  fix: z.string().optional(),
  events: z.array(EventSchema),
});

export function isIncidentId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

export function isIncidentSeverity(value: string): value is IncidentSeverity {
  return (INCIDENT_SEVERITIES as readonly string[]).includes(value);
}

export function isIncidentStatus(value: string): value is IncidentStatus {
  return (INCIDENT_STATUSES as readonly string[]).includes(value);
}

/** A service name as incidents store it: letters, digits, dot, dash, underscore. */
export function isServiceName(value: string): boolean {
  return SERVICE_PATTERN.test(value);
}

/**
 * Redact, then drop control bytes (newlines kept only when asked; a tab is a
 * space; DEL and the C1 range go), trim and cap on a code point boundary.
 */
export function cleanIncidentText(value: string, limit: number, keepNewlines = false): string {
  const redacted = String(redactSecrets(String(value)));
  let out = '';
  for (const char of redacted) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 10 && keepNewlines) out += char;
    else if (code === 9 || code === 10 || code === 13) out += ' ';
    else if (code < 32 || (code >= 127 && code < 160)) continue;
    // Bidi overrides would let a title read differently from what it says.
    else if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    else out += char;
  }
  out = out.trim();
  if (out.length <= limit) return out;
  let clipped = '';
  for (const point of out) {
    if (clipped.length + point.length > limit - 1) break;
    clipped += point;
  }
  return clipped + ELLIPSIS;
}

/**
 * Write a file atomically and owner-only: a temp file beside it (created
 * exclusively, 0600), then rename over the target. The rename is atomic on
 * one filesystem, so readers see the old file or the new one, never a part.
 */
export function writeFileAtomic(file: string, text: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp');
  try {
    fs.writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
    // The umask can widen what writeFileSync's mode asked for.
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } catch (err) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // Already gone or never made.
    }
    throw err;
  }
}

export function incidentsDir(stateDir: string): string {
  return path.join(stateDir, INCIDENTS_DIRNAME);
}

export interface IncidentStoreOptions {
  /** The workspace's .vigyl directory. */
  stateDir: string;
  now?: () => Date;
}

export interface OpenIncidentInput {
  title: string;
  owner: string;
  severity?: IncidentSeverity;
  service?: string;
  publicTitle?: string;
}

export interface IncidentDetails {
  symptoms?: string;
  rootCause?: string;
  fix?: string;
  publicTitle?: string;
}

/** A captured alert, as the alert feed hands it over. */
export interface CapturedAlert {
  id: string;
  at: string;
  source: string;
  level: string;
  title: string;
  text: string;
}

export class IncidentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncidentError';
  }
}

export class IncidentStore {
  readonly dir: string;
  private readonly now: () => Date;

  constructor(options: IncidentStoreOptions) {
    this.dir = incidentsDir(options.stateDir);
    this.now = options.now ?? (() => new Date());
  }

  file(id: string): string {
    if (!isIncidentId(id)) throw new IncidentError('Not an incident id: ' + cleanIncidentText(id, 40));
    return path.join(this.dir, id + '.json');
  }

  private newId(at: Date): string {
    const day =
      String(at.getUTCFullYear()) + String(at.getUTCMonth() + 1).padStart(2, '0') + String(at.getUTCDate()).padStart(2, '0');
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = 'inc-' + day + '-' + randomBytes(3).toString('hex');
      if (!fs.existsSync(path.join(this.dir, id + '.json'))) return id;
    }
    throw new IncidentError('Could not pick a free incident id.');
  }

  open(input: OpenIncidentInput): Incident {
    const title = cleanIncidentText(input.title, MAX_INCIDENT_TITLE);
    if (title === '') throw new IncidentError('An incident needs a title.');
    if (input.service !== undefined && !isServiceName(input.service)) {
      throw new IncidentError('A service name is letters, digits, dot, dash or underscore (at most 64).');
    }
    const at = this.now();
    const by = actorOf(input.owner);
    const incident: Incident = {
      version: 1,
      id: this.newId(at),
      title,
      severity: input.severity ?? 'SEV3',
      status: 'investigating',
      ...(input.service === undefined ? {} : { service: input.service }),
      startedAt: at.toISOString(),
      owner: by,
      ...(input.publicTitle === undefined || cleanIncidentText(input.publicTitle, MAX_INCIDENT_TITLE) === ''
        ? {}
        : { publicTitle: cleanIncidentText(input.publicTitle, MAX_INCIDENT_TITLE) }),
      events: [],
    };
    pushEvent(incident, {
      at: incident.startedAt,
      kind: 'opened',
      by,
      text: 'Opened as ' + incident.severity + ': ' + title,
      status: 'investigating',
      severity: incident.severity,
    });
    this.write(incident);
    return incident;
  }

  get(id: string): Incident | undefined {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file(id), 'utf8');
    } catch (err) {
      if (err instanceof IncidentError) throw err;
      return undefined;
    }
    try {
      const parsed = IncidentSchema.safeParse(JSON.parse(raw));
      return parsed.success ? (parsed.data as Incident) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Newest first. Unreadable files are skipped. */
  list(): Incident[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const out: Incident[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -'.json'.length);
      if (!isIncidentId(id)) continue;
      const incident = this.get(id);
      if (incident !== undefined) out.push(incident);
    }
    return out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.id.localeCompare(a.id));
  }

  /** Not resolved, newest first. */
  openIncidents(): Incident[] {
    return this.list().filter((incident) => incident.status !== 'resolved');
  }

  write(incident: Incident): void {
    writeFileAtomic(this.file(incident.id), JSON.stringify(incident, null, 2) + NL);
  }

  private mutate(id: string, change: (incident: Incident) => void): Incident {
    const incident = this.get(id);
    if (incident === undefined) throw new IncidentError('No incident ' + id + '.');
    change(incident);
    this.write(incident);
    return incident;
  }

  setStatus(id: string, status: IncidentStatus, by: string, note?: string): Incident {
    return this.mutate(id, (incident) => {
      const at = this.now().toISOString();
      const text = note === undefined ? '' : cleanIncidentText(note, MAX_INCIDENT_NOTE, true);
      const from = incident.status;
      incident.status = status;
      if (status === 'resolved') incident.resolvedAt = at;
      else delete incident.resolvedAt;
      pushEvent(incident, {
        at,
        kind: 'status',
        by: actorOf(by),
        text: (from === status ? 'Still ' + status : from + ' -> ' + status) + (text === '' ? '' : ': ' + text),
        status,
      });
    });
  }

  setSeverity(id: string, severity: IncidentSeverity, by: string): Incident {
    return this.mutate(id, (incident) => {
      const from = incident.severity;
      incident.severity = severity;
      pushEvent(incident, {
        at: this.now().toISOString(),
        kind: 'severity',
        by: actorOf(by),
        text: 'Severity ' + from + ' -> ' + severity,
        severity,
      });
    });
  }

  addNote(id: string, note: string, by: string): Incident {
    const text = cleanIncidentText(note, MAX_INCIDENT_NOTE, true);
    if (text === '') throw new IncidentError('A note needs some text.');
    return this.mutate(id, (incident) => {
      pushEvent(incident, { at: this.now().toISOString(), kind: 'note', by: actorOf(by), text });
    });
  }

  setDetails(id: string, details: IncidentDetails, by: string): Incident {
    return this.mutate(id, (incident) => {
      const changed: string[] = [];
      const set = (key: 'symptoms' | 'rootCause' | 'fix' | 'publicTitle', value: string | undefined, limit: number): void => {
        if (value === undefined) return;
        const text = cleanIncidentText(value, limit, key !== 'publicTitle');
        if (text === '') delete incident[key];
        else incident[key] = text;
        changed.push(key === 'rootCause' ? 'root cause' : key === 'publicTitle' ? 'public title' : key);
      };
      set('symptoms', details.symptoms, MAX_INCIDENT_DETAIL);
      set('rootCause', details.rootCause, MAX_INCIDENT_DETAIL);
      set('fix', details.fix, MAX_INCIDENT_DETAIL);
      set('publicTitle', details.publicTitle, MAX_INCIDENT_TITLE);
      if (changed.length > 0) {
        pushEvent(incident, { at: this.now().toISOString(), kind: 'details', by: actorOf(by), text: 'Set ' + changed.join(', ') });
      }
    });
  }

  /** Record a sent stakeholder update on the incident's own timeline. */
  recordUpdateSent(id: string, by: string, target: string, phase: IncidentStatus): Incident {
    return this.mutate(id, (incident) => {
      pushEvent(incident, {
        at: this.now().toISOString(),
        kind: 'update_sent',
        by: actorOf(by),
        text: 'Sent the ' + phase + ' update to ' + target,
        status: phase,
      });
    });
  }

  /**
   * Part 2, feature 87: a change made during an incident (a feature flag
   * turned on or off) as a note on every open incident's timeline. Returns
   * the ids it was added to; none when no incident is open.
   */
  recordChange(text: string, by: string): string[] {
    const clean = cleanIncidentText(text, MAX_INCIDENT_NOTE);
    if (clean === '') return [];
    const added: string[] = [];
    for (const incident of this.openIncidents()) {
      pushEvent(incident, { at: this.now().toISOString(), kind: 'note', by: actorOf(by), text: clean });
      this.write(incident);
      added.push(incident.id);
    }
    return added;
  }

  /**
   * Keep an alert on every open incident's timeline. The daemon's alert feed
   * is a ring in memory, so without this an alert would be gone from the
   * timeline after a restart or 50 newer alerts. Returns the ids it was added to.
   */
  recordAlert(alert: CapturedAlert): string[] {
    const added: string[] = [];
    for (const incident of this.openIncidents()) {
      if (incident.events.some((event) => event.alertId === alert.id)) continue;
      pushEvent(incident, {
        at: alert.at,
        kind: 'alert',
        by: 'system',
        text: cleanIncidentText(alert.level + ': ' + alert.title + (alert.text === '' ? '' : ' - ' + alert.text), MAX_INCIDENT_NOTE),
        alertId: cleanIncidentText(alert.id, 64),
        alertSource: cleanIncidentText(alert.source, 32),
      });
      this.write(incident);
      added.push(incident.id);
    }
    return added;
  }
}

function actorOf(value: string): string {
  return cleanIncidentText(value === '' ? 'system' : value, MAX_ACTOR) || 'system';
}

function pushEvent(incident: Incident, event: Omit<IncidentEvent, 'id'>): void {
  const last = incident.events[incident.events.length - 1];
  const lastNumber = last === undefined ? 0 : Number(last.id.slice(3)) || incident.events.length;
  incident.events.push({ id: 'ev-' + (lastNumber + 1), ...event });
  // A noisy alert source must not grow one file without bound: the opening
  // event stays, the oldest after it go.
  if (incident.events.length > MAX_INCIDENT_EVENTS) incident.events.splice(1, incident.events.length - MAX_INCIDENT_EVENTS);
}

/** One line for a list: id, severity, status, age, title. */
export function formatIncidentLine(incident: Incident): string {
  return (
    incident.id + '  ' + incident.severity + '  ' + incident.status.padEnd(13) + ' ' +
    incident.startedAt.slice(0, 16).replace('T', ' ') + 'Z  ' +
    (incident.service === undefined ? '' : '[' + incident.service + '] ') + incident.title
  );
}

/** A plain-text summary for chat and `vigyl incident show`. */
export function formatIncident(incident: Incident): string {
  const lines = [
    incident.id + ' (' + incident.severity + ', ' + incident.status + ')',
    'Title: ' + incident.title,
    ...(incident.service === undefined ? [] : ['Service: ' + incident.service]),
    'Started: ' + incident.startedAt,
    ...(incident.resolvedAt === undefined ? [] : ['Resolved: ' + incident.resolvedAt]),
    'Owner: ' + incident.owner,
    ...(incident.publicTitle === undefined ? [] : ['Public title: ' + incident.publicTitle]),
    ...(incident.symptoms === undefined ? [] : ['Symptoms: ' + incident.symptoms]),
    ...(incident.rootCause === undefined ? [] : ['Root cause: ' + incident.rootCause]),
    ...(incident.fix === undefined ? [] : ['Fix: ' + incident.fix]),
    'Events: ' + incident.events.length,
  ];
  return lines.join(NL);
}
