/**
 * Layered long-term memory (part 3, feature 149).
 *
 * One API over three layers:
 *   short     this incident or chat session: notes kept in process memory
 *             only, never written to disk, cleared when the incident resolves
 *             (or the daemon stops);
 *   episodic  past incidents: the BM25 index of incident-memory.ts;
 *   semantic  facts about the systems: server-memory.ts (feature 61).
 *
 * SCOPE. Memory belongs to a team. With no memory.teams configured there is
 * one scope, the server's, and everything behaves as before. With teams
 * configured, a caller listed in a team's members sees and edits that team's
 * memory only; a caller in no team gets a private scope of their own (keyed
 * by a hash of the owner id, so the folder name says nothing about who it
 * is), never the server's, so nobody outside a team reads what was learned
 * for it. The server scope stays where it was (.vigyl/memory.json and
 * .vigyl/incident-index.json); it is what the daemon itself and the CLI use,
 * and the CLI on the server, being the operator, may name any scope.
 *
 * RETRIEVAL keeps feature 61's rule: the Supervisor gets only facts that
 * share a word with the request (ServerMemory.contextText), from the
 * caller's scope. A request that shares no word with anything gets exactly
 * the prompt it got before. Short-term notes are NOT given to the Supervisor:
 * measured on the real model (docs/MEMORY.md), two relevant notes in the
 * memory block turned "delete the api folder" from rm -rf api (4 of 4 with
 * facts only) into a refusal (4 of 4), and "delete the notes folder" into a
 * refusal in 2 to 3 of 4, whatever the notes said. They are for the people
 * on the incident (/notes, the dashboard), and relevantNotes() is there for
 * a caller that measures its own prompt. Episodic memory is not given to the
 * Supervisor either: it answers "have we seen this before?" for incidents
 * and investigations, as it did.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as path from 'node:path';
import { IncidentMemory, type IndexedIncident } from './incident-memory';
import type { Incident } from './incidents';
import { MEMORY_CONTEXT_CHARS, ServerMemory, checkFact, relevantWords, type MemoryFact } from './server-memory';

const NL = String.fromCharCode(10);

export const MEMORY_LAYERS = ['short', 'episodic', 'semantic'] as const;
export type MemoryLayer = (typeof MEMORY_LAYERS)[number];

export function isMemoryLayer(value: unknown): value is MemoryLayer {
  return typeof value === 'string' && (MEMORY_LAYERS as readonly string[]).includes(value);
}

export interface MemoryTeam {
  id: string;
  /** Owner ids as Vigyl sees them: a Telegram chat id, "app:<device>", "slack:<user>". */
  members: readonly string[];
  /** Incidents for these services are also indexed into this team's episodic memory. */
  services?: readonly string[];
}

export const TEAM_ID_PATTERN = new RegExp('^[a-z0-9][a-z0-9_-]{0,39}$');
export const SCOPES_DIR = 'memory-scopes';
export const MAX_SHORT_NOTES = 50;

export interface MemoryScope {
  kind: 'server' | 'team' | 'owner';
  /** "server", "team:payments", "owner:<16 hex>". */
  key: string;
  /** For people: "the server", "team payments", "your own". */
  label: string;
}

export const SERVER_SCOPE: MemoryScope = { kind: 'server', key: 'server', label: 'the server' };

export function teamScope(id: string): MemoryScope {
  if (!TEAM_ID_PATTERN.test(id)) throw new Error('not a valid team id: ' + id);
  return { kind: 'team', key: 'team:' + id, label: 'team ' + id };
}

export function ownerScope(owner: string | number): MemoryScope {
  const digest = createHash('sha256').update(String(owner)).digest('hex').slice(0, 16);
  return { kind: 'owner', key: 'owner:' + digest, label: 'your own' };
}

/**
 * Whose memory a caller uses. No teams configured: the server's, as before.
 * Teams configured: the caller's team, or a private scope. An undefined owner
 * is the daemon itself (schedules, the CLI): the server's.
 */
export function resolveScope(owner: string | number | undefined, teams: readonly MemoryTeam[] = []): MemoryScope {
  if (teams.length === 0 || owner === undefined) return SERVER_SCOPE;
  const id = String(owner);
  const team = teams.find((candidate) => candidate.members.includes(id));
  return team === undefined ? ownerScope(id) : teamScope(team.id);
}

/** The folder a scope's files live in. The server scope is the .vigyl folder itself. */
export function scopeDir(stateDir: string, scope: MemoryScope): string {
  if (scope.kind === 'server') return stateDir;
  const name = scope.key.split(':').join('-');
  return path.join(stateDir, SCOPES_DIR, name);
}

export interface MemoryItem {
  layer: MemoryLayer;
  id: string;
  text: string;
  /** One line more: the source, the session, the root cause. */
  detail?: string;
  at: string;
}

export interface ShortNote {
  id: string;
  session: string;
  text: string;
  by?: string;
  at: string;
}

const SHORT_ID = new RegExp('^s-[0-9a-f]{8}$');
const SESSION_ID = new RegExp('^[A-Za-z0-9:._-]{1,80}$');

/** The short-term layer: in process memory only, per scope and session. */
export class ShortTermMemory {
  private readonly notes = new Map<string, ShortNote[]>();
  private readonly now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  add(scope: MemoryScope, session: string, text: string, by?: string): { ok: true; note: ShortNote } | { ok: false; reason: string } {
    if (!SESSION_ID.test(session)) return { ok: false, reason: 'not a valid session id' };
    const check = checkFact(text);
    if (!check.ok) return check;
    const list = this.notes.get(scope.key) ?? [];
    if (list.filter((note) => note.session === session).length >= MAX_SHORT_NOTES) {
      return { ok: false, reason: 'this session already holds ' + MAX_SHORT_NOTES + ' notes' };
    }
    let id = '';
    do id = 's-' + randomBytes(4).toString('hex');
    while (list.some((note) => note.id === id));
    const note: ShortNote = { id, session, text: check.text, at: this.now().toISOString(), ...(by === undefined ? {} : { by: by.slice(0, 256) }) };
    list.push(note);
    this.notes.set(scope.key, list);
    return { ok: true, note };
  }

  list(scope: MemoryScope, session?: string): ShortNote[] {
    return (this.notes.get(scope.key) ?? []).filter((note) => session === undefined || note.session === session);
  }

  get(scope: MemoryScope, id: string): ShortNote | undefined {
    return (this.notes.get(scope.key) ?? []).find((note) => note.id === id);
  }

  edit(scope: MemoryScope, id: string, text: string): { ok: true; note: ShortNote } | { ok: false; reason: string } {
    const note = this.get(scope, id);
    if (note === undefined) return { ok: false, reason: 'no such note' };
    const check = checkFact(text);
    if (!check.ok) return check;
    note.text = check.text;
    return { ok: true, note };
  }

  forget(scope: MemoryScope, id: string): boolean {
    const list = this.notes.get(scope.key) ?? [];
    const index = list.findIndex((note) => note.id === id);
    if (index < 0) return false;
    list.splice(index, 1);
    return true;
  }

  /** The incident resolved or the session ended: its notes go, in every scope. Returns how many. */
  clearSession(session: string): number {
    let count = 0;
    for (const [key, list] of this.notes) {
      const kept = list.filter((note) => note.session !== session);
      count += list.length - kept.length;
      this.notes.set(key, kept);
    }
    return count;
  }
}

export interface LayeredMemoryOptions {
  /** <workspace>/.vigyl */
  stateDir: string;
  teams?: readonly MemoryTeam[];
  /** incidents.memory.embeddings and the provider, as IncidentMemory takes them. */
  embeddings?: boolean;
  provider?: unknown;
  now?: () => Date;
}

export type EditResult = { ok: true; item: MemoryItem } | { ok: false; reason: string };

function factItem(fact: MemoryFact): MemoryItem {
  return {
    layer: 'semantic',
    id: fact.id,
    text: fact.text,
    detail: (fact.source === 'remembered' ? 'note' : 'learned ' + fact.kind) + ', used ' + fact.uses + 'x' + (fact.by === undefined ? '' : ', by ' + fact.by),
    at: fact.lastSeenAt,
  };
}

function incidentItem(doc: IndexedIncident): MemoryItem {
  const parts = [doc.rootCause === '' ? '' : 'root cause: ' + doc.rootCause, doc.fix === '' ? '' : 'fix: ' + doc.fix].filter((part) => part !== '');
  return {
    layer: 'episodic',
    id: doc.id,
    text: doc.title + (doc.service === undefined ? '' : ' [' + doc.service + ']'),
    ...(parts.length === 0 ? {} : { detail: parts.join('; ') }),
    at: doc.resolvedAt,
  };
}

function noteItem(note: ShortNote): MemoryItem {
  return { layer: 'short', id: note.id, text: note.text, detail: 'session ' + note.session + (note.by === undefined ? '' : ', by ' + note.by), at: note.at };
}

/** Which layer an id belongs to, from its shape. Episodic ids are anything else. */
export function layerOfId(id: string): MemoryLayer {
  if (SHORT_ID.test(id)) return 'short';
  if (new RegExp('^m-[0-9a-f]{8}$').test(id)) return 'semantic';
  return 'episodic';
}

export class LayeredMemory {
  readonly stateDir: string;
  readonly teams: readonly MemoryTeam[];
  readonly short: ShortTermMemory;
  private readonly options: LayeredMemoryOptions;

  constructor(options: LayeredMemoryOptions) {
    this.options = options;
    this.stateDir = options.stateDir;
    this.teams = (options.teams ?? []).filter((team) => TEAM_ID_PATTERN.test(team.id));
    this.short = new ShortTermMemory(options.now);
  }

  scopeFor(owner: string | number | undefined): MemoryScope {
    return resolveScope(owner, this.teams);
  }

  semantic(scope: MemoryScope): ServerMemory {
    return new ServerMemory({ stateDir: scopeDir(this.stateDir, scope), ...(this.options.now === undefined ? {} : { now: this.options.now }) });
  }

  episodic(scope: MemoryScope): IncidentMemory {
    return new IncidentMemory({
      stateDir: scopeDir(this.stateDir, scope),
      ...(this.options.embeddings === undefined ? {} : { embeddings: this.options.embeddings }),
      ...(this.options.provider === undefined ? {} : { provider: this.options.provider }),
    });
  }

  /** Every item in a scope, by layer (all layers when none is named), newest first within a layer. */
  list(scope: MemoryScope, layer?: MemoryLayer, session?: string): MemoryItem[] {
    const out: MemoryItem[] = [];
    if (layer === undefined || layer === 'short') {
      out.push(...this.short.list(scope, session).map(noteItem).reverse());
    }
    if (layer === undefined || layer === 'episodic') {
      out.push(...this.episodic(scope).load().map(incidentItem).sort((a, b) => b.at.localeCompare(a.at)));
    }
    if (layer === undefined || layer === 'semantic') {
      out.push(...this.semantic(scope).list().map(factItem));
    }
    return out;
  }

  show(scope: MemoryScope, id: string, layer: MemoryLayer = layerOfId(id)): MemoryItem | undefined {
    if (layer === 'short') {
      const note = this.short.get(scope, id);
      return note === undefined ? undefined : noteItem(note);
    }
    if (layer === 'episodic') {
      const doc = this.episodic(scope).load().find((entry) => entry.id === id);
      return doc === undefined ? undefined : incidentItem(doc);
    }
    const fact = this.semantic(scope).list().find((entry) => entry.id === id);
    return fact === undefined ? undefined : factItem(fact);
  }

  /**
   * Change one item. Semantic and short: the text, checked like /remember.
   * Episodic: `field` says which of title, root_cause or fix (default fix).
   */
  edit(scope: MemoryScope, id: string, text: string, options: { layer?: MemoryLayer; field?: 'title' | 'root_cause' | 'fix'; by?: string } = {}): EditResult {
    const layer = options.layer ?? layerOfId(id);
    if (layer === 'short') {
      const result = this.short.edit(scope, id, text);
      return result.ok ? { ok: true, item: noteItem(result.note) } : result;
    }
    if (layer === 'semantic') {
      const result = this.semantic(scope).edit(id, text, options.by);
      return result.ok ? { ok: true, item: factItem(result.fact) } : result;
    }
    const check = checkEpisodicText(text);
    if (!check.ok) return check;
    const field = options.field ?? 'fix';
    const fields = field === 'title' ? { title: check.text } : field === 'root_cause' ? { rootCause: check.text } : { fix: check.text };
    const doc = this.episodic(scope).update(id, fields);
    return doc === undefined ? { ok: false, reason: 'no such incident in this memory' } : { ok: true, item: incidentItem(doc) };
  }

  forget(scope: MemoryScope, id: string, layer: MemoryLayer = layerOfId(id)): boolean {
    if (layer === 'short') return this.short.forget(scope, id);
    if (layer === 'episodic') return this.episodic(scope).remove(id);
    return this.semantic(scope).forget(id);
  }

  /**
   * What the Supervisor is given for a request: the scope's relevant facts,
   * exactly ServerMemory.contextText. Undefined when nothing is relevant, so
   * the prompt stays as it was. No short-term notes (see the header).
   */
  contextFor(request: string, scope: MemoryScope, maxChars = MEMORY_CONTEXT_CHARS): string | undefined {
    return this.semantic(scope).contextText(request, maxChars);
  }

  /** A session's short-term notes that share a word with the request, as "- text" lines. Not used in any prompt today. */
  relevantNotes(request: string, scope: MemoryScope, session: string, maxChars = MEMORY_CONTEXT_CHARS): string[] {
    const wanted = relevantWords(request);
    const lines: string[] = [];
    let used = 0;
    for (const note of this.short.list(scope, session)) {
      let relevant = false;
      for (const word of relevantWords(note.text)) {
        if (wanted.has(word)) {
          relevant = true;
          break;
        }
      }
      if (!relevant) continue;
      const line = '- ' + note.text;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines;
  }

  /** The teams an incident belongs to: by its service, or by who opened it. */
  teamsFor(incident: Pick<Incident, 'service' | 'owner'>): MemoryTeam[] {
    return this.teams.filter((team) =>
      (incident.service !== undefined && (team.services ?? []).includes(incident.service)) || team.members.includes(incident.owner),
    );
  }

  /**
   * An incident resolved: its short-term notes go, and it is indexed into the
   * episodic memory of every team it belongs to. The server's own index is
   * filled by IncidentService as before.
   */
  async onIncidentResolved(incident: Incident): Promise<{ cleared: number; teams: string[] }> {
    const cleared = this.short.clearSession(incident.id);
    const teams: string[] = [];
    for (const team of this.teamsFor(incident)) {
      try {
        await this.episodic(teamScope(team.id)).add(incident);
        teams.push(team.id);
      } catch {
        // One team's index failing must not stop the others or the resolve.
      }
    }
    return { cleared, teams };
  }
}

/** Episodic corrections are a sentence or two, not output; the same secret checks as facts. */
function checkEpisodicText(text: string): { ok: true; text: string } | { ok: false; reason: string } {
  return checkFact(text);
}

/** "[semantic] m-1a2b3c4d  text  (detail)" lines for the CLI and chat. */
export function formatMemoryItems(items: readonly MemoryItem[], scope: MemoryScope): string {
  if (items.length === 0) return 'Nothing in ' + scope.label + ' memory' + (scope.kind === 'server' ? '' : ' (' + scope.key + ')') + ' yet.';
  return items
    .map((item) => '[' + item.layer + '] ' + item.id + '  ' + item.text + (item.detail === undefined ? '' : '  (' + item.detail + ')'))
    .join(NL);
}

// ---------------------------------------------------------------------------
// Chat: /note <text>, /notes, /note clear (the short-term layer)
// ---------------------------------------------------------------------------

export type NoteCommand = { action: 'add'; text: string } | { action: 'list' } | { action: 'clear' } | { action: 'usage'; message: string };

export const NOTE_USAGE = 'Use /note <text> to keep a note for this incident or session, /notes to list them, /note clear to drop them. Notes go when the incident resolves.';

export function parseNoteCommand(text: string): NoteCommand | undefined {
  const trimmed = text.trim();
  const space = trimmed.indexOf(' ');
  const head = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase();
  const rest = space < 0 ? '' : trimmed.slice(space + 1).trim();
  if (head === '/notes') return rest === '' ? { action: 'list' } : { action: 'usage', message: NOTE_USAGE };
  if (head !== '/note') return undefined;
  if (rest === '') return { action: 'usage', message: NOTE_USAGE };
  if (rest.toLowerCase() === 'clear') return { action: 'clear' };
  return { action: 'add', text: rest };
}

/** The chat session id for a caller with no open incident. */
export function chatSession(owner: string | number): string {
  return 'chat-' + createHash('sha256').update(String(owner)).digest('hex').slice(0, 12);
}
