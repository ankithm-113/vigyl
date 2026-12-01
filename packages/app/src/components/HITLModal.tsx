import type { ApprovalMetadata } from '../stores/commandStore';

export interface HITLModalProps {
  /** The approval the daemon is waiting on, exactly as it arrived. */
  approval: ApprovalMetadata;
  /** The command text that triggered it, shown so the user knows what they are approving. */
  command: string;
  /** Called with the daemon's approvalId, never a client-made id. */
  onApprove: (approvalId: string) => void;
  onDeny: (approvalId: string) => void;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
}

// Placeholder with the final props, so HomeScreen can be built against it in
// parallel. The real modal replaces this body on Days 5-6.
export function HITLModal(_props: HITLModalProps): null {
  return null;
}
