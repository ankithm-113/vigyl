import { create } from 'zustand';
import type { KeyValueStore } from '../lib/storage';
import { createOfflineQueue, type QueuedCommand } from '../lib/offlineQueue';

/**
 * The offline queue for the screens (part 2, feature 67): what is pending,
 * which servers stopped after a failure, and the open "still send?" question.
 * The queue itself (lib/offlineQueue.ts) owns the rules; this mirrors it.
 */
export interface StaleQuestion {
  item: QueuedCommand;
  ageMs: number;
}

export interface QueueState {
  items: QueuedCommand[];
  paused: string[];
  stale: StaleQuestion | null;
  /** A refusal to show under the command bar ("Approvals cannot be queued..."). */
  notice: string | null;
  setNotice(notice: string | null): void;
  /** Ask "still send?"; resolves with the answer. A newer question answers an older one with no. */
  ask(item: QueuedCommand, ageMs: number): Promise<boolean>;
  answer(send: boolean): void;
}

type Storage = Pick<KeyValueStore, 'getItemAsync' | 'setItemAsync'>;

let configuredStorage: Storage | undefined;
let sequence = 0;

export function configureQueueStorage(storage: Storage): void {
  configuredStorage = storage;
}

let pendingAnswer: ((send: boolean) => void) | null = null;

export const useQueueStore = create<QueueState>()((set) => ({
  items: [],
  paused: [],
  stale: null,
  notice: null,
  setNotice: (notice) => set({ notice }),
  ask: (item, ageMs) => new Promise<boolean>((resolve) => {
    pendingAnswer?.(false);
    pendingAnswer = resolve;
    set({ stale: { item, ageMs } });
  }),
  answer: (send) => {
    const resolve = pendingAnswer;
    pendingAnswer = null;
    set({ stale: null });
    resolve?.(send === true);
  },
}));

export const offlineQueue = createOfflineQueue({
  // Looked up on each use: bindings.ts configures it after this module loads.
  storage: {
    getItemAsync: (key) => configuredStorage ? configuredStorage.getItemAsync(key) : Promise.resolve(null),
    setItemAsync: (key, value) => configuredStorage ? configuredStorage.setItemAsync(key, value) : Promise.resolve(),
  },
  makeId: () => 'q-' + Date.now().toString(36) + '-' + (++sequence).toString(36),
  onChange: (items, paused) => useQueueStore.setState({ items: items.slice(), paused: [...paused] }),
});
