/**
 * What the dashboard's pages and its terminal share: headers, escaping, and
 * the one function that makes command output safe to show. Kept apart so the
 * terminal module does not import the server module that imports it.
 */
import { redactSecrets } from './logger';

/** Show at most this much of one command's output: the tail is what matters. */
export const OUTPUT_TAIL_BYTES = 64 * 1024;

/**
 * The owner key for commands typed into the dashboard terminal.
 *
 * Telegram owners are chat ids (numbers), devices are hex ids and Slack users
 * are `slack:<team>:<user>`, so `dashboard:local` cannot collide with any of
 * them. There is one key because there is one operator: whoever can read the
 * token file on this machine. History, sessions, approvals and the free tier
 * are counted against it like any other owner.
 */
export const DASHBOARD_OWNER = 'dashboard:local';

const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const ESC = String.fromCharCode(27);
/** ANSI colour and cursor sequences, which a pty leaves in the output. */
const ANSI_PATTERN = new RegExp(ESC + '[[][0-9;?]*[A-Za-z]', 'g');

const COMMON_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
};

/** The read-only pages: no script of any kind, no forms. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  ...COMMON_HEADERS,
};

/**
 * The terminal page and its API. Script only from this origin (the one file
 * /terminal.js, never inline), fetch and EventSource only back to this origin.
 */
export const TERMINAL_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  ...COMMON_HEADERS,
};

/**
 * The same headers for a page shown to a SAML-signed-in user, which carries
 * one form: Sign out, a POST back to this origin with the session's CSRF
 * token. The only change is form-action 'self' instead of 'none'; no script
 * is allowed that was not allowed before. Token-file sessions keep the
 * headers above byte for byte.
 */
export const SIGNED_IN_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  ...SECURITY_HEADERS,
  'Content-Security-Policy': (SECURITY_HEADERS['Content-Security-Policy'] ?? '').replace(
    "form-action 'none'",
    "form-action 'self'",
  ),
};
export const TERMINAL_SIGNED_IN_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  ...TERMINAL_SECURITY_HEADERS,
  'Content-Security-Policy': (TERMINAL_SECURITY_HEADERS['Content-Security-Policy'] ?? '').replace(
    "form-action 'none'",
    "form-action 'self'",
  ),
};

/** Who a dashboard page is for, when it is a SAML sign-in. */
export interface SignedInViewer {
  email: string;
  csrfToken: string;
}

/** "Signed in as <email>" and the Sign out form. Everything in it is escaped. */
export function signedInBar(viewer: SignedInViewer): string {
  return (
    '<form class="who" method="post" action="/logout">' +
    '<span>Signed in as ' + escapeHtml(viewer.email) + '</span> ' +
    '<input type="hidden" name="csrf" value="' + escapeHtml(viewer.csrfToken) + '">' +
    '<button type="submit">Sign out</button>' +
    '</form>'
  );
}

/** Escape text for HTML element and attribute content. Everything dynamic goes through here. */
export function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Drop terminal escapes and control bytes, keeping newlines and tabs. */
export function stripControl(text: string): string {
  const noAnsi = text.replace(ANSI_PATTERN, '');
  let out = '';
  for (const char of noAnsi) {
    const code = char.charCodeAt(0);
    if (char === NL || char === TAB || (code >= 32 && code !== 127)) out += char;
  }
  return out;
}

/** Redact secrets first, then keep the tail, so a cut never exposes half a key. */
export function renderableOutput(text: string, maxBytes = OUTPUT_TAIL_BYTES): { text: string; truncated: boolean } {
  const redacted = String(redactSecrets(stripControl(text)));
  const bytes = Buffer.from(redacted, 'utf-8');
  if (bytes.length <= maxBytes) return { text: redacted, truncated: false };
  return { text: bytes.subarray(bytes.length - maxBytes).toString('utf-8'), truncated: true };
}
