import { create } from 'zustand';
import { openIncidents, type IncidentSummary, type TimelineItem } from '../lib/incidentMode';

/**
 * Open incidents on the active server (part 2, feature 72), read with
 * `/incident list`, and the timeline of the one incident mode shows. Cleared
 * when the server changes: another server's incidents are not these.
 */
export interface IncidentState {
  workspaceId: string | null;
  open: IncidentSummary[];
  timelines: Record<string, TimelineItem[]>;
  setWorkspace(id: string | null): void;
  setIncidents(workspaceId: string, list: readonly IncidentSummary[]): void;
  setTimeline(workspaceId: string, incidentId: string, items: readonly TimelineItem[]): void;
}

export function createIncidentStore() {
  return create<IncidentState>()((set, get) => ({
    workspaceId: null,
    open: [],
    timelines: {},
    setWorkspace: (id) => {
      if (id === get().workspaceId) return;
      set({ workspaceId: id, open: [], timelines: {} });
    },
    setIncidents: (workspaceId, list) => {
      if (workspaceId !== get().workspaceId) return;
      const open = openIncidents(list);
      const keep = new Set(open.map(incident => incident.id));
      const timelines: Record<string, TimelineItem[]> = {};
      for (const [id, items] of Object.entries(get().timelines)) if (keep.has(id)) timelines[id] = items;
      set({ open, timelines });
    },
    setTimeline: (workspaceId, incidentId, items) => {
      if (workspaceId !== get().workspaceId) return;
      set({ timelines: { ...get().timelines, [incidentId]: items.slice() } });
    },
  }));
}

export const useIncidentStore = createIncidentStore();
