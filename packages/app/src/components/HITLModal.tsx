import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { requireBiometric } from '../hooks/useBiometric';
import { GATE_MESSAGES, promptFor, type GateResult } from '../lib/biometricGate';
import { CODE_MISSING, asksForCode, codeInput, codeRequired, isTotpCode, stepUpHint, TOTP_LENGTH } from '../lib/stepUp';
import { isPurchaseApproval, parsePurchase } from '../lib/purchaseCard';
import type { ApprovalMetadata } from '../stores/commandStore';

export interface HITLModalProps {
  /** The approval the daemon is waiting on, exactly as it arrived. */
  approval: ApprovalMetadata;
  /** What the user typed. Context only: what will run is `approval.command`. */
  request: string;
  /**
   * Called with the daemon's approvalId, never a client-made id. Return false
   * when the decision was not accepted (not sent): the buttons unlock again.
   * `evidence.totp` (part 3, 139) is passed only for a step-up approval, only
   * after the device check passed, and is cleared from the card before this call.
   */
  onApprove: (approvalId: string, evidence?: { totp: string }) => boolean | void;
  onDeny: (approvalId: string) => boolean | void;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
  confirm?: (promptMessage: string) => Promise<GateResult>;
  /**
   * "Approve on phone" from a notification (Month 14, Wear OS): start the
   * device confirmation as soon as this approval is shown. Exactly what a tap
   * on Approve does, once; the approval is sent only if the device confirms.
   * Ignored for a purchase (part 3, 179): that is approved on its card only.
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
 * - Part 3 (139): a step-up approval asks for the authenticator code. It is
 *   read only after the device check passed, sent once, and cleared at once;
 *   it is never stored. A refusal (wrong or used code) comes back as `notice`.
 * - Part 3 (179): a purchase shows item, amount, payee, reason and incident,
 *   always in the destructive style, and never starts from a notification.
 */
export function HITLModal({ approval, request, onApprove, onDeny, now = Date.now, confirm = requireBiometric, confirmOnOpen = false, onConfirmOnOpen }: HITLModalProps) {
  const [clock, setClock] = useState(now);
  const [decided, setDecided] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [gateMessage, setGateMessage] = useState<string | null>(null);
  // Part 3 (139): the step-up code. Card state only; the ref is what is read
  // at send time, so a re-render cannot send a stale or a cleared value.
  const [code, setCode] = useState('');
  const codeRef = useRef('');
  const setCodeValue = (value: string) => {
    codeRef.current = value;
    setCode(value);
  };
  const stepUp = approval.stepUp;
  const purchase = isPurchaseApproval(approval);
  const details = purchase ? parsePurchase(approval) : null;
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
    setCodeValue('');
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

  const decide = (choice: 'approve' | 'deny', totp?: string) => {
    if (decidedFor.current === approval.approvalId) return;
    decidedFor.current = approval.approvalId;
    setDecided(true);
    const accepted = choice === 'approve'
      ? (totp === undefined ? onApprove(approval.approvalId) : onApprove(approval.approvalId, { totp }))
      : onDeny(approval.approvalId);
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
    // A code that is required, or started, must be complete before the prompt.
    if (asksForCode(stepUp) && (codeRequired(stepUp) || codeRef.current !== '') && !isTotpCode(codeRef.current)) {
      setGateMessage(CODE_MISSING);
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
    // Only now, behind the device check: take the code and clear it before it goes.
    const typed = codeRef.current;
    const totp = asksForCode(stepUp) && isTotpCode(typed) ? typed : undefined;
    setCodeValue('');
    if (codeRequired(stepUp) && totp === undefined) {
      setGateMessage(CODE_MISSING);
      return;
    }
    decide('approve', totp);
  };

  // Once per approval: the prompt opens, and the user still has to pass it.
  const autoPrompted = useRef<string | null>(null);
  useEffect(() => {
    if (!confirmOnOpen || autoPrompted.current === approval.approvalId) return;
    autoPrompted.current = approval.approvalId;
    onConfirmOnOpen?.();
    // A purchase is shown, never confirmed from outside its card.
    if (purchase) return;
    void handleApprove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approval.approvalId, confirmOnOpen]);

  const handleDeny = () => {
    pendingConfirmation.current = null;
    setConfirming(false);
    setCodeValue('');
    decide('deny');
  };

  const approveDisabled = decided || expired || confirming;

  return (
    // Android's back button must not dismiss a pending approval: the daemon
    // would keep waiting with no answer. The user decides explicitly.
    <Modal transparent animationType="fade" onRequestClose={() => undefined}>
      <View style={styles.overlay}>
        <View style={[styles.modal, purchase && styles.destructiveModal]} accessibilityViewIsModal testID={purchase ? 'purchase-card' : undefined}>
          <Text style={[styles.label, purchase && styles.destructiveLabel]}>{purchase ? 'PURCHASE: SPENDS MONEY' : 'APPROVAL REQUIRED'}</Text>

          <ScrollView style={styles.details} contentContainerStyle={styles.detailsContent}>
            {approval.onCall && (
              <Text style={styles.message}>You are on call. Requested by {approval.requestedBy}.</Text>
            )}
            {purchase && (details ? (
              <View style={styles.purchase} accessibilityLabel={'Purchase: ' + details.amount + ' to ' + details.payee + ' for ' + details.item}>
                <Field label="ITEM" value={details.item} />
                <Field label="AMOUNT" value={details.amount} strong />
                <Field label="PAYEE" value={details.payee} />
                <Field label="REASON" value={details.reason} />
                <Field label="INCIDENT" value={details.incident ?? 'none'} />
              </View>
            ) : (
              <Text style={styles.unknown}>
                The details of this purchase could not be read. Read the text below and deny unless you are sure.
              </Text>
            ))}
            {purchase && (
              <Text style={styles.reason}>Approving spends money. It needs your fingerprint or device passcode, here on this card.</Text>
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

          {stepUp !== undefined && (
            <View style={styles.stepUp}>
              <Text style={styles.caption}>STEP-UP</Text>
              <Text style={styles.reason}>{stepUpHint(stepUp)}</Text>
              {asksForCode(stepUp) && (
                <TextInput
                  style={styles.code}
                  accessibilityLabel="Step-up code"
                  value={code}
                  onChangeText={text => setCodeValue(codeInput(text))}
                  keyboardType="number-pad"
                  maxLength={TOTP_LENGTH}
                  // A password field: keyboards do not learn it, autofill does not save it.
                  secureTextEntry
                  autoComplete="off"
                  importantForAutofill="no"
                  autoCorrect={false}
                  contextMenuHidden
                  editable={!decided && !confirming}
                  placeholder="6-digit code"
                  placeholderTextColor="#555"
                />
              )}
            </View>
          )}

          {gateMessage === null && approval.notice !== undefined && (
            <Text style={[styles.expiry, styles.expired]} accessibilityLiveRegion="polite" testID="approval-notice">
              {approval.notice}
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
              style={[styles.button, styles.approveButton, purchase && styles.destructiveButton, approveDisabled && styles.approveDisabled]}
              onPress={() => { void handleApprove(); }}
              disabled={approveDisabled}
              accessibilityRole="button"
              accessibilityLabel={purchase ? 'Approve purchase' : 'Approve'}
              accessibilityState={{ disabled: approveDisabled }}
            >
              <Text style={[styles.approveText, approveDisabled && styles.approveTextDisabled]}>{confirming ? 'CONFIRMING...' : purchase ? 'APPROVE PURCHASE' : 'APPROVE'}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function Field({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={styles.field} accessible accessibilityLabel={label.toLowerCase() + ', ' + value}>
      <Text style={styles.caption}>{label}</Text>
      <Text style={[styles.fieldValue, strong && styles.fieldStrong]} selectable>{value}</Text>
    </View>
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
  destructiveModal: { borderColor: '#ff4e4e' },
  destructiveLabel: { color: '#ff4e4e' },
  destructiveButton: { backgroundColor: '#ff4e4e' },
  purchase: { borderWidth: 1, borderColor: '#5a1a1a', borderRadius: 8, padding: 10, marginBottom: 12, gap: 8 },
  field: { gap: 2 },
  fieldValue: { color: '#fff', fontFamily: 'SpaceMono', fontSize: 13, lineHeight: 19 },
  fieldStrong: { color: '#ff4e4e', fontFamily: 'SpaceMono-Bold', fontSize: 16 },
  stepUp: { marginBottom: 12, gap: 6 },
  code: {
    color: '#fff',
    fontFamily: 'SpaceMono',
    fontSize: 18,
    letterSpacing: 4,
    backgroundColor: '#000',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#2a2a2a',
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
});
