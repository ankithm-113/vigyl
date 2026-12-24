/**
 * War-room mode (part 2, feature 92): one shared, live view of an incident
 * for the whole team, instead of scattered chat threads.
 *
 *   /warroom <incident id>          open it (or show it)
 *   /warroom                        the open war rooms
 *   /warroom claim [<id>] <task>    "I am doing this"
 *   /warroom release [<id>] <n>     drop claim n (its owner, or whoever opened the room)
 *   /warroom status [<id>] <text>   the one status line
 *   /warroom close [<id>]           close it
 *
 * The id may be left out when exactly one war room is open. A view is the
 * incident's own status and severity, the claims, the status line and the
 * latest timeline events from the incident file. Every change is handed to
 * the listeners (on()); the WebSocket server sends it to every team device as
 * a `warroom` frame, and the dashboard shows the same views at /warroom.
 *
 * Nothing here runs anything. Text is cleaned like incident text (control
 * and bidi characters out, secrets redacted) before it is stored.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { escapeHtml } from './dashboard-shared';
import { cleanIncidentText, isIncidentId, writeFileAtomic, type Incident, type IncidentStore } from './incidents';

export const WARROOM_DIRNAME = 'warrooms';
export const MAX_CLAIM_TASK = 200;
export const MAX_STATUS_LINE = 280;
export const MAX_CLAIMS = 50;
export const LATEST_ACTIONS = 10;
const NL = String.fromCharCode(10);

const ClaimSchema = z.object({
  n: z.number().int().positive(),
  task: z.string(),
  by: z.string(),
  at: z.string(),
});

const StateSchema = z.object({
  version: z.literal(1),
  incidentId: z.string(),
  openedAt: z.string(),
  openedBy: z.string(),
  closedAt: z.string().optional(),
  status: z.object({ text: z.string(), by: z.string(), at: z.string() }).optional(),
  claims: z.array(ClaimSchema),
  nextClaim: z.number().int().positive(),
  updatedAt: z.string(),
});

export type WarRoomState = z.infer<typeof StateSchema>;

export interface WarRoomView {
  incidentId: string;
  title: string;
  severity: string;
  /** The incident's own status. */
  incidentStatus: string;
  open: boolean;
  /** The one status line, with who set it. */
  statusLine?: { text: string; by: string; at: string };
  claims: Array<{ n: number; task: string; by: string; at: string }>;
  /** Newest last. */
  latest: Array<{ at: string; kind: string; by: string; text: string }>;
  openedAt: string;
  updatedAt: string;
}

export class WarRoomError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WarRoomError';
  }
}

export interface WarRoomServiceOptions {
  stateDir: string;
  incidents: Pick<IncidentStore, 'get'>;
  /** A display name for an owner key (team names); defaults to the key. */
  nameOf?: (owner: string) => string;
  now?: () => Date;
}

export class WarRoomService {
  readonly dir: string;
  private readonly listeners = new Set<(view: WarRoomView) => void>();
  private readonly now: () => Date;
  private readonly nameOf: (owner: string) => string;

  constructor(private readonly options: WarRoomServiceOptions) {
    this.dir = path.join(options.stateDir, WARROOM_DIRNAME);
    this.now = options.now ?? (() => new Date());
    this.nameOf = options.nameOf ?? ((owner) => owner);
  }

  /** Hear every change. Returns a function that stops it. */
  on(listener: (view: WarRoomView) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private file(incidentId: string): string {
    if (!isIncidentId(incidentId)) throw new WarRoomError('Not an incident id: ' + cleanIncidentText(incidentId, 40));
    return path.join(this.dir, incidentId + '.json');
  }

  private read(incidentId: string): WarRoomState | undefined {
    try {
      const parsed = StateSchema.safeParse(JSON.parse(fs.readFileSync(this.file(incidentId), 'utf8')));
      return parsed.success ? parsed.data : undefined;
    } catch (err) {
      if (err instanceof WarRoomError) throw err;
      return undefined;
    }
  }

  private write(state: WarRoomState): void {
    writeFileAtomic(this.file(state.incidentId), JSON.stringify(state, null, 2) + NL);
  }

  private incident(incidentId: string): Incident {
    const incident = this.options.incidents.get(incidentId);
    if (incident === undefined) throw new WarRoomError('No incident ' + cleanIncidentText(incidentId, 40) + '. Try /incident list.');
    return incident;
  }

  private emit(view: WarRoomView): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(view);
      } catch {
        // One broken listener must not stop the others.
      }
    }
  }

  private changed(state: WarRoomState): WarRoomView {
    state.updatedAt = this.now().toISOString();
    this.write(state);
    const view = this.toView(state);
    this.emit(view);
    return view;
  }

  /** Open the war room for an incident, or show it when it is already open. */
  open(incidentId: string, by: string): WarRoomView {
    this.incident(incidentId);
    const existing = this.read(incidentId);
    if (existing !== undefined && existing.closedAt === undefined) return this.toView(existing);
    const at = this.now().toISOString();
    return this.changed({ version: 1, incidentId, openedAt: at, openedBy: by, claims: [], nextClaim: 1, updatedAt: at });
  }

  /** Every war room's state, open ones first. */
  states(): WarRoomState[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const out: WarRoomState[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!isIncidentId(id)) continue;
      const state = this.read(id);
      if (state !== undefined) out.push(state);
    }
    return out.sort((a, b) => Number(a.closedAt !== undefined) - Number(b.closedAt !== undefined) || b.updatedAt.localeCompare(a.updatedAt));
  }

  openStates(): WarRoomState[] {
    return this.states().filter((state) => state.closedAt === undefined);
  }

  /** Views of the open war rooms (missing incidents are skipped). */
  views(): WarRoomView[] {
    const out: WarRoomView[] = [];
    for (const state of this.openStates()) {
      try {
        out.push(this.toView(state));
      } catch {
        continue;
      }
    }
    return out;
  }

  view(incidentId: string): WarRoomView | undefined {
    const state = this.read(incidentId);
    if (state === undefined) return undefined;
    try {
      return this.toView(state);
    } catch {
      return undefined;
    }
  }

  /** The war room an id-less command means: the only open one. */
  resolve(incidentId: string | undefined): WarRoomState {
    if (incidentId !== undefined) {
      const state = this.read(incidentId);
      if (state === undefined || state.closedAt !== undefined) throw new WarRoomError('No open war room for ' + cleanIncidentText(incidentId, 40) + '. Open it with /warroom ' + cleanIncidentText(incidentId, 40) + '.');
      return state;
    }
    const open = this.openStates();
    if (open.length === 0) throw new WarRoomError('No war room is open. Open one with /warroom <incident id>.');
    if (open.length > 1) throw new WarRoomError('More than one war room is open: name it, e.g. /warroom claim ' + open[0]!.incidentId + ' <task>.');
    return open[0]!;
  }

  claim(incidentId: string | undefined, task: string, by: string): WarRoomView {
    const state = this.resolve(incidentId);
    const text = cleanIncidentText(task, MAX_CLAIM_TASK);
    if (text === '') throw new WarRoomError('Say what you are taking: /warroom claim <task>.');
    if (state.claims.length >= MAX_CLAIMS) throw new WarRoomError('This war room has ' + MAX_CLAIMS + ' claims: release some first.');
    state.claims.push({ n: state.nextClaim, task: text, by, at: this.now().toISOString() });
    state.nextClaim += 1;
    return this.changed(state);
  }

  release(incidentId: string | undefined, n: number, by: string): WarRoomView {
    const state = this.resolve(incidentId);
    const index = state.claims.findIndex((claim) => claim.n === n);
    if (index === -1) throw new WarRoomError('No claim ' + n + ' in this war room.');
    const claim = state.claims[index]!;
    if (claim.by !== by && state.openedBy !== by) throw new WarRoomError('Only whoever took claim ' + n + ', or whoever opened the war room, can release it.');
    state.claims.splice(index, 1);
    return this.changed(state);
  }

  setStatus(incidentId: string | undefined, text: string, by: string): WarRoomView {
    const state = this.resolve(incidentId);
    const line = cleanIncidentText(text, MAX_STATUS_LINE);
    if (line === '') throw new WarRoomError('Give the status line: /warroom status <text>.');
    state.status = { text: line, by, at: this.now().toISOString() };
    return this.changed(state);
  }

  close(incidentId: string | undefined, by: string): WarRoomView {
    const state = this.resolve(incidentId);
    void by;
    state.closedAt = this.now().toISOString();
    return this.changed(state);
  }

  /** Send the views again, e.g. after the incident itself changed. */
  refresh(): void {
    for (const view of this.views()) this.emit(view);
  }

  toView(state: WarRoomState): WarRoomView {
    const incident = this.incident(state.incidentId);
    const latest = incident.events.slice(-LATEST_ACTIONS).map((event) => ({
      at: event.at,
      kind: event.kind,
      by: event.by === 'system' ? 'system' : this.nameOf(event.by),
      text: event.text,
    }));
    return {
      incidentId: incident.id,
      title: incident.title,
      severity: incident.severity,
      incidentStatus: incident.status,
      open: state.closedAt === undefined,
      ...(state.status === undefined ? {} : { statusLine: { text: state.status.text, by: this.nameOf(state.status.by), at: state.status.at } }),
      claims: state.claims.map((claim) => ({ n: claim.n, task: claim.task, by: this.nameOf(claim.by), at: claim.at })),
      latest,
      openedAt: state.openedAt,
      updatedAt: state.updatedAt,
    };
  }
}

// ---------------------------------------------------------------------------
// The chat command
// ---------------------------------------------------------------------------

export type WarRoomCommand =
  | { action: 'list' }
  | { action: 'open'; incidentId: string }
  | { action: 'claim'; incidentId?: string; task: string }
  | { action: 'release'; incidentId?: string; n: number }
  | { action: 'status'; incidentId?: string; text: string }
  | { action: 'close'; incidentId?: string }
  | { action: 'usage'; message: string };

const COMMAND = new RegExp('^/(warroom|war-room|war_room)(@[A-Za-z0-9_]+)?( |$)', 'i');

export const WARROOM_HELP = [
  '/warroom <incident id>   open the war room (or show it)',
  '/warroom                 the open war rooms',
  '/warroom claim [<id>] <task>',
  '/warroom release [<id>] <claim number>',
  '/warroom status [<id>] <one status line>',
  '/warroom close [<id>]',
].join(NL);

export function parseWarRoomCommand(text: string): WarRoomCommand | undefined {
  const trimmed = text.trim();
  if (!COMMAND.test(trimmed)) return undefined;
  const words = trimmed.split(' ').filter((word) => word !== '').slice(1);
  if (words.length === 0) return { action: 'list' };
  const verb = words[0]!.toLowerCase();
  const rest = words.slice(1);
  const id = rest[0] !== undefined && isIncidentId(rest[0]) ? rest[0] : undefined;
  const after = id === undefined ? rest : rest.slice(1);
  const withId = <T extends object>(value: T): T & { incidentId?: string } => (id === undefined ? value : { ...value, incidentId: id });
  switch (verb) {
    case 'claim':
      return after.length === 0 ? { action: 'usage', message: WARROOM_HELP } : withId({ action: 'claim' as const, task: after.join(' ') });
    case 'release': {
      const n = Number(after[0]);
      return after.length === 1 && Number.isInteger(n) && n > 0 ? withId({ action: 'release' as const, n }) : { action: 'usage', message: WARROOM_HELP };
    }
    case 'status':
      return after.length === 0 ? { action: 'usage', message: WARROOM_HELP } : withId({ action: 'status' as const, text: after.join(' ') });
    case 'close':
      return after.length === 0 ? withId({ action: 'close' as const }) : { action: 'usage', message: WARROOM_HELP };
    case 'help':
      return { action: 'usage', message: WARROOM_HELP };
    default:
      return isIncidentId(words[0]!) && words.length === 1 ? { action: 'open', incidentId: words[0]! } : { action: 'usage', message: WARROOM_HELP };
  }
}

function hhmm(iso: string): string {
  return iso.slice(11, 16) + 'Z';
}

export function formatWarRoom(view: WarRoomView): string {
  const lines = [
    'War room ' + view.incidentId + (view.open ? '' : ' (closed)') + ': ' + view.severity + ' ' + view.incidentStatus + ' - ' + view.title,
    'Status: ' + (view.statusLine === undefined ? '(none yet: /warroom status <text>)' : view.statusLine.text + ' (' + view.statusLine.by + ', ' + hhmm(view.statusLine.at) + ')'),
    'Who is doing what:',
    ...(view.claims.length === 0 ? ['  nobody yet: /warroom claim <task>'] : view.claims.map((claim) => '  ' + claim.n + '. ' + claim.task + ' - ' + claim.by)),
    'Latest:',
    ...(view.latest.length === 0 ? ['  nothing yet'] : view.latest.map((event) => '  ' + hhmm(event.at) + ' ' + event.kind + ': ' + event.text)),
  ];
  return lines.join(NL);
}

// ---------------------------------------------------------------------------
// The dashboard page (read-only; no script; refreshes itself)
// ---------------------------------------------------------------------------

export const WARROOM_PATH = '/warroom';
export const WARROOM_REFRESH_SECONDS = 15;

export function renderWarRoomBody(views: readonly WarRoomView[]): string {
  const parts = ['<h1>War rooms</h1>', '<p class="note">Read-only; refreshes every ' + WARROOM_REFRESH_SECONDS + ' s. Claim and update from the app or a chat: /warroom.</p>'];
  if (views.length === 0) parts.push('<p>No war room is open.</p>');
  for (const view of views) {
    parts.push(
      '<div class="row">',
      '<h2>' + escapeHtml(view.incidentId) + ' &middot; ' + escapeHtml(view.severity) + ' ' + escapeHtml(view.incidentStatus) + '</h2>',
      '<div>' + escapeHtml(view.title) + '</div>',
      '<p><b>Status:</b> ' + (view.statusLine === undefined ? 'none yet' : escapeHtml(view.statusLine.text) + ' <span class="meta">(' + escapeHtml(view.statusLine.by) + ', ' + escapeHtml(view.statusLine.at) + ')</span>') + '</p>',
      '<p><b>Who is doing what</b></p>',
      view.claims.length === 0
        ? '<p class="meta">Nobody has claimed a task.</p>'
        : '<ul>' + view.claims.map((claim) => '<li>' + claim.n + '. ' + escapeHtml(claim.task) + ' &middot; ' + escapeHtml(claim.by) + '</li>').join('') + '</ul>',
      '<p><b>Latest actions</b></p>',
      view.latest.length === 0
        ? '<p class="meta">Nothing yet.</p>'
        : '<ul>' + view.latest.map((event) => '<li><span class="meta">' + escapeHtml(event.at) + '</span> ' + escapeHtml(event.kind) + ': ' + escapeHtml(event.text) + '</li>').join('') + '</ul>',
      '</div>',
    );
  }
  return parts.join(NL);
}

/** The head line that makes the page refresh itself (no script needed). */
export function warRoomRefreshHead(): string {
  return '<meta http-equiv="refresh" content="' + WARROOM_REFRESH_SECONDS + '">';
}
