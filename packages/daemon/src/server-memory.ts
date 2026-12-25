/**
 * Per-server memory (part 2, feature 61).
 *
 * Short facts about this server: what runs where, past fixes, quirks. Kept in
 * <workspace>/.vigyl/memory.json (0600). One daemon runs per server, so the
 * file is this server's memory; another server's daemon has its own.
 *
 * WHERE FACTS COME FROM. Only three places, and nowhere else:
 *   - a command that ran and succeeded (learnCommand): the command and the
 *     model's one-line description of it, never its output;
 *   - a self-heal patch that made the command pass (learnFix): the file and
 *     the one-line explanation, never the file's contents;
 *   - `/remember <fact>`, typed by a person.
 *
 * WHAT IS NEVER STORED. Secrets: every fact goes through the logger's
 * redaction first, and a fact the redaction would change, or that looks like
 * a key, a password assignment or a private key, is refused whole rather
 * than stored with a hole in it. Output: facts are one short line (at most
 * MAX_FACT_CHARS, at most two line breaks in what was typed), and nothing
 * that reads command output calls this module.
 *
 * HOW IT IS USED. contextText() gives the Supervisor the facts that share a
 * word with the request, capped, and supervisor.ts fences them as data like
 * every other untrusted text. A fact cannot change a rule or an approval: it
 * is only context. Only RELEVANT facts, because measured on the real model
 * (docs/MEMORY.md) an unrelated memory block moved unrelated answers: "where
 * am I" and an in-workspace delete started being refused, and "do that again"
 * with no history repeated a remembered restart. A request that shares no
 * word with any fact gets exactly the prompt it got before.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './incidents';
import { logger, redactSecrets } from './logger';

export const MEMORY_FILE = 'memory.json';
export const MAX_FACT_CHARS = 300;
/** Learned facts beyond this are dropped oldest-first. */
export const MAX_LEARNED_FACTS = 100;
/** Remembered facts are never dropped on their own: past this, /remember is refused. */
export const MAX_REMEMBERED_FACTS = 100;
/** What the Supervisor sees at most. */
export const MEMORY_CONTEXT_CHARS = 1_500;
const MAX_FILE_BYTES = 512 * 1024;

const ID_PATTERN = new RegExp('^m-[0-9a-f]{8}$');

const FactSchema = z.object({
  id: z.string().regex(ID_PATTERN),
  text: z.string().min(1).max(MAX_FACT_CHARS),
  source: z.enum(['learned', 'remembered']),
  kind: z.enum(['command', 'fix', 'note']),
  /** Dedupe key for learned facts: the command, or the patched file. */
  key: z.string().max(600).optional(),
  createdAt: z.string(),
  lastSeenAt: z.string(),
  uses: z.number().int().min(1),
  by: z.string().max(256).optional(),
}).strict();

const FileSchema = z.object({ version: z.literal(1), facts: z.array(FactSchema).max(MAX_LEARNED_FACTS + MAX_REMEMBERED_FACTS) }).strict();

export type MemoryFact = z.infer<typeof FactSchema>;

export type FactCheck = { ok: true; text: string } | { ok: false; reason: string };

// Built without escapes (gotcha 3).
const SECRET_ASSIGNMENT = new RegExp(
  '(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|bearer|authorization)[^A-Za-z0-9]{0,3}(?:[:=]|is[ ])',
  'i',
);
const PRIVATE_KEY = new RegExp('-----BEGIN', 'i');
/** A long unbroken run of key-like characters with both letters and digits. */
const KEY_LIKE = new RegExp('[A-Za-z0-9+_=-]{32,}', 'g');
const URL_CREDENTIALS = new RegExp('[a-z][a-z0-9+.-]*://[^/ :@]+:[^/ @]+@', 'i');

function hasLettersAndDigits(text: string): boolean {
  return new RegExp('[A-Za-z]').test(text) && new RegExp('[0-9]').test(text);
}

/**
 * Accept a fact as one clean line, or say why not. Pure. Refuses rather than
 * trims anything that looks secret: a fact with a hole in it is worse than
 * no fact, and the person can rephrase.
 */
export function checkFact(raw: string): FactCheck {
  if (typeof raw !== 'string') return { ok: false, reason: 'a fact must be text' };
  let breaks = 0;
  let line = '';
  for (const char of raw) {
    const code = char.charCodeAt(0);
    if (code === 10) breaks += 1;
    line += code < 32 || code === 127 ? ' ' : char;
  }
  if (breaks > 2) return { ok: false, reason: 'that looks like pasted output; memory keeps one short fact, not output' };
  const text = line.split(' ').filter((word) => word !== '').join(' ');
  if (text === '') return { ok: false, reason: 'the fact is empty' };
  if (text.length > MAX_FACT_CHARS) {
    return { ok: false, reason: 'the fact is longer than ' + MAX_FACT_CHARS + ' characters; memory keeps short facts, not output' };
  }
  // The logger's redaction first: anything it would scrub is a secret.
  if (redactSecrets(text) !== text) return { ok: false, reason: 'it looks like it contains a secret, so it was not stored' };
  if (SECRET_ASSIGNMENT.test(text) || PRIVATE_KEY.test(text) || URL_CREDENTIALS.test(text)) {
    return { ok: false, reason: 'it looks like it contains a password, token or key, so it was not stored' };
  }
  for (const run of text.match(KEY_LIKE) ?? []) {
    if (hasLettersAndDigits(run)) return { ok: false, reason: 'it contains a long key-like string, so it was not stored' };
  }
  return { ok: true, text };
}

export type MemoryLoad = { ok: true; facts: MemoryFact[] } | { ok: false; reason: string };

export function memoryPath(stateDir: string): string {
  return path.join(stateDir, MEMORY_FILE);
}

/** Read memory.json. Missing is empty; anything unreadable is reported, never silently replaced. */
export function loadMemory(stateDir: string): MemoryLoad {
  const file = memoryPath(stateDir);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, facts: [] };
    return { ok: false, reason: file + ' could not be read' };
  }
  if (!stat.isFile()) return { ok: false, reason: file + ' is not a regular file' };
  if (stat.size > MAX_FILE_BYTES) return { ok: false, reason: file + ' is larger than ' + MAX_FILE_BYTES + ' bytes' };
  try {
    const parsed = FileSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf-8')));
    if (!parsed.success) return { ok: false, reason: file + ' is not a valid memory file (vigyl memory clear resets it)' };
    return { ok: true, facts: parsed.data.facts };
  } catch {
    return { ok: false, reason: file + ' is not valid JSON (vigyl memory clear resets it)' };
  }
}

export interface ServerMemoryOptions {
  /** <workspace>/.vigyl */
  stateDir: string;
  now?: () => Date;
}

export type RememberResult = { ok: true; fact: MemoryFact } | { ok: false; reason: string };

/** Programs whose successes are not worth remembering: they say nothing about the server. */
const TRIVIAL_PROGRAMS: ReadonlySet<string> = new Set(['echo', 'pwd', 'whoami', 'date', 'true', 'cd', 'dir', 'ls', 'cat', 'type']);

/** Words too common to make a fact relevant to a request. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'you', 'can', 'please', 'what', 'that', 'this', 'with', 'from', 'again', 'show', 'run', 'tell',
  'are', 'was', 'its', 'how', 'why', 'where', 'when', 'all', 'any', 'now', 'out', 'get', 'let', 'see', 'one', 'our',
  'worked', 'fixed', 'not', 'but', 'has', 'have', 'had', 'into', 'onto', 'then', 'there', 'here', 'them', 'they',
]);

/** Lower-case words of three or more letters or digits, minus stop words. */
export function relevantWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.toLowerCase().split(new RegExp('[^a-z0-9]+'))) {
    if (word.length >= 3 && !STOP_WORDS.has(word)) out.add(word);
  }
  return out;
}

export class ServerMemory {
  private readonly stateDir: string;
  private readonly now: () => Date;

  constructor(options: ServerMemoryOptions) {
    this.stateDir = options.stateDir;
    this.now = options.now ?? (() => new Date());
  }

  get file(): string {
    return memoryPath(this.stateDir);
  }

  /** Every fact, newest first. Empty when the file is unreadable (see load()). */
  list(): MemoryFact[] {
    const load = loadMemory(this.stateDir);
    if (!load.ok) return [];
    return [...load.facts].sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : a.lastSeenAt > b.lastSeenAt ? -1 : 0));
  }

  load(): MemoryLoad {
    return loadMemory(this.stateDir);
  }

  /** `/remember <fact>`: a person's note. */
  remember(text: string, by?: string): RememberResult {
    const check = checkFact(text);
    if (!check.ok) return check;
    return this.update((facts) => {
      const same = facts.find((fact) => fact.source === 'remembered' && fact.text === check.text);
      if (same !== undefined) {
        same.lastSeenAt = this.stamp();
        return same;
      }
      if (facts.filter((fact) => fact.source === 'remembered').length >= MAX_REMEMBERED_FACTS) {
        return 'memory already holds ' + MAX_REMEMBERED_FACTS + ' remembered facts; /forget some first';
      }
      return this.add(facts, { text: check.text, source: 'remembered', kind: 'note', ...(by === undefined ? {} : { by: by.slice(0, 256) }) });
    });
  }

  /**
   * A command that ran and succeeded. Takes the command and the model's
   * one-line description; it has no parameter for output, on purpose.
   * Destructive commands and trivial reads are not remembered.
   */
  learnCommand(input: { command: string; description: string; destructive: boolean }): MemoryFact | undefined {
    if (input.destructive) return undefined;
    const program = (input.command.trim().split(' ')[0] ?? '').toLowerCase();
    if (program === '' || TRIVIAL_PROGRAMS.has(program)) return undefined;
    const key = 'cmd:' + input.command.trim();
    if (key.length > 600) return undefined;
    const check = checkFact('"' + input.command.trim() + '" worked: ' + input.description);
    if (!check.ok) {
      logger.debug('Not remembering a command', { reason: check.reason });
      return undefined;
    }
    return this.learn(key, check.text, 'command');
  }

  /** A self-heal patch that made the command pass: the file and the one-line explanation. */
  learnFix(input: { file: string; explanation: string }): MemoryFact | undefined {
    const key = 'fix:' + input.file;
    if (key.length > 600) return undefined;
    const check = checkFact('Fixed ' + input.file + ': ' + input.explanation);
    if (!check.ok) {
      logger.debug('Not remembering a fix', { reason: check.reason });
      return undefined;
    }
    return this.learn(key, check.text, 'fix');
  }

  /** Replace one fact's text (part 3, feature 149). The same checks as /remember; a secret is refused, not stored. */
  edit(id: string, text: string, by?: string): RememberResult {
    if (!ID_PATTERN.test(id)) return { ok: false, reason: 'no such fact' };
    const check = checkFact(text);
    if (!check.ok) return check;
    return this.update((facts) => {
      const fact = facts.find((candidate) => candidate.id === id);
      if (fact === undefined) return 'no such fact';
      fact.text = check.text;
      // An edited fact is the person's now: learning the same command again must not overwrite it.
      if (fact.source === 'learned') {
        fact.source = 'remembered';
        fact.kind = 'note';
        delete fact.key;
      }
      if (by !== undefined) fact.by = by.slice(0, 256);
      fact.lastSeenAt = this.stamp();
      return fact;
    });
  }

  forget(id: string): boolean {
    if (!ID_PATTERN.test(id)) return false;
    let found = false;
    const result = this.update((facts) => {
      const index = facts.findIndex((fact) => fact.id === id);
      if (index < 0) return 'no such fact';
      found = true;
      return facts.splice(index, 1)[0] as MemoryFact;
    });
    return found && result.ok;
  }

  /** Drop everything. Also resets a file that does not validate. Returns how many were dropped. */
  clear(): number {
    const load = loadMemory(this.stateDir);
    const count = load.ok ? load.facts.length : 0;
    writeFileAtomic(this.file, JSON.stringify({ version: 1, facts: [] }, null, 2));
    return count;
  }

  /**
   * The facts for the Supervisor: those sharing a word with `request` (all,
   * when no request is given), remembered notes first, then learned facts by
   * use and recency, as "- text" lines up to maxChars. Undefined when nothing
   * is relevant, so the prompt stays exactly as it was.
   */
  contextText(request?: string, maxChars = MEMORY_CONTEXT_CHARS): string | undefined {
    const wanted = request === undefined ? undefined : relevantWords(request);
    const facts = this.list().filter((fact) => {
      if (wanted === undefined) return true;
      for (const word of relevantWords(fact.text)) if (wanted.has(word)) return true;
      return false;
    }).sort((a, b) => {
      if (a.source !== b.source) return a.source === 'remembered' ? -1 : 1;
      if (a.uses !== b.uses) return b.uses - a.uses;
      return a.lastSeenAt < b.lastSeenAt ? 1 : -1;
    });
    const lines: string[] = [];
    let used = 0;
    for (const fact of facts) {
      const line = '- ' + fact.text;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.length === 0 ? undefined : lines.join(String.fromCharCode(10));
  }

  private learn(key: string, text: string, kind: 'command' | 'fix'): MemoryFact | undefined {
    const result = this.update((facts) => {
      const same = facts.find((fact) => fact.source === 'learned' && fact.key === key);
      if (same !== undefined) {
        same.text = text;
        same.uses += 1;
        same.lastSeenAt = this.stamp();
        return same;
      }
      const learned = facts.filter((fact) => fact.source === 'learned').sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? -1 : 1));
      for (const old of learned.slice(0, Math.max(0, learned.length - MAX_LEARNED_FACTS + 1))) {
        facts.splice(facts.indexOf(old), 1);
      }
      return this.add(facts, { text, source: 'learned', kind, key });
    });
    return result.ok ? result.fact : undefined;
  }

  private add(facts: MemoryFact[], input: Pick<MemoryFact, 'text' | 'source' | 'kind'> & Partial<Pick<MemoryFact, 'key' | 'by'>>): MemoryFact {
    let id = '';
    do id = 'm-' + randomBytes(4).toString('hex');
    while (facts.some((fact) => fact.id === id));
    const at = this.stamp();
    const fact: MemoryFact = { id, ...input, createdAt: at, lastSeenAt: at, uses: 1 };
    facts.push(fact);
    return fact;
  }

  /** Read, change, write. A file that does not validate is never overwritten here (clear() does that). */
  private update(change: (facts: MemoryFact[]) => MemoryFact | string): RememberResult {
    const load = loadMemory(this.stateDir);
    if (!load.ok) return { ok: false, reason: load.reason };
    const facts = load.facts;
    const outcome = change(facts);
    if (typeof outcome === 'string') return { ok: false, reason: outcome };
    try {
      writeFileAtomic(this.file, JSON.stringify({ version: 1, facts }, null, 2));
    } catch (err) {
      return { ok: false, reason: 'memory could not be saved: ' + (err instanceof Error ? err.message : String(err)) };
    }
    return { ok: true, fact: outcome };
  }

  private stamp(): string {
    return this.now().toISOString();
  }
}

// ---------------------------------------------------------------------------
// Chat commands: /memory, /remember <fact>, /forget <id>
// ---------------------------------------------------------------------------

export type MemoryCommand =
  | { action: 'list' }
  | { action: 'remember'; text: string }
  | { action: 'forget'; id: string }
  | { action: 'usage'; message: string };

export const MEMORY_USAGE = 'Use /memory to list what Vigyl remembers, /remember <fact> to add a note, /forget <id> to delete one.';

/** Parse a memory command, or undefined when the text is not one. */
export function parseMemoryCommand(text: string): MemoryCommand | undefined {
  const trimmed = text.trim();
  const space = trimmed.indexOf(' ');
  const head = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase();
  const rest = space < 0 ? '' : trimmed.slice(space + 1).trim();
  if (head === '/memory') return rest === '' ? { action: 'list' } : { action: 'usage', message: MEMORY_USAGE };
  if (head === '/remember') return rest === '' ? { action: 'usage', message: MEMORY_USAGE } : { action: 'remember', text: rest };
  if (head === '/forget') {
    return ID_PATTERN.test(rest) ? { action: 'forget', id: rest } : { action: 'usage', message: 'Use /forget <id>; /memory lists the ids.' };
  }
  return undefined;
}

/** "m-1a2b3c4d [note] text" lines for /memory and `vigyl memory list`. */
export function formatFacts(facts: readonly MemoryFact[]): string {
  if (facts.length === 0) return 'Vigyl remembers nothing about this server yet.';
  return facts.map((fact) => fact.id + ' [' + (fact.source === 'remembered' ? 'note' : fact.kind) + '] ' + fact.text).join(String.fromCharCode(10));
}
