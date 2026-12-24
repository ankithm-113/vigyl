/**
 * Session recording and replay (Month 16, feature 55).
 *
 * Every command the executor runs, and every dashboard terminal session, can
 * be written as an asciinema v2 .cast file: one JSON header line, then one
 * [seconds, "o", text] line per output chunk, appended as the output arrives.
 * Files live in <workspace>/.vigyl/recordings, 0600, beside a small
 * <id>.json with what the header cannot hold (exit code, who, how long).
 *
 * Rules that must not be loosened:
 *
 *   - Off by default (recordings.enabled). A recording is the full output of
 *     every command, which is exactly where secrets show up.
 *   - Redaction happens BEFORE a byte reaches the disk: every chunk goes
 *     through the logger's scrubString (the token patterns and the values
 *     resolved from a vault at run time). A secret can arrive split across
 *     two PTY chunks, so RedactingStream holds back the tail of each chunk
 *     that could still be the start of one, and writes it with the next.
 *   - Replay never sends recorded escape sequences anywhere that would run
 *     them. TerminalTextFilter drops CSI, OSC (the clipboard write OSC 52 and
 *     title changes among them), DCS/APC/PM/SOS strings, the C1 controls and
 *     every other control byte but newline and tab, on the dashboard and in
 *     `vigyl recordings play`. The .cast file itself keeps only what was
 *     redacted, so `asciinema play` on an export shows colours as recorded.
 *   - Rotation: files older than retention_days go, then the oldest until the
 *     folder is under max_mb. One recording stops growing at a quarter of
 *     max_mb (at least 1 MB) and says so in its last event.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { logger, runtimeSecretMaxLength, runtimeSecretOccurrences, scrubString } from './logger';
import type { CommandRecorder, CommandRecording } from './executor';

export const RECORDINGS_DIRNAME = 'recordings';
export const CAST_VERSION = 2;
export const DEFAULT_RECORDING_WIDTH = 120;
export const DEFAULT_RECORDING_HEIGHT = 40;
/** The most a held-back tail may grow to before it is written anyway. */
export const MAX_HOLD_CHARS = 4096;
const MB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TITLE_CHARS = 200;
const ID_PATTERN = new RegExp('^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$');
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);

export interface RecordingsSettings {
  enabled: boolean;
  retention_days: number;
  max_mb: number;
  /** Record dashboard terminal sessions too. */
  terminal: boolean;
}

export const DEFAULT_RECORDINGS_SETTINGS: RecordingsSettings = {
  enabled: false,
  retention_days: 30,
  max_mb: 500,
  terminal: true,
};

export type RecordingKind = 'command' | 'terminal';

export interface RecordingMeta {
  version: 1;
  id: string;
  kind: RecordingKind;
  /** Redacted: the command, or "Dashboard terminal". */
  title: string;
  /** Whose request it was, when known (an owner key). */
  owner?: string;
  startedAt: string;
  endedAt?: string;
  durationSec?: number;
  exitCode?: number;
  /** Size of the .cast file. */
  bytes: number;
  /** True when the per-recording cap stopped it growing. */
  truncated: boolean;
}

export interface CastHeader {
  version: number;
  width: number;
  height: number;
  timestamp?: number;
  title?: string;
  env?: Record<string, string>;
  [key: string]: unknown;
}

/** One output event: seconds since the start, and the text. */
export interface CastEvent {
  time: number;
  text: string;
}

export interface CastData {
  header: CastHeader;
  events: CastEvent[];
  /** Lines that were not a valid event (skipped). */
  skipped: number;
}

export function isRecordingId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

export function recordingsDir(stateDir: string): string {
  return path.join(stateDir, RECORDINGS_DIRNAME);
}

// ---------------------------------------------------------------------------
// Redaction across chunk boundaries
// ---------------------------------------------------------------------------

/** Letters, digits, underscore, colon and dash: every token pattern is a run of these. */
function isTokenChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 58 ||
    code === 45
  );
}

function runStart(text: string, index: number): number {
  let at = index;
  while (at > 0 && isTokenChar(text.charCodeAt(at - 1))) at--;
  return at;
}

export interface RedactionHooks {
  scrub: (text: string) => string;
  occurrences: (text: string) => Array<{ start: number; end: number }>;
  maxSecretLength: () => number;
}

const LOGGER_HOOKS: RedactionHooks = {
  scrub: scrubString,
  occurrences: runtimeSecretOccurrences,
  maxSecretLength: runtimeSecretMaxLength,
};

/**
 * Where the settled part of `raw` ends: nothing after it can change what a
 * redaction rule does to anything before it.
 *
 *   - a token pattern is one run of token characters, so the cut never falls
 *     inside a run, and the run touching the end waits (it may continue);
 *   - a runtime secret may contain anything, so the last (longest - 1)
 *     characters wait, and the cut moves before any secret it would split.
 */
export function settledLength(raw: string, hooks: RedactionHooks = LOGGER_HOOKS, maxHold = MAX_HOLD_CHARS): number {
  const longest = Math.max(0, hooks.maxSecretLength());
  let cut = Math.max(0, raw.length - Math.max(0, longest - 1));
  cut = Math.min(cut, runStart(raw, raw.length));
  if (raw.length - cut > maxHold) cut = raw.length - maxHold;
  const occurrences = longest > 0 ? hooks.occurrences(raw) : [];
  for (let pass = 0; pass < 64; pass++) {
    let moved = false;
    if (cut > 0 && cut < raw.length && isTokenChar(raw.charCodeAt(cut - 1)) && isTokenChar(raw.charCodeAt(cut))) {
      const start = runStart(raw, cut);
      // A forced cut inside an over-long run stays: holding it all would grow without bound.
      if (raw.length - start <= maxHold) {
        cut = start;
        moved = true;
      }
    }
    for (const { start, end } of occurrences) {
      if (start < cut && cut < end) {
        cut = start;
        moved = true;
      }
    }
    if (!moved) break;
  }
  // Never split a surrogate pair.
  if (cut > 0 && cut < raw.length) {
    const code = raw.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return cut;
}

/**
 * Redacts a stream of chunks. push() returns what is safe to write now;
 * flush() returns the rest at the end. Everything returned has been through
 * the scrubber with all of the context it needs.
 */
export class RedactingStream {
  private pending = '';

  constructor(
    private readonly hooks: RedactionHooks = LOGGER_HOOKS,
    private readonly maxHold = MAX_HOLD_CHARS,
  ) {}

  push(chunk: string): string {
    const raw = this.pending + chunk;
    const cut = settledLength(raw, this.hooks, this.maxHold);
    this.pending = raw.slice(cut);
    return cut === 0 ? '' : this.hooks.scrub(raw.slice(0, cut));
  }

  flush(): string {
    const rest = this.pending;
    this.pending = '';
    return rest === '' ? '' : this.hooks.scrub(rest);
  }

  /** Characters waiting for the next chunk (tests). */
  get held(): number {
    return this.pending.length;
  }
}

// ---------------------------------------------------------------------------
// Safe text for replay
// ---------------------------------------------------------------------------

type FilterState = 'text' | 'esc' | 'csi' | 'string' | 'string_esc' | 'charset';

/** ESC followed by one of these takes one more character (a charset designation). */
const CHARSET_INTRODUCERS = new Set([32, 35, 37, 40, 41, 42, 43, 45, 46, 47]);
/** ESC followed by these opens a string that runs to ST: OSC ], DCS P, SOS X, PM ^, APC _. */
const STRING_INTRODUCERS = new Set([93, 80, 88, 94, 95]);
const MAX_CSI_CHARS = 64;

/**
 * Turns raw terminal output into plain text that is safe to show or to write
 * to another terminal: no escape sequence of any kind survives. Stateful, so
 * a sequence split across events is still removed whole.
 *
 * Carriage returns: CR LF becomes LF, a lone CR (a progress bar redrawing its
 * line) becomes LF too, so each redraw shows as its own line.
 */
export class TerminalTextFilter {
  private state: FilterState = 'text';
  private csiLength = 0;
  private pendingCr = false;

  push(input: string): string {
    let out = '';
    for (const char of input) {
      const code = char.codePointAt(0) ?? 0;
      switch (this.state) {
        case 'text':
          out += this.text(char, code);
          break;
        case 'esc':
          this.escape(code);
          break;
        case 'csi':
          this.csiLength += 1;
          if (code === 27) this.state = 'esc';
          else if ((code >= 0x40 && code <= 0x7e) || this.csiLength > MAX_CSI_CHARS) this.state = 'text';
          break;
        case 'string':
          if (code === 7 || code === 0x9c) this.state = 'text';
          else if (code === 27) this.state = 'string_esc';
          break;
        case 'string_esc':
          // ESC backslash is ST. Any other ESC ends the string and starts a new sequence.
          if (code === 92) this.state = 'text';
          else this.escape(code);
          break;
        case 'charset':
          this.state = 'text';
          break;
      }
    }
    return out;
  }

  /** Anything still pending at the end (a trailing CR). */
  flush(): string {
    const out = this.pendingCr ? NL : '';
    this.pendingCr = false;
    this.state = 'text';
    return out;
  }

  private text(char: string, code: number): string {
    let out = '';
    if (this.pendingCr && code !== 10 && code !== 13) {
      out += NL;
    }
    this.pendingCr = false;
    if (code === 13) {
      this.pendingCr = true;
      return out;
    }
    if (code === 27) {
      this.state = 'esc';
      return out;
    }
    if (code === 0x9b) {
      this.state = 'csi';
      this.csiLength = 0;
      return out;
    }
    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      this.state = 'string';
      return out;
    }
    if (code === 10) return out + NL;
    if (code === 9) return out + TAB;
    if (code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f)) return out;
    // Bidi overrides would let a line read differently from what it says.
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return out;
    return out + char;
  }

  private escape(code: number): void {
    if (code === 91) {
      this.state = 'csi';
      this.csiLength = 0;
    } else if (STRING_INTRODUCERS.has(code)) {
      this.state = 'string';
    } else if (CHARSET_INTRODUCERS.has(code)) {
      this.state = 'charset';
    } else if (code === 27) {
      this.state = 'esc';
    } else {
      this.state = 'text';
    }
  }
}

/** One-shot: a whole text, filtered. */
export function stripTerminalControls(text: string): string {
  const filter = new TerminalTextFilter();
  return filter.push(text) + filter.flush();
}

/**
 * The events as a player may show them: escapes removed (statefully, across
 * events), redacted once more, empty events dropped, capped at maxChars of
 * text in all.
 */
export function replayEvents(data: CastData, maxChars = 2 * MB): { events: CastEvent[]; truncated: boolean } {
  const filter = new TerminalTextFilter();
  const events: CastEvent[] = [];
  let total = 0;
  let last = 0;
  for (const event of data.events) {
    const text = filter.push(event.text);
    last = event.time;
    if (text === '') continue;
    if (total + text.length > maxChars) return { events, truncated: true };
    total += text.length;
    events.push({ time: event.time, text: scrubString(text) });
  }
  const tail = filter.flush();
  if (tail !== '') events.push({ time: last, text: tail });
  return { events, truncated: false };
}

/** The whole recording as plain text (no timing). */
export function castText(data: CastData): string {
  return replayEvents(data, Number.MAX_SAFE_INTEGER).events.map((event) => event.text).join('');
}

function cleanTitle(value: string): string {
  const text = stripTerminalControls(scrubString(value)).split(NL).join(' ').trim();
  return text.length > MAX_TITLE_CHARS ? text.slice(0, MAX_TITLE_CHARS - 3) + '...' : text;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** Parse a .cast text. Undefined when the header is not asciinema v2. */
export function parseCast(text: string): CastData | undefined {
  const lines = text.split(NL);
  const first = lines.shift();
  if (first === undefined) return undefined;
  let header: unknown;
  try {
    header = JSON.parse(first);
  } catch {
    return undefined;
  }
  if (typeof header !== 'object' || header === null || Array.isArray(header)) return undefined;
  const h = header as CastHeader;
  if (h.version !== CAST_VERSION || typeof h.width !== 'number' || typeof h.height !== 'number') return undefined;
  const events: CastEvent[] = [];
  let skipped = 0;
  for (const line of lines) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 3 ||
      typeof parsed[0] !== 'number' ||
      !Number.isFinite(parsed[0]) ||
      parsed[0] < 0 ||
      typeof parsed[1] !== 'string' ||
      typeof parsed[2] !== 'string'
    ) {
      skipped += 1;
      continue;
    }
    // Only output events are replayed; input ("i") and markers are skipped quietly.
    if (parsed[1] !== 'o') continue;
    events.push({ time: parsed[0], text: parsed[2] });
  }
  return { header: h, events, skipped };
}

// ---------------------------------------------------------------------------
// Context: whose run this is
// ---------------------------------------------------------------------------

export interface RecordingContext {
  owner?: string;
  /** Every recording started inside this context, in order. */
  ids: string[];
}

const contextStorage = new AsyncLocalStorage<RecordingContext>();

/** Run `work` with an owner attached to every recording it starts; ids are collected in `context.ids`. */
export function withRecordingContext<T>(context: RecordingContext, work: () => Promise<T>): Promise<T> {
  return contextStorage.run(context, work);
}

export function currentRecordingContext(): RecordingContext | undefined {
  return contextStorage.getStore();
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

function writeFileAtomic600(file: string, text: string): void {
  const temp = file + '.' + randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(temp, text, { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(temp, file);
}

function compactId(at: Date): string {
  const two = (value: number): string => String(value).padStart(2, '0');
  return (
    String(at.getUTCFullYear()) + two(at.getUTCMonth() + 1) + two(at.getUTCDate()) + '-' +
    two(at.getUTCHours()) + two(at.getUTCMinutes()) + two(at.getUTCSeconds()) + '-' +
    randomBytes(4).toString('hex')
  );
}

export interface ActiveRecording extends CommandRecording {
  readonly meta: RecordingMeta;
  /** A terminal session has no exit code. */
  finish(exitCode?: number): void;
}

class CastRecording implements ActiveRecording {
  readonly meta: RecordingMeta;
  private fd: number | undefined;
  private readonly redactor = new RedactingStream();
  private readonly startMs: number;
  private failed = false;

  constructor(
    private readonly store: RecordingStore,
    readonly id: string,
    private readonly castFile: string,
    private readonly metaFile: string,
    fd: number,
    meta: RecordingMeta,
    private readonly maxBytes: number,
    private readonly now: () => number,
  ) {
    this.fd = fd;
    this.meta = meta;
    this.startMs = Date.parse(meta.startedAt);
  }

  write(chunk: string): void {
    if (this.fd === undefined || typeof chunk !== 'string' || chunk === '') return;
    this.emit(this.redactor.push(chunk));
  }

  finish(exitCode?: number): void {
    if (this.fd === undefined) return;
    this.emit(this.redactor.flush());
    try {
      fs.closeSync(this.fd);
    } catch {
      // already closed
    }
    this.fd = undefined;
    const end = this.now();
    this.meta.endedAt = new Date(end).toISOString();
    this.meta.durationSec = Math.max(0, Math.round(end - this.startMs) / 1000);
    if (exitCode !== undefined && Number.isFinite(exitCode)) this.meta.exitCode = exitCode;
    this.saveMeta();
    this.store.finished(this.id);
  }

  private emit(text: string): void {
    if (text === '' || this.fd === undefined || this.meta.truncated) return;
    const seconds = Math.max(0, Math.round(this.now() - this.startMs) / 1000);
    let line = JSON.stringify([seconds, 'o', text]) + NL;
    if (this.meta.bytes + Buffer.byteLength(line, 'utf-8') > this.maxBytes) {
      this.meta.truncated = true;
      line = JSON.stringify([seconds, 'o', CR + NL + '[recording stopped: size limit reached]' + CR + NL]) + NL;
    }
    try {
      fs.writeSync(this.fd, line);
      this.meta.bytes += Buffer.byteLength(line, 'utf-8');
    } catch (err) {
      if (!this.failed) {
        this.failed = true;
        logger.warn('Session recording write failed; it stops here', { id: this.id, reason: err instanceof Error ? err.message : String(err) });
      }
      this.meta.truncated = true;
    }
  }

  private saveMeta(): void {
    try {
      writeFileAtomic600(this.metaFile, JSON.stringify(this.meta, null, 2) + NL);
    } catch (err) {
      logger.warn('Session recording metadata not saved', { id: this.id, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  /** The cast file's path (tests). */
  get file(): string {
    return this.castFile;
  }
}

export interface RecordingStoreOptions {
  /** The workspace's .vigyl directory. */
  stateDir: string;
  settings: RecordingsSettings;
  now?: () => number;
}

export interface StartInput {
  kind: RecordingKind;
  title: string;
  owner?: string;
  width?: number;
  height?: number;
}

/**
 * The recordings folder: start, list, read, export and rotate. Also the
 * executor's CommandRecorder (begin), which takes the owner from the
 * surrounding withRecordingContext.
 */
export class RecordingStore implements CommandRecorder {
  readonly dir: string;
  readonly settings: RecordingsSettings;
  private readonly now: () => number;
  private readonly active = new Set<string>();

  constructor(options: RecordingStoreOptions) {
    this.dir = recordingsDir(options.stateDir);
    this.settings = options.settings;
    this.now = options.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.settings.enabled === true;
  }

  castPath(id: string): string {
    if (!isRecordingId(id)) throw new Error('Not a recording id.');
    return path.join(this.dir, id + '.cast');
  }

  private metaPath(id: string): string {
    return path.join(this.dir, id + '.json');
  }

  /** Per-recording cap: a quarter of max_mb, at least 1 MB. */
  get maxBytesPerRecording(): number {
    return Math.max(MB, Math.floor((this.settings.max_mb * MB) / 4));
  }

  /** CommandRecorder: one executor run. */
  begin(command: string): CommandRecording | undefined {
    const context = currentRecordingContext();
    const recording = this.start({
      kind: 'command',
      title: command,
      ...(context?.owner === undefined ? {} : { owner: context.owner }),
    });
    if (recording !== undefined && context !== undefined) context.ids.push(recording.id);
    return recording;
  }

  /** A dashboard terminal session, when recordings.terminal is on. */
  beginTerminal(owner: string): ActiveRecording | undefined {
    if (this.settings.terminal !== true) return undefined;
    return this.start({ kind: 'terminal', title: 'Dashboard terminal', owner });
  }

  /** Start a recording, or undefined when recordings are off or the file cannot be made. */
  start(input: StartInput): ActiveRecording | undefined {
    if (!this.enabled) return undefined;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.prune();
      const nowMs = this.now();
      const at = new Date(nowMs);
      let id = compactId(at);
      let fd: number | undefined;
      for (let attempt = 0; attempt < 5 && fd === undefined; attempt++) {
        try {
          fd = fs.openSync(this.castPath(id), 'wx', 0o600);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          id = compactId(at);
        }
      }
      if (fd === undefined) return undefined;
      if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
      const title = cleanTitle(input.title);
      const header: CastHeader = {
        version: CAST_VERSION,
        width: input.width ?? DEFAULT_RECORDING_WIDTH,
        height: input.height ?? DEFAULT_RECORDING_HEIGHT,
        timestamp: Math.floor(nowMs / 1000),
        title,
        env: { TERM: input.kind === 'command' ? 'dumb' : 'xterm-256color', SHELL: input.kind === 'command' ? 'vigyl' : 'vigyl-dashboard' },
      };
      const headerLine = JSON.stringify(header) + NL;
      fs.writeSync(fd, headerLine);
      const meta: RecordingMeta = {
        version: 1,
        id,
        kind: input.kind,
        title,
        ...(input.owner === undefined ? {} : { owner: input.owner }),
        startedAt: at.toISOString(),
        bytes: Buffer.byteLength(headerLine, 'utf-8'),
        truncated: false,
      };
      writeFileAtomic600(this.metaPath(id), JSON.stringify(meta, null, 2) + NL);
      this.active.add(id);
      return new CastRecording(this, id, this.castPath(id), this.metaPath(id), fd, meta, this.maxBytesPerRecording, this.now);
    } catch (err) {
      logger.warn('Session recording not started', { reason: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  }

  /** Called by a recording when it closes. */
  finished(id: string): void {
    this.active.delete(id);
  }

  ids(): string[] {
    try {
      return fs
        .readdirSync(this.dir)
        .filter((name) => name.endsWith('.cast'))
        .map((name) => name.slice(0, -'.cast'.length))
        .filter(isRecordingId)
        .sort();
    } catch {
      return [];
    }
  }

  /** One recording's metadata. A cast without its .json still lists, from the header. */
  get(id: string): RecordingMeta | undefined {
    if (!isRecordingId(id)) return undefined;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.castPath(id));
    } catch {
      return undefined;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.metaPath(id), 'utf-8')) as Partial<RecordingMeta>;
      if (parsed.id === id && (parsed.kind === 'command' || parsed.kind === 'terminal') && typeof parsed.startedAt === 'string') {
        return {
          version: 1,
          id,
          kind: parsed.kind,
          title: cleanTitle(String(parsed.title ?? '')),
          ...(typeof parsed.owner === 'string' ? { owner: parsed.owner } : {}),
          startedAt: parsed.startedAt,
          ...(typeof parsed.endedAt === 'string' ? { endedAt: parsed.endedAt } : {}),
          ...(typeof parsed.durationSec === 'number' ? { durationSec: parsed.durationSec } : {}),
          ...(typeof parsed.exitCode === 'number' ? { exitCode: parsed.exitCode } : {}),
          bytes: stat.size,
          truncated: parsed.truncated === true,
        };
      }
    } catch {
      // fall through to the header
    }
    return {
      version: 1,
      id,
      kind: 'command',
      title: '(no metadata)',
      startedAt: stat.mtime.toISOString(),
      bytes: stat.size,
      truncated: false,
    };
  }

  /** Newest first: by start time (ids only resolve to the second). */
  list(): RecordingMeta[] {
    const out: RecordingMeta[] = [];
    for (const id of this.ids()) {
      const meta = this.get(id);
      if (meta !== undefined) out.push(meta);
    }
    return out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.id.localeCompare(a.id));
  }

  read(id: string): CastData | undefined {
    if (!isRecordingId(id)) return undefined;
    try {
      return parseCast(fs.readFileSync(this.castPath(id), 'utf-8'));
    } catch {
      return undefined;
    }
  }

  /** Copy a recording's .cast to `dest` (0600). Refuses to overwrite. */
  exportTo(id: string, dest: string): void {
    if (!isRecordingId(id)) throw new Error('Not a recording id.');
    const source = this.castPath(id);
    if (!fs.existsSync(source)) throw new Error('No recording ' + id + '.');
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
    if (process.platform !== 'win32') fs.chmodSync(dest, 0o600);
  }

  /**
   * Rotation: delete recordings last written more than retention_days ago,
   * then the oldest until the folder holds at most max_mb. A recording still
   * being written is never deleted. Returns the ids removed.
   */
  prune(): string[] {
    const removed: string[] = [];
    const cutoff = this.now() - this.settings.retention_days * DAY_MS;
    const sizes = new Map<string, number>();
    const written = new Map<string, number>();
    for (const id of this.ids()) {
      if (this.active.has(id)) {
        sizes.set(id, this.sizeOf(id));
        continue;
      }
      let mtime = 0;
      try {
        mtime = fs.statSync(this.castPath(id)).mtimeMs;
      } catch {
        continue;
      }
      if (mtime < cutoff) {
        this.remove(id);
        removed.push(id);
      } else {
        sizes.set(id, this.sizeOf(id));
        written.set(id, mtime);
      }
    }
    const limit = this.settings.max_mb * MB;
    let total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
    const oldestFirst = [...sizes.keys()].sort((a, b) => (written.get(a) ?? 0) - (written.get(b) ?? 0) || a.localeCompare(b));
    for (const id of oldestFirst) {
      if (total <= limit) break;
      if (this.active.has(id)) continue;
      total -= sizes.get(id) ?? 0;
      this.remove(id);
      removed.push(id);
    }
    if (removed.length > 0) logger.info('Session recordings rotated', { removed: removed.length });
    return removed;
  }

  private sizeOf(id: string): number {
    let size = 0;
    for (const file of [this.castPath(id), this.metaPath(id)]) {
      try {
        size += fs.statSync(file).size;
      } catch {
        // missing half
      }
    }
    return size;
  }

  private remove(id: string): void {
    for (const file of [this.castPath(id), this.metaPath(id)]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // best effort
      }
    }
  }
}
