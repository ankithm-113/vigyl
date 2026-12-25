import { create } from 'zustand';
import { waitingCount, type InboxItem } from '../lib/inboxProtocol';

/**
 * Part 3 feature 167: the last inbox the active server sent. Memory only: it
 * names pending approvals, so it is not written to storage. `waiting` feeds
 * the glance line (feature 166); null until an inbox has been read.
 */
export interface InboxState {
  workspaceId: string | null;
  items: InboxItem[];
  waiting: number | null;
  updatedAt: number | null;
  setItems(workspaceId: string, items: InboxItem[], at?: number): void;
  clear(): void;
}

export function createInboxStore() {
  return create<InboxState>()((set) => ({
    workspaceId: null,
    items: [],
    waiting: null,
    updatedAt: null,
    setItems: (workspaceId, items, at = Date.now()) => set({ workspaceId, items: [...items], waiting: waitingCount(items), updatedAt: at }),
    clear: () => set({ workspaceId: null, items: [], waiting: null, updatedAt: null }),
  }));
}

export const useInboxStore = createInboxStore();
