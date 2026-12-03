import { create } from 'zustand';
import type { BillingStatus } from '../lib/billing';

/**
 * The soft paywall (Month 4 Days 19-21). A `billing_limit` from the daemon
 * puts its status here, tagged with the workspace it came from; HomeScreen
 * shows the paywall while it is set and not dismissed.
 *
 * It belongs to one server: a different server may have a different plan, so
 * switching workspace clears it (the controller calls `clear` whenever the
 * connection is torn down for another workspace). Dismissing hides it until
 * the next refusal.
 */
export interface PaywallState {
  status: BillingStatus | null;
  workspaceId: string | null;
  dismissed: boolean;
  /** A refusal arrived from this workspace: show it again even if dismissed before. */
  show(status: BillingStatus, workspaceId: string): void;
  dismiss(): void;
  /** Forget everything (workspace switch). */
  clear(): void;
  /** Clear only if it belongs to another workspace than this one. */
  keepOnly(workspaceId: string | null): void;
}

export function createPaywallStore() {
  return create<PaywallState>()((set, get) => ({
    status: null,
    workspaceId: null,
    dismissed: false,
    show: (status, workspaceId) => set({ status, workspaceId, dismissed: false }),
    dismiss: () => set({ dismissed: true }),
    clear: () => set({ status: null, workspaceId: null, dismissed: false }),
    keepOnly: (workspaceId) => {
      if (get().workspaceId !== null && get().workspaceId !== workspaceId) set({ status: null, workspaceId: null, dismissed: false });
    },
  }));
}

export const usePaywallStore = createPaywallStore();

/** Whether HomeScreen should show the paywall now. */
export function paywallVisible(state: Pick<PaywallState, 'status' | 'dismissed'>): boolean {
  return state.status !== null && !state.dismissed;
}
