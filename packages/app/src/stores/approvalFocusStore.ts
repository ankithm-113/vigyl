import { create } from 'zustand';

/**
 * Which approval a notification action asked to bring up (Month 14, Wear OS).
 *
 * `confirm` means the user chose "Approve on phone": HomeScreen shows that
 * approval and starts the biometric prompt for it at once. It is a request to
 * ASK, never a decision: Approve still happens only after the device confirms,
 * through the same HITLModal and gate as a tap on Approve.
 *
 * Taken once: the modal clears it when it acts on it, so a later approval is
 * never auto-prompted by an old notification.
 */
export interface ApprovalFocusState {
  approvalId: string | null;
  confirm: boolean;
  focus(approvalId: string, confirm: boolean): void;
  /** Clear it if it is still this approval's. */
  take(approvalId: string): void;
  clear(): void;
}

export function createApprovalFocusStore() {
  return create<ApprovalFocusState>()((set, get) => ({
    approvalId: null,
    confirm: false,
    focus: (approvalId, confirm) => set({ approvalId, confirm: confirm === true }),
    take: (approvalId) => {
      if (get().approvalId === approvalId) set({ approvalId: null, confirm: false });
    },
    clear: () => set({ approvalId: null, confirm: false }),
  }));
}

export const useApprovalFocusStore = createApprovalFocusStore();
