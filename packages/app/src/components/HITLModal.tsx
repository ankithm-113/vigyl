import { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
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

/** "4:05" for 245 000 ms. Rounds up so it never shows 0:00 while still valid. */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes + ':' + String(seconds).padStart(2, '0');
}

/**
 * The approval gate for a destructive action.
 *
 * Differences from the guide's modal, each deliberate:
 * - It answers with the daemon's `approvalId`. The guide sent a fresh command
 *   with `approved: true`, which the daemon does not accept.
 * - It shows the command and every reason the daemon gave, not only a message.
 * - Approve is disabled once the approval has expired: the daemon would refuse
 *   it, and a button that silently fails is worse than one that says why.
 * - One decision per approval. After a tap both buttons lock, so a double tap
 *   cannot send two approvals.
 * - No "Face ID required" line. Biometric confirmation arrives on Days 17-18;
 *   promising it before then would be untrue.
 */
export function HITLModal({ approval, command, onApprove, onDeny, now = Date.now }: HITLModalProps) {
  const [clock, setClock] = useState(now);
  const [decided, setDecided] = useState(false);

  // A new approval is a new decision.
  useEffect(() => {
    setDecided(false);
    setClock(now());
  }, [approval.approvalId, now]);

  const expiresAt = approval.expiresAt;
  const expired = expiresAt !== undefined && clock >= expiresAt;

  // Tick once a second while a deadline is running, and stop at expiry.
  useEffect(() => {
    if (expiresAt === undefined || expired || decided) return;
    const timer = setInterval(() => setClock(now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt, expired, decided, now]);

  const decide = (choice: 'approve' | 'deny') => {
    if (decided) return;
    if (choice === 'approve' && expired) return;
    setDecided(true);
    if (choice === 'approve') onApprove(approval.approvalId);
    else onDeny(approval.approvalId);
  };

  const approveDisabled = decided || expired;

  return (
    // Android's back button must not dismiss a pending approval: the daemon
    // would keep waiting with no answer. The user decides explicitly.
    <Modal transparent animationType="fade" onRequestClose={() => undefined}>
      <View style={styles.overlay}>
        <View style={styles.modal} accessibilityViewIsModal>
          <Text style={styles.label}>APPROVAL REQUIRED</Text>
          <Text style={styles.command} accessibilityLabel={'Command: ' + command}>
            {'› ' + command}
          </Text>
          <Text style={styles.message}>{approval.message}</Text>

          {approval.reasons.length > 0 && (
            <View style={styles.reasons}>
              {approval.reasons.map((reason, index) => (
                <Text key={index} style={styles.reason}>
                  {'· ' + reason}
                </Text>
              ))}
            </View>
          )}

          {expiresAt !== undefined && (
            <Text style={[styles.expiry, expired && styles.expired]}>
              {expired ? 'This approval has expired.' : 'Expires in ' + formatRemaining(expiresAt - clock)}
            </Text>
          )}

          <View style={styles.buttons}>
            <Pressable
              style={[styles.button, styles.denyButton, decided && styles.buttonDisabled]}
              onPress={() => decide('deny')}
              disabled={decided}
              accessibilityRole="button"
              accessibilityLabel="Deny"
              accessibilityState={{ disabled: decided }}
            >
              <Text style={styles.denyText}>DENY</Text>
            </Pressable>
            <Pressable
              style={[styles.button, styles.approveButton, approveDisabled && styles.approveDisabled]}
              onPress={() => decide('approve')}
              disabled={approveDisabled}
              accessibilityRole="button"
              accessibilityLabel="Approve"
              accessibilityState={{ disabled: approveDisabled }}
            >
              <Text style={[styles.approveText, approveDisabled && styles.approveTextDisabled]}>APPROVE</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.85)',
    justifyContent: 'flex-end',
    padding: 16,
    paddingBottom: 40,
  },
  modal: {
    backgroundColor: '#0d0d0d',
    borderRadius: 20,
    padding: 24,
    borderWidth: 1,
    borderColor: '#2a2a2a',
  },
  label: {
    color: '#ffd24e',
    fontFamily: 'SpaceMono',
    fontSize: 11,
    letterSpacing: 2,
    marginBottom: 12,
  },
  command: {
    color: '#888',
    fontFamily: 'SpaceMono',
    fontSize: 12,
    marginBottom: 8,
  },
  message: {
    color: '#fff',
    fontFamily: 'SpaceMono',
    fontSize: 14,
    lineHeight: 22,
    marginBottom: 12,
  },
  reasons: { marginBottom: 12 },
  reason: { color: '#888', fontFamily: 'SpaceMono', fontSize: 11, lineHeight: 18 },
  expiry: { color: '#555', fontFamily: 'SpaceMono', fontSize: 10, marginBottom: 20 },
  expired: { color: '#ff4e4e' },
  buttons: { flexDirection: 'row', gap: 12 },
  button: {
    flex: 1,
    paddingVertical: 16,
    borderRadius: 12,
    alignItems: 'center',
  },
  buttonDisabled: { opacity: 0.4 },
  denyButton: {
    backgroundColor: '#1a1a1a',
    borderWidth: 1,
    borderColor: '#333',
  },
  approveButton: { backgroundColor: '#fff' },
  approveDisabled: { backgroundColor: '#1a1a1a' },
  denyText: { color: '#888', fontFamily: 'SpaceMono', fontSize: 13 },
  approveText: { color: '#000', fontFamily: 'SpaceMono-Bold', fontSize: 13 },
  approveTextDisabled: { color: '#444' },
});
