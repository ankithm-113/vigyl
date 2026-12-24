import type { DispatchOutcome } from './offlineQueue';

/**
 * How the offline queue learns that a command it sent has ENDED (part 2,
 * feature 67), from the command store the connection controller fills.
 *
 * - success: done.
 * - error, denied, gone from the store (server switched): failed.
 * - awaiting_approval: keep waiting. The approval was asked for after the
 *   command was sent, so it is fresh; the user answers it in the usual
 *   modal, with the biometric prompt for Approve. Nothing here decides it.
 *   Once its deadline (server clock) has passed, it counts as failed.
 *
 * The expiry check runs on every store change and on a timer. The timer is
 * not unref'd: the promise depends on it, and it is cleared when it settles.
 */

interface EntryLike {
  id: string;
  status: string;
  approval?: { expiresAt?: number };
}

interface StoreLike {
  getState(): { commands: readonly EntryLike[] };
  subscribe(listener: () => void): () => void;
}

export const EXPIRY_CHECK_MS = 5000;

export function waitForCommandEnd(
  store: StoreLike,
  entryId: string,
  options: { serverNow: () => number; checkMs?: number },
): Promise<DispatchOutcome> {
  return new Promise<DispatchOutcome>((resolve) => {
    let settled = false;
    let unsubscribe: () => void = () => undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    const finish = (outcome: DispatchOutcome): void => {
      if (settled) return;
      settled = true;
      unsubscribe();
      if (timer !== undefined) clearInterval(timer);
      resolve(outcome);
    };

    const check = (): void => {
      const entry = store.getState().commands.find(command => command.id === entryId);
      if (!entry) return finish('failed');
      switch (entry.status) {
        case 'success':
          return finish('done');
        case 'error':
        case 'denied':
          return finish('failed');
        case 'awaiting_approval': {
          const expiresAt = entry.approval?.expiresAt;
          if (expiresAt !== undefined && options.serverNow() >= expiresAt) finish('failed');
          return;
        }
        default:
          return;
      }
    };

    unsubscribe = store.subscribe(check);
    timer = setInterval(check, options.checkMs ?? EXPIRY_CHECK_MS);
    check();
  });
}
