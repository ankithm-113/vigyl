/**
 * The biometric gate in front of Approve (Month 3 Days 17-18).
 *
 * Decides what an approval of a destructive action requires on this phone:
 *
 * - biometrics enrolled: Face ID / fingerprint, with the device passcode as
 *   fallback (never biometrics-only: a wet finger must not block an urgent fix);
 * - passcode only: the device passcode;
 * - no screen lock at all: nothing. The guide's rule, kept so a phone without a
 *   lock is never locked out of its own server (month-end question 3 asks
 *   whether that should change).
 *
 * Anything unexpected fails closed: the approval is not given, the user can
 * try again, and Deny never goes through this gate at all.
 *
 * Pure: the platform API is passed in, so it runs under node:test.
 * hooks/useBiometric.ts binds it to expo-local-authentication.
 */

/** expo-local-authentication's SecurityLevel values. */
export const SECURITY_LEVEL = { NONE: 0, SECRET: 1 } as const;

/** The subset of expo-local-authentication the gate uses. */
export interface LocalAuthApi {
  getEnrolledLevelAsync(): Promise<number>;
  authenticateAsync(options: {
    promptMessage: string;
    cancelLabel?: string;
    fallbackLabel?: string;
    disableDeviceFallback?: boolean;
  }): Promise<{ success: true } | { success: false; error: string; warning?: string }>;
}

export type GateResult =
  /** `method` says how: biometrics or passcode, or no lock set up at all. */
  | { ok: true; method: 'device' | 'none' }
  | { ok: false; reason: 'cancelled' | 'locked_out' | 'failed'; message: string };

const CANCELLED = new Set(['user_cancel', 'system_cancel', 'app_cancel', 'user_fallback']);
/** The device has no lock after all: the same rule as SecurityLevel.NONE. */
const NO_LOCK = new Set(['not_enrolled', 'passcode_not_set', 'not_available']);

export const GATE_MESSAGES = {
  cancelled: 'Not confirmed. Tap Approve to try again.',
  locked_out: 'Too many attempts. Unlock your phone, then try again.',
  failed: 'Could not confirm it was you. Tap Approve to try again.',
} as const;

export async function confirmApproval(auth: LocalAuthApi, promptMessage: string): Promise<GateResult> {
  let level: number;
  try {
    level = await auth.getEnrolledLevelAsync();
  } catch {
    return { ok: false, reason: 'failed', message: GATE_MESSAGES.failed };
  }
  if (level <= SECURITY_LEVEL.NONE) return { ok: true, method: 'none' };

  let result: Awaited<ReturnType<LocalAuthApi['authenticateAsync']>>;
  try {
    result = await auth.authenticateAsync({
      promptMessage,
      cancelLabel: 'Cancel',
      fallbackLabel: 'Use passcode',
      // The device passcode always works, whatever the biometrics do.
      disableDeviceFallback: false,
    });
  } catch {
    return { ok: false, reason: 'failed', message: GATE_MESSAGES.failed };
  }

  if (result.success) return { ok: true, method: 'device' };
  if (CANCELLED.has(result.error)) return { ok: false, reason: 'cancelled', message: GATE_MESSAGES.cancelled };
  if (result.error === 'lockout') return { ok: false, reason: 'locked_out', message: GATE_MESSAGES.locked_out };
  if (NO_LOCK.has(result.error)) return { ok: true, method: 'none' };
  return { ok: false, reason: 'failed', message: GATE_MESSAGES.failed };
}

/** The system prompt's text: what is being approved, cut to a readable length. */
export function promptFor(command: string | undefined, fallback: string): string {
  const subject = (command ?? fallback).trim() || 'this action';
  const short = subject.length > 60 ? subject.slice(0, 57) + '...' : subject;
  return 'Approve: ' + short;
}
