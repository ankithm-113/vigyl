/**
 * Part 3 feature 139: step-up approvals in the app.
 *
 * A `hitl_request` may carry `stepUp` (packages/daemon ws-server.ts): the
 * approval needs a second factor besides the tap. For 'totp' the app asks for
 * the 6-digit code from the device's authenticator and sends it as `totp` on
 * the approve frame; 'either' takes a code or a second approver; and
 * 'second_approver' needs another person, so no code field is shown.
 *
 * The code is sent only after the biometric check passed
 * (components/HITLModal.tsx): it is an extra factor, never a replacement. It
 * lives only in the card's own state, is cleared the moment it is sent, and is
 * never written to a store, to storage or to a log.
 *
 * Pure, so it runs under node:test.
 */

export type StepUpFactor = 'totp' | 'second_approver' | 'either';

export interface StepUp {
  factor: StepUpFactor;
  rule: string;
}

export const TOTP_LENGTH = 6;
const CODE = new RegExp('^[0-9]{' + TOTP_LENGTH + '}$');
const RULE_CHARS = 64;

/** The daemon's step-up field, only in the shape the daemon makes; anything else is no step-up. */
export function parseStepUp(value: unknown): StepUp | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { factor, rule } = value as Record<string, unknown>;
  if (factor !== 'totp' && factor !== 'second_approver' && factor !== 'either') return undefined;
  let text = '';
  if (typeof rule === 'string') {
    for (const char of rule) {
      const code = char.codePointAt(0) ?? 0;
      text += code < 32 || (code >= 127 && code < 160) ? ' ' : char;
    }
  }
  return { factor, rule: text.trim().slice(0, RULE_CHARS) };
}

/** The card shows a code field for these factors. */
export function asksForCode(stepUp: StepUp | undefined): boolean {
  return stepUp?.factor === 'totp' || stepUp?.factor === 'either';
}

/** Approve cannot be sent without a code ('either' may go to a second approver instead). */
export function codeRequired(stepUp: StepUp | undefined): boolean {
  return stepUp?.factor === 'totp';
}

export function isTotpCode(value: unknown): value is string {
  return typeof value === 'string' && CODE.test(value);
}

/** What the field keeps of what was typed or pasted: digits only, at most six. */
export function codeInput(text: string): string {
  let out = '';
  for (const char of typeof text === 'string' ? text : '') {
    if (char >= '0' && char <= '9') out += char;
    if (out.length === TOTP_LENGTH) break;
  }
  return out;
}

/** The line above the code field. */
export function stepUpHint(stepUp: StepUp): string {
  const rule = stepUp.rule === '' ? '' : ' (rule ' + stepUp.rule + ')';
  if (stepUp.factor === 'totp') return 'Step-up' + rule + ': enter the 6-digit code from your authenticator. It is sent after your fingerprint or passcode.';
  if (stepUp.factor === 'either') return 'Step-up' + rule + ': enter the 6-digit code from your authenticator, or leave it empty and let a second approver approve too.';
  return 'Step-up' + rule + ': a second, different approver must also approve this.';
}

export const CODE_MISSING = 'Enter the 6-digit code from your authenticator first.';

/**
 * The daemon refused an approve because of step-up (a missing, wrong or
 * already used code): the approval is still waiting there, so the app puts it
 * back on screen with the daemon's own words. See explainClaimFailure in
 * packages/daemon daemon.ts.
 */
export function isStepUpRefusal(event: { type: string; payload: { message?: unknown; data?: unknown } }): boolean {
  if (event.type !== 'error') return false;
  const data = event.payload.data as { status?: unknown } | undefined;
  const message = event.payload.message;
  return data?.status === 'rejected' && typeof message === 'string' && message.includes('needs step-up');
}
