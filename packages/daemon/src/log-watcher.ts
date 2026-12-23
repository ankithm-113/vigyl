/**
 * The log watcher (Month 7, guide 1.4): follow configured log files and alert
 * on new error (or warning) lines through the paths health alerts use.
 *
 * Off by default (analyze.watch.enabled), and only the config file turns it
 * on. Each file is followed by byte offset, so a poll reads only what was
 * appended since the last one; a file that shrinks or is replaced (rotation)
 * is read again from its start. A missing file is logged once and retried on
 * every poll, never fatal. Alerts are capped per file per minute; what is held
 * back is summarised as "and N more" in the next alert that goes out.
 */
import { constants as fsConstants, promises as fsp } from 'node:fs';
import { logger } from './logger';
import { cleanLogLine, isErrorLine, isWarningLine } from './log-analyzer';

export interface WatchedLogFile {
  path: string;
  name: string;
  level: 'error' | 'warning';
}

export interface LogAlert {
  name: string;
  path: string;
  /** Up to three matching lines, cleaned and redacted. */
  lines: string[];
  /** Matching lines not shown: later in this poll, or held back by the rate limit. */
  more: number;
  /** One readable text for every notification path. */
  message: string;
}

export interface LogWatcherOptions {
  files: readonly WatchedLogFile[];
  maxAlertsPerMinute: number;
  notify: (alerts: LogAlert[]) => void;
  pollMs?: number;
  now?: () => number;
}

const NL = String.fromCharCode(10);
const DEFAULT_POLL_MS = 2_000;
const WINDOW_MS = 60_000;
/** One poll reads at most this much; a burst beyond it keeps only the newest part. */
const MAX_READ_PER_POLL = 2 * 1024 * 1024;
/** An unfinished last line is kept for the next poll, up to this size. */
const MAX_PARTIAL = 64 * 1024;
const LINES_PER_ALERT = 3;
const MAX_ALERT_LINE = 300;

interface FileState {
  file: WatchedLogFile;
  offset: number;
  ino?: number;
  dev?: number;
  partial: string;
  missingWarned: boolean;
  notFileWarned: boolean;
  sent: number[];
  heldBack: number;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit - 1) + String.fromCharCode(0x2026);
}

export class LogWatcher {
  private readonly states: FileState[];
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private polling = false;

  constructor(private readonly options: LogWatcherOptions) {
    this.now = options.now ?? Date.now;
    this.states = options.files.map((file) => ({
      file,
      offset: 0,
      partial: '',
      missingWarned: false,
      notFileWarned: false,
      sent: [],
      heldBack: 0,
    }));
  }

  get isRunning(): boolean {
    return this.timer !== undefined;
  }

  /**
   * Start from the current end of each file: what was already there when the
   * daemon started is history, not news. A file that does not exist yet is
   * read from its start once it appears.
   */
  async start(): Promise<void> {
    if (this.timer !== undefined) return;
    for (const state of this.states) {
      try {
        const stats = await fsp.stat(state.file.path);
        if (stats.isFile()) {
          state.offset = stats.size;
          state.ino = stats.ino;
          state.dev = stats.dev;
        }
      } catch {
        this.warnMissing(state);
      }
    }
    this.timer = setInterval(() => {
      void this.poll();
    }, Math.max(250, this.options.pollMs ?? DEFAULT_POLL_MS));
    this.timer.unref?.();
    logger.info('Log watcher started', { files: this.states.length });
  }

  stop(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
    logger.info('Log watcher stopped');
  }

  /** One pass over every file. Returns the alerts sent. Exposed for tests. */
  async poll(): Promise<LogAlert[]> {
    if (this.polling) return [];
    this.polling = true;
    const alerts: LogAlert[] = [];
    try {
      for (const state of this.states) {
        try {
          const matches = await this.readNew(state);
          const alert = this.rateLimit(state, matches);
          if (alert !== undefined) alerts.push(alert);
        } catch (err) {
          logger.warn('Log watcher could not read a file', {
            name: state.file.name,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (alerts.length > 0) {
        try {
          this.options.notify(alerts);
        } catch (err) {
          logger.warn('Log alert delivery failed', { reason: err instanceof Error ? err.message : String(err) });
        }
      }
      return alerts;
    } finally {
      this.polling = false;
    }
  }

  private warnMissing(state: FileState): void {
    if (state.missingWarned) return;
    state.missingWarned = true;
    logger.warn('Watched log file is missing; will keep checking', { name: state.file.name, path: state.file.path });
  }

  /** New matching lines since the last poll, cleaned. */
  private async readNew(state: FileState): Promise<string[]> {
    let stats;
    try {
      stats = await fsp.stat(state.file.path);
    } catch {
      this.warnMissing(state);
      // Whatever appears at this path next is a new file: read it from the start.
      state.offset = 0;
      state.ino = undefined;
      state.partial = '';
      return [];
    }
    if (state.missingWarned) {
      state.missingWarned = false;
      logger.info('Watched log file is back', { name: state.file.name });
    }
    if (!stats.isFile()) {
      if (!state.notFileWarned) {
        state.notFileWarned = true;
        logger.warn('Watched log path is not a regular file; ignoring it', { name: state.file.name });
      }
      return [];
    }
    state.notFileWarned = false;

    const replaced = state.ino !== undefined && (stats.ino !== state.ino || stats.dev !== state.dev);
    if (replaced || stats.size < state.offset) {
      state.offset = 0;
      state.partial = '';
    }
    state.ino = stats.ino;
    state.dev = stats.dev;
    if (stats.size === state.offset) return [];

    let start = state.offset;
    let dropFirst = false;
    if (stats.size - start > MAX_READ_PER_POLL) {
      start = stats.size - MAX_READ_PER_POLL;
      state.partial = '';
      dropFirst = true;
    }

    const handle = await fsp.open(state.file.path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    let text: string;
    try {
      const length = stats.size - start;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      state.offset = start + bytesRead;
      text = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close().catch(() => undefined);
    }

    const pieces = (state.partial + text).split(NL);
    const last = pieces.pop() ?? '';
    state.partial = last.length > MAX_PARTIAL ? last.slice(-MAX_PARTIAL) : last;
    if (dropFirst) pieces.shift();

    const wantWarnings = state.file.level === 'warning';
    const matches: string[] = [];
    for (const piece of pieces) {
      const line = cleanLogLine(piece);
      if (line.trim() === '') continue;
      if (isErrorLine(line) || (wantWarnings && isWarningLine(line))) matches.push(line);
    }
    return matches;
  }

  /** At most maxAlertsPerMinute alerts per file; the rest are counted and summarised. */
  private rateLimit(state: FileState, matches: string[]): LogAlert | undefined {
    const now = this.now();
    state.sent = state.sent.filter((at) => now - at < WINDOW_MS);
    const allowed = state.sent.length < this.options.maxAlertsPerMinute;

    if (!allowed) {
      state.heldBack += matches.length;
      return undefined;
    }
    if (matches.length === 0 && state.heldBack === 0) return undefined;

    const lines = matches.slice(0, LINES_PER_ALERT).map((line) => clip(line, MAX_ALERT_LINE));
    const more = matches.length - lines.length + state.heldBack;
    state.heldBack = 0;
    state.sent.push(now);
    return { name: state.file.name, path: state.file.path, lines, more, message: alertMessage(state.file, lines, more) };
  }
}

export function alertMessage(file: WatchedLogFile, lines: readonly string[], more: number): string {
  const kind = file.level === 'warning' ? 'errors or warnings' : 'errors';
  const parts = [`Log ${file.name}: new ${kind}`];
  for (const line of lines) parts.push(line);
  if (more > 0) {
    parts.push(lines.length === 0 ? `${more} matching line${more === 1 ? '' : 's'} held back by the alert limit` : `and ${more} more`);
  }
  return parts.join(NL);
}
