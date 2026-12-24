import type { KeyValueStore } from './storage';

/**
 * The offline queue (part 2, feature 67).
 *
 * A command typed with no connection is kept here, marked pending, and sent
 * in order when the connection is back. The rules, each enforced here:
 *
 * - At most MAX_QUEUED per server. A full queue refuses; it never drops the
 *   oldest on its own.
 * - It holds command text only, never an approval. Approving needs the live,
 *   authenticated connection and the biometric prompt, so a decision typed
 *   offline ("approve", "/incident approve <id>", "/grant deny <id>") is
 *   refused instead of queued.
 * - A queued command that turns out to need approval waits for a fresh one,
 *   asked for after it was sent, through the normal path. The queue waits for
 *   that decision before sending the next.
 * - A command older than STALE_MS asks "still send?" first.
 * - Sent at most once: an item leaves the queue before it is sent. One that
 *   could not be handed to the socket at all goes back to the front.
 * - A failure, a denial or an expired approval stops the queue: the rest may
 *   depend on it. The user sends the rest or clears them.
 *
 * Pure apart from the storage it is given, so it runs under node:test.
 */

export const MAX_QUEUED = 20;
export const STALE_MS = 30 * 60 * 1000;
export const MAX_QUEUED_TEXT = 1000;
export const QUEUE_KEY = 'vigyl.queue.v1';

export interface QueuedCommand {
  id: string;
  workspaceId: string;
  text: string;
  queuedAt: number;
}

export type EnqueueRefusal = 'empty' | 'too_long' | 'full' | 'approval';

export type EnqueueResult = { ok: true; item: QueuedCommand } | { ok: false; reason: EnqueueRefusal; message: string };

export const REFUSALS: Record<EnqueueRefusal, string> = {
  empty: 'Nothing to queue.',
  too_long: 'Too long to keep offline (' + MAX_QUEUED_TEXT + ' characters at most).',
  full: 'The offline queue is full (' + MAX_QUEUED + ' commands). Send or clear some first.',
  approval: 'Approvals cannot be queued. Approve or deny when you are back online, with your fingerprint or passcode.',
};

const DECISION_WORDS = new Set(['approve', 'approved', 'deny', 'denied', 'confirm', 'reject', 'yes', 'no', 'y', 'n', 'ok']);

/**
 * True for text that reads as a decision on an approval: "approve", "/deny",
 * "yes", or any slash command whose second word decides something
 * ("/incident approve <id>", "/grant deny <id>").
 */
export function isApprovalText(text: string): boolean {
  const words = text.trim().toLowerCase().split(' ').filter(Boolean);
  const first = words[0] ?? '';
  if (DECISION_WORDS.has(first.replace(new RegExp('^/'), '').replace(new RegExp('[.!]+$'), ''))) return true;
  return first.startsWith('/') && words.length > 1 && DECISION_WORDS.has(words[1] ?? '');
}

const ID = new RegExp('^[A-Za-z0-9_.:-]{1,64}$');

function clean(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || (code >= 127 && code < 160)) return false;
  }
  return true;
}

function isItem(value: unknown): value is QueuedCommand {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const v = value as Record<string, unknown>;
  return keys.length === 4 && typeof v.id === 'string' && ID.test(v.id) &&
    typeof v.workspaceId === 'string' && ID.test(v.workspaceId) &&
    typeof v.text === 'string' && v.text.trim() !== '' && v.text.length <= MAX_QUEUED_TEXT && clean(v.text) &&
    !isApprovalText(v.text) &&
    typeof v.queuedAt === 'number' && Number.isFinite(v.queuedAt) && v.queuedAt >= 0;
}

/** The stored record, item by item: a bad item is dropped, the rest kept in order. */
export function parseQueue(raw: string | null | undefined): QueuedCommand[] {
  if (typeof raw !== 'string' || raw.length > 200_000) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof value !== 'object' || value === null || (value as { v?: unknown }).v !== 1) return [];
  const items = (value as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const out: QueuedCommand[] = [];
  const perWorkspace = new Map<string, number>();
  const seen = new Set<string>();
  for (const item of items) {
    if (!isItem(item) || seen.has(item.id)) continue;
    const count = perWorkspace.get(item.workspaceId) ?? 0;
    if (count >= MAX_QUEUED) continue;
    perWorkspace.set(item.workspaceId, count + 1);
    seen.add(item.id);
    out.push({ id: item.id, workspaceId: item.workspaceId, text: item.text, queuedAt: item.queuedAt });
  }
  return out;
}

export function serializeQueue(items: readonly QueuedCommand[]): string {
  return JSON.stringify({
    v: 1,
    items: items.map(item => ({ id: item.id, workspaceId: item.workspaceId, text: item.text, queuedAt: item.queuedAt })),
  });
}

/** How one sent item ended. */
export type DispatchOutcome =
  /** Finished (success). */
  | 'done'
  /** Failed, denied, or its approval expired: stop here. */
  | 'failed'
  /** Never reached the socket (the connection dropped first): it goes back. */
  | 'not_sent';

export interface FlushDeps {
  /** True only while the authenticated connection is up. */
  connected(): boolean;
  /**
   * Send one queued command and resolve when it has ENDED. A result that
   * needs approval resolves only once the user has decided it through the
   * normal approval path (biometric for Approve) and the command finished.
   */
  dispatch(item: QueuedCommand): Promise<DispatchOutcome>;
  /** "Still send?" for an item older than STALE_MS. True sends it, false drops it. */
  confirmStale(item: QueuedCommand, ageMs: number): Promise<boolean>;
}

export type FlushResult = { sent: number; stopped: 'empty' | 'offline' | 'failed' | 'not_sent' | 'paused' };

export interface OfflineQueueOptions {
  storage?: Pick<KeyValueStore, 'getItemAsync' | 'setItemAsync'>;
  now?: () => number;
  makeId: () => string;
  onChange?: (items: readonly QueuedCommand[], paused: ReadonlySet<string>) => void;
}

export function createOfflineQueue(options: OfflineQueueOptions) {
  const now = options.now ?? Date.now;
  let items: QueuedCommand[] = [];
  /** Servers whose queue stopped after a failure, until the user resumes. */
  const paused = new Set<string>();
  const flushing = new Map<string, Promise<FlushResult>>();
  let writes: Promise<unknown> = Promise.resolve();

  function changed(): void {
    options.onChange?.(items.slice(), new Set(paused));
  }

  function persist(): Promise<void> {
    const snapshot = serializeQueue(items);
    const write = writes.then(() => options.storage?.setItemAsync(QUEUE_KEY, snapshot)).catch(() => undefined);
    writes = write;
    return write.then(() => undefined);
  }

  function forWorkspace(workspaceId: string): QueuedCommand[] {
    return items.filter(item => item.workspaceId === workspaceId);
  }

  async function runFlush(workspaceId: string, deps: FlushDeps): Promise<FlushResult> {
    let sent = 0;
    for (;;) {
      if (paused.has(workspaceId)) return { sent, stopped: 'paused' };
      const next = forWorkspace(workspaceId)[0];
      if (!next) return { sent, stopped: 'empty' };
      if (!deps.connected()) return { sent, stopped: 'offline' };
      const age = now() - next.queuedAt;
      if (age > STALE_MS) {
        let send = false;
        try {
          send = await deps.confirmStale(next, age);
        } catch {
          send = false;
        }
        // Removed while the question was open (the user cleared it): move on.
        if (!items.some(item => item.id === next.id)) continue;
        if (!send) {
          items = items.filter(item => item.id !== next.id);
          changed();
          await persist();
          continue;
        }
        if (!deps.connected()) return { sent, stopped: 'offline' };
      }
      // Out of the queue before it is sent: at most once.
      items = items.filter(item => item.id !== next.id);
      changed();
      await persist();
      let outcome: DispatchOutcome;
      try {
        outcome = await deps.dispatch(next);
      } catch {
        outcome = 'not_sent';
      }
      if (outcome === 'not_sent') {
        items = [next, ...items];
        changed();
        await persist();
        return { sent, stopped: 'not_sent' };
      }
      sent++;
      if (outcome === 'failed') {
        if (forWorkspace(workspaceId).length > 0) paused.add(workspaceId);
        changed();
        return { sent, stopped: 'failed' };
      }
    }
  }

  return {
    async load(): Promise<void> {
      let raw: string | null = null;
      try {
        raw = (await options.storage?.getItemAsync(QUEUE_KEY)) ?? null;
      } catch {
        raw = null;
      }
      const loaded = parseQueue(raw);
      // Anything queued before the read finished stays, after what was saved.
      const known = new Set(loaded.map(item => item.id));
      items = [...loaded, ...items.filter(item => !known.has(item.id))];
      changed();
    },

    items(workspaceId?: string): QueuedCommand[] {
      return workspaceId === undefined ? items.slice() : forWorkspace(workspaceId);
    },

    isPaused(workspaceId: string): boolean {
      return paused.has(workspaceId);
    },

    enqueue(workspaceId: string, text: string): EnqueueResult {
      const trimmed = typeof text === 'string' ? text.trim() : '';
      if (trimmed === '' || !clean(trimmed)) return { ok: false, reason: 'empty', message: REFUSALS.empty };
      if (trimmed.length > MAX_QUEUED_TEXT) return { ok: false, reason: 'too_long', message: REFUSALS.too_long };
      if (isApprovalText(trimmed)) return { ok: false, reason: 'approval', message: REFUSALS.approval };
      if (forWorkspace(workspaceId).length >= MAX_QUEUED) return { ok: false, reason: 'full', message: REFUSALS.full };
      const item: QueuedCommand = { id: options.makeId(), workspaceId, text: trimmed, queuedAt: now() };
      if (!ID.test(item.id) || !ID.test(workspaceId)) return { ok: false, reason: 'empty', message: REFUSALS.empty };
      items = [...items, item];
      changed();
      void persist();
      return { ok: true, item };
    },

    remove(id: string): void {
      const before = items.length;
      items = items.filter(item => item.id !== id);
      if (items.length === before) return;
      for (const workspaceId of [...paused]) if (forWorkspace(workspaceId).length === 0) paused.delete(workspaceId);
      changed();
      void persist();
    },

    clear(workspaceId: string): void {
      items = items.filter(item => item.workspaceId !== workspaceId);
      paused.delete(workspaceId);
      changed();
      void persist();
    },

    /** Lift a stop after a failure; the next flush sends the rest. */
    resume(workspaceId: string): void {
      if (paused.delete(workspaceId)) changed();
    },

    /** Send this server's queue in order. One flush at a time per server. */
    flush(workspaceId: string, deps: FlushDeps): Promise<FlushResult> {
      const running = flushing.get(workspaceId);
      if (running) return running;
      const result = runFlush(workspaceId, deps).finally(() => flushing.delete(workspaceId));
      flushing.set(workspaceId, result);
      return result;
    },

    isFlushing(workspaceId: string): boolean {
      return flushing.has(workspaceId);
    },

    /** Resolves when every write so far has finished (tests, and before the app is backgrounded). */
    settled(): Promise<void> {
      return writes.then(() => undefined);
    },
  };
}

export type OfflineQueue = ReturnType<typeof createOfflineQueue>;

/** "12 min" / "2 h" for the pending chip and the staleness question. */
export function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + ' min ago';
  const hours = Math.floor(minutes / 60);
  return hours + (hours === 1 ? ' hour ago' : ' hours ago');
}
