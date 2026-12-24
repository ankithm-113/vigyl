import { create } from 'zustand';
import { MAX_ALERTS, isUrgent, type AlertItem } from '../lib/alertsProtocol';

/**
 * Recent alerts from the active server, newest first, at most 50.
 *
 * They belong to one server, like the paywall: switching workspace empties
 * the list. `banner` is the newest error or critical alert that arrived live
 * and was not dismissed; alerts fetched with /alerts on connect are history
 * and never raise it.
 */
export interface AlertState {
  workspaceId: string | null;
  alerts: AlertItem[];
  banner: AlertItem | null;
  /** Switch server. A different id empties the list and the banner. */
  setWorkspace(workspaceId: string | null): void;
  /** A live alert. Ignored unless it is for the current workspace. */
  add(workspaceId: string, alert: AlertItem): void;
  /** The /alerts reply, merged with what is already here. */
  merge(workspaceId: string, alerts: readonly AlertItem[]): void;
  dismissBanner(): void;
}

function combine(current: readonly AlertItem[], incoming: readonly AlertItem[]): AlertItem[] {
  const byId = new Map<string, AlertItem>();
  for (const alert of [...incoming, ...current]) if (!byId.has(alert.id)) byId.set(alert.id, { ...alert });
  return [...byId.values()]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, MAX_ALERTS);
}

export function createAlertStore() {
  return create<AlertState>()((set, get) => ({
    workspaceId: null,
    alerts: [],
    banner: null,

    setWorkspace: (workspaceId) => {
      if (workspaceId === get().workspaceId) return;
      set({ workspaceId, alerts: [], banner: null });
    },

    add: (workspaceId, alert) => {
      const state = get();
      if (workspaceId !== state.workspaceId) return;
      if (state.alerts.some(existing => existing.id === alert.id)) return;
      set({
        alerts: combine(state.alerts, [alert]),
        ...(isUrgent(alert.level) ? { banner: { ...alert } } : {}),
      });
    },

    merge: (workspaceId, alerts) => {
      const state = get();
      if (workspaceId !== state.workspaceId) return;
      set({ alerts: combine(state.alerts, alerts) });
    },

    dismissBanner: () => set({ banner: null }),
  }));
}

export const useAlertStore = createAlertStore();
