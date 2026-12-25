/**
 * Progress of long MCP tool calls (part 3, feature 122).
 *
 * The Tasks extension (durable task ids, `tasks/get`) exists only for the
 * stateless 2026-07-28 revision, which the SDK cannot speak yet
 * (docs/MCP-SPEC-STATUS.md). What every revision has is
 * `notifications/progress` on a request that carries a progress token. So a
 * deploy or a backup that reports progress shows it in the app, and the calls
 * still running are kept here so a phone that reconnects sees them in the
 * first agent_state it receives. A call whose connection breaks is not
 * resumed: there is no task id to resume it with.
 */

/** One running call, as the app is shown it. Never the arguments: they can hold secrets. */
export interface McpProgressEntry {
  /** Local id, only to tell two calls of one tool apart. */
  id: string;
  tool: string;
  server: string;
  startedAt: string;
  /** What the server last reported; absent until it reports. */
  progress?: number;
  total?: number;
  /** The server's own message, cleaned and capped. */
  message?: string;
}

/** The SDK's progress callback argument. */
export interface ProgressNotice {
  progress: number;
  total?: number;
  message?: string;
}

/** Calls listed at once, at most: the oldest beyond this are not shown. */
export const MAX_PROGRESS_ENTRIES = 20;
/** Longest progress message kept. */
export const MAX_PROGRESS_MESSAGE = 160;

/** Printable, one line, capped: a server's text goes to a phone screen. */
export function cleanProgressMessage(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    out += code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029 ? ' ' : ch;
  }
  out = out.split(' ').filter((w) => w !== '').join(' ');
  if (out === '') return undefined;
  return out.length > MAX_PROGRESS_MESSAGE ? out.slice(0, MAX_PROGRESS_MESSAGE - 1) + '…' : out;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export interface ProgressHandle {
  update(notice: ProgressNotice): void;
  end(): void;
}

/** The running calls, and a listener told on every change. */
export class McpProgressBoard {
  private readonly running = new Map<string, McpProgressEntry>();
  private next = 0;

  constructor(
    private readonly onChange: (entries: readonly McpProgressEntry[]) => void = () => undefined,
    private readonly now: () => number = Date.now,
  ) {}

  list(): McpProgressEntry[] {
    return [...this.running.values()].slice(-MAX_PROGRESS_ENTRIES).map((entry) => ({ ...entry }));
  }

  begin(tool: string, server: string): ProgressHandle {
    this.next += 1;
    const id = 'call-' + this.next;
    this.running.set(id, { id, tool, server, startedAt: new Date(this.now()).toISOString() });
    this.publish();
    let ended = false;
    return {
      update: (notice) => {
        const entry = this.running.get(id);
        if (ended || entry === undefined) return;
        const progress = finiteNumber(notice?.progress);
        if (progress === undefined) return;
        const total = finiteNumber(notice.total);
        const message = cleanProgressMessage(notice.message);
        const updated: McpProgressEntry = { id, tool, server, startedAt: entry.startedAt, progress };
        if (total !== undefined) updated.total = total;
        if (message !== undefined) updated.message = message;
        this.running.set(id, updated);
        this.publish();
      },
      end: () => {
        if (ended) return;
        ended = true;
        if (this.running.delete(id)) this.publish();
      },
    };
  }

  private publish(): void {
    try {
      this.onChange(this.list());
    } catch {
      // A listener that throws must not break the call being reported.
    }
  }
}
