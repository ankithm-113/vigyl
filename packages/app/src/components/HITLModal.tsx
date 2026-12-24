import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { requireBiometric } from '../hooks/useBiometric';
import { GATE_MESSAGES, promptFor, type GateResult } from '../lib/biometricGate';
import type { ApprovalMetadata } from '../stores/commandStore';

export interface HITLModalProps {
  /** The approval the daemon is waiting on, exactly as it arrived. */
  approval: ApprovalMetadata;
  /** What the user typed. Context only: what will run is `approval.command`. */
  request: string;
  /**
   * Called with the daemon's approvalId, never a client-made id. Return false
   * when the decision was not accepted (not sent): the buttons unlock again.
   */
  onApprove: (approvalId: string) => boolean | void;
  onDeny: (approvalId: string) => boolean | void;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
  confirm?: (promptMessage: string) => Promise<GateResult>;
  /**
   * "Approve on phone" from a notification (Month 14, Wear OS): start the
   * device confirmation as soon as this approval is shown. Exactly what a tap
   * on Approve does, once; the approval is sent only if the device confirms.
   */
  confirmOnOpen?: boolean;
  /** Called when confirmOnOpen has been acted on, so it is not repeated. */
  onConfirmOnOpen?: () => void;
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
 * - It shows **what will run**: the daemon's exact command, or the tool and
 *   its arguments. Vigyl turns plain English into commands, so the user's
 *   request alone is not what they are approving (found in review).
 * - It answers with the daemon's `approvalId`. The guide sent a fresh command
 *   with `approved: true`, which the daemon does not accept.
 * - Expiry is checked at the moment of the tap, not only on the once-a-second
 *   tick, and Approve is disabled once expired. The daemon checks again.
 * - One decision per approval, enforced synchronously: two taps handled
 *   before the next render still send one decision.
 * - Not dismissable without a decision; only Approve requires confirmation.
 */
export function HITLModal({ approval, request, onApprove, onDeny, now = Date.now, confirm = requireBiometric, confirmOnOpen = false, onConfirmOnOpen }: HITLModalProps) {
  const [clock, setClock] = useState(now);
  const [decided, setDecided] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [gateMessage, setGateMessage] = useState<string | null>(null);
  // The synchronous lock. React state alone is not enough: a second tap can be
  // handled before the re-render that disables the buttons.
  const decidedFor = useRef<string | null>(null);
  // A unique attempt token lets Deny, replacement and unmount invalidate an
  // in-flight prompt, even if another attempt starts before it returns.
  const pendingConfirmation = useRef<symbol | null>(null);

  // A new approval is a new decision. Deliberately keyed on the approvalId
  // only: a different clock function must not reset a recorded decision.
  useLayoutEffect(() => {
    setConfirming(false);
    setGateMessage(null);
    if (decidedFor.current !== approval.approvalId) {
      setDecided(false);
      setClock(now());
    }
    return () => { pendingConfirmation.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approval.approvalId]);

  const expiresAt = approval.expiresAt;
  const expired = expiresAt !== undefined && clock >= expiresAt;

  // Tick once a second while a deadline is running, and stop at expiry.
  useEffect(() => {
    if (expiresAt === undefined || expired || decided) return;
    const timer = setInterval(() => setClock(now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt, expired, decided, now]);

  const decide = (choice: 'approve' | 'deny') => {
    if (decidedFor.current === approval.approvalId) return;
    decidedFor.current = approval.approvalId;
    setDecided(true);
    const accepted = choice === 'approve' ? onApprove(approval.approvalId) : onDeny(approval.approvalId);
    if (accepted === false) {
      // Not sent: lift the lock so the user can try again.
      decidedFor.current = null;
      setDecided(false);
    }
  };

  const handleApprove = async () => {
    if (decidedFor.current === approval.approvalId || pendingConfirmation.current !== null) return;
    // The countdown is display state; this is the check that counts.
    const at = now();
    if (expiresAt !== undefined && at >= expiresAt) {
      setClock(at);
      return;
    }
    const attempt = Symbol();
    pendingConfirmation.current = attempt;
    setConfirming(true);
    setGateMessage(null);
    let result: GateResult;
    try {
      result = await confirm(promptFor(approval.command, request));
    } catch {
      result = { ok: false, reason: 'failed', message: GATE_MESSAGES.failed };
    }
    if (pendingConfirmation.current !== attempt) return;
    pendingConfirmation.current = null;
    setConfirming(false);
    if (!result.ok) {
      setGateMessage(result.message);
      return;
    }
    const confirmedAt = now();
    if (expiresAt !== undefined && confirmedAt >= expiresAt) {
      setClock(confirmedAt);
      setGateMessage('This approval expired while you were confirming.');
      return;
    }
    decide('approve');
  };

  // Once per approval: the prompt opens, and the user still has to pass it.
  const autoPrompted = useRef<string | null>(null);
  useEffect(() => {
    if (!confirmOnOpen || autoPrompted.current === approval.approvalId) return;
    autoPrompted.current = approval.approvalId;
    onConfirmOnOpen?.();
    void handleApprove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approval.approvalId, confirmOnOpen]);

  const handleDeny = () => {
    pendingConfirmation.current = null;
    setConfirming(false);
    decide('deny');
  };

  const approveDisabled = decided || expired || confirming;

  return (
    // Android's back button must not dismiss a pending approval: the daemon
    // would keep waiting with no answer. The user decides explicitly.
    <Modal transparent animationType="fade" onRequestClose={() => undefined}>
      <View style={styles.overlay}>
        <View style={styles.modal} accessibilityViewIsModal>
          <Text style={styles.label}>APPROVAL REQUIRED</Text>

          <ScrollView style={styles.details} contentContainerStyle={styles.detailsContent}>
            {approval.onCall && (
              <Text style={styles.message}>You are on call. Requested by {approval.requestedBy}.</Text>
            )}
            <Text style={styles.caption}>WILL RUN</Text>
            {approval.command ? (
              <Text style={styles.command} accessibilityLabel={'Will run: ' + approval.command} selectable>
                {approval.command}
              </Text>
            ) : (
              <Text style={styles.unknown}>
                The server did not say exactly what will run. Deny unless you are sure.
              </Text>
            )}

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

            {!approval.onCall && (
              <Text style={styles.request} accessibilityLabel={'You asked: ' + request}>
                {'you asked › ' + request}
              </Text>
            )}
          </ScrollView>

          {expiresAt !== undefined && (
            <Text
              style={[styles.expiry, expired && styles.expired]}
              accessibilityLiveRegion="polite"
            >
              {expired ? 'This approval has expired.' : 'Expires in ' + formatRemaining(expiresAt - clock)}
            </Text>
          )}

          {gateMessage !== null && (
            <Text style={[styles.expiry, styles.expired]} accessibilityLiveRegion="polite">
              {gateMessage}
            </Text>
          )}

          <View style={styles.buttons}>
            <Pressable
              style={[styles.button, styles.denyButton, decided && styles.buttonDisabled]}
              onPress={handleDeny}
              disabled={decided}
              accessibilityRole="button"
              accessibilityLabel="Deny"
              accessibilityState={{ disabled: decided }}
            >
              <Text style={styles.denyText}>DENY</Text>
            </Pressable>
            <Pressable
              style={[styles.button, styles.approveButton, approveDisabled && styles.approveDisabled]}
              onPress={() => { void handleApprove(); }}
              disabled={approveDisabled}
              accessibilityRole="button"
              accessibilityLabel="Approve"
              accessibilityState={{ disabled: approveDisabled }}
            >
              <Text style={[styles.approveText, approveDisabled && styles.approveTextDisabled]}>{confirming ? 'CONFIRMING...' : 'APPROVE'}</Text>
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
    // Long commands, many reasons or large accessibility fonts scroll inside
    // the details instead of pushing the buttons off the screen.
    maxHeight: '90%',
  },
  label: {
    color: '#ffd24e',
    fontFamily: 'SpaceMono',
    fontSize: 11,
    letterSpacing: 2,
    marginBottom: 12,
  },
  details: { flexGrow: 0, marginBottom: 12 },
  detailsContent: { paddingBottom: 4 },
  caption: { color: '#888', fontFamily: 'SpaceMono', fontSize: 10, letterSpacing: 2, marginBottom: 6 },
  command: {
    color: '#fff',
    fontFamily: 'SpaceMono',
    fontSize: 13,
    lineHeight: 20,
    backgroundColor: '#000',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2a2a2a',
    padding: 10,
    marginBottom: 12,
  },
  unknown: { color: '#ff4e4e', fontFamily: 'SpaceMono', fontSize: 12, lineHeight: 18, marginBottom: 12 },
  message: {
    color: '#ccc',
    fontFamily: 'SpaceMono',
    fontSize: 13,
    lineHeight: 20,
    marginBottom: 12,
  },
  reasons: { marginBottom: 12 },
  reason: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11, lineHeight: 18 },
  request: { color: '#888', fontFamily: 'SpaceMono', fontSize: 11 },
  // #aaa on #0d0d0d is about 8:1; the guide-style #555 was about 2.6:1, too
  // faint for a deadline.
  expiry: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 11, marginBottom: 16 },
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
  denyText: { color: '#aaa', fontFamily: 'SpaceMono', fontSize: 13 },
  approveText: { color: '#000', fontFamily: 'SpaceMono-Bold', fontSize: 13 },
  approveTextDisabled: { color: '#555' },
});
