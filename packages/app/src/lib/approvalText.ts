import { redactText } from './redact';

/**
 * The approval notification's text (part 2, feature 70): the exact command,
 * the server it runs on and why it needs approval, readable in the shade, on
 * the lock screen and on a watch.
 *
 * Order matters: control characters out, secrets redacted, THEN truncated.
 * Truncating first could cut a token below the length its pattern needs and
 * leave its first characters on screen.
 */

export const MAX_TITLE_CHARS = 60;
export const MAX_COMMAND_CHARS = 160;
export const MAX_SERVER_CHARS = 40;
export const MAX_RISK_CHARS = 80;
export const MAX_BODY_CHARS = 320;

const NL = String.fromCharCode(10);

/** Control and format characters become spaces; runs of spaces become one. */
export function oneLine(text: string): string {
  if (typeof text !== 'string') return '';
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const control = code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029 ||
      (code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    out += control ? ' ' : char;
  }
  return out.split(' ').filter(Boolean).join(' ');
}

/** At most `max` code points (never half a surrogate pair), with "..." when cut. */
export function truncate(text: string, max: number): string {
  const points = [...text];
  if (points.length <= max) return text;
  return points.slice(0, Math.max(0, max - 3)).join('').trimEnd() + '...';
}

/** One line of untrusted text, made safe to show outside the app. */
export function safeLine(text: string | undefined, max: number): string {
  return truncate(redactText(oneLine(text ?? '')), max);
}

export interface ApprovalNotificationInput {
  /** What will run if approved (the daemon's `command`). */
  command?: string;
  /** The daemon's description, used when there is no command. */
  message: string;
  /** Why it needs approval (the daemon's `reasons`). */
  reasons?: readonly string[];
  /** The server's display name in this app. */
  server?: string;
}

export function formatApprovalNotification(input: ApprovalNotificationInput): { title: string; body: string } {
  const server = safeLine(input.server, MAX_SERVER_CHARS);
  const command = safeLine(input.command, MAX_COMMAND_CHARS);
  const reasons = (input.reasons ?? []).map(reason => oneLine(reason)).filter(Boolean);
  const risk = reasons.length === 0 ? 'needs your approval' : reasons.join('; ');
  const lines = [
    command !== '' ? 'Run: ' + command : 'Request: ' + safeLine(input.message, MAX_COMMAND_CHARS),
    ...(server !== '' ? ['Server: ' + server] : []),
    'Risk: ' + safeLine(risk, MAX_RISK_CHARS),
  ];
  return {
    title: truncate(server !== '' ? 'Approve on ' + server + '?' : 'Vigyl: approval needed', MAX_TITLE_CHARS),
    body: truncate(lines.join(NL), MAX_BODY_CHARS),
  };
}
