/**
 * The licence check behind /activate, kept pure so it can be tested without a
 * browser.
 *
 * The key is a credential. It travels only in a POST body to the billing
 * server: never in a URL, never in storage, never in a log line.
 */

/** Abort the check after this long and say so, instead of spinning forever. */
export const VALIDATE_TIMEOUT_MS = 10_000;

const KEY_MIN = 8;
const KEY_MAX = 200;
const KEY_CHARS = new Set('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-');

/**
 * The billing server's own rule (packages/billing-server/src/keys.ts,
 * isLicenseKey), mirrored here rather than imported: 8 to 200 characters,
 * letters, digits, "_" and "-" only. Real keys are "vgl_" plus 43 base64url
 * characters, but the server does not require the prefix, so neither does
 * this check: a stricter rule here would turn away a key the server accepts.
 * Whitespace anywhere is rejected, as the server rejects it.
 */
export function isLicenseKey(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  if (key.length < KEY_MIN || key.length > KEY_MAX) return false;
  for (const ch of key) {
    if (!KEY_CHARS.has(ch)) return false;
  }
  return true;
}

/**
 * A pasted key often brings a space or line break with it. Only the ends are
 * trimmed; whitespace inside the key still fails isLicenseKey.
 */
export function normaliseKeyInput(raw: string): string {
  return raw.trim();
}

export type { PaidPlan } from './checkout';

export type ValidateReply =
  | { kind: 'valid'; plan: 'pro' | 'team'; seats: number; validUntil: string }
  | { kind: 'valid'; plan: 'enterprise'; seats: null; validUntil: string }
  | { kind: 'invalid' }
  | { kind: 'unexpected' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Accept only the two documented replies of POST /license/validate:
 *   200 { valid: true, plan: "pro" | "team" | "enterprise", seats, validUntil, teamId? }
 *   200 or 400 { valid: false }
 * Anything else, including a valid reply with a field of the wrong type, is
 * "unexpected". Extra fields are ignored; teamId is not shown on the page.
 */
export function parseValidateReply(status: number, body: unknown): ValidateReply {
  if (!isRecord(body)) return { kind: 'unexpected' };
  if (body.valid === false && (status === 200 || status === 400)) return { kind: 'invalid' };
  if (status !== 200 || body.valid !== true) return { kind: 'unexpected' };

  const { plan, seats, validUntil, teamId } = body;
  if (typeof validUntil !== 'string' || Number.isNaN(Date.parse(validUntil))) return { kind: 'unexpected' };
  if (teamId !== undefined && typeof teamId !== 'string') return { kind: 'unexpected' };
  if (plan === 'enterprise' && seats === null) return { kind: 'valid', plan, seats, validUntil };
  if (plan !== 'pro' && plan !== 'team') return { kind: 'unexpected' };
  if (typeof seats !== 'number' || !Number.isInteger(seats) || seats < 1) return { kind: 'unexpected' };
  return { kind: 'valid', plan, seats, validUntil };
}

/**
 * "17 December 2027". Fixed locale and UTC, so the date does not shift by a
 * day with the reader's time zone and the tests are deterministic.
 */
export function formatValidUntil(iso: string): string | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(ms));
}

export function formatSeats(seats: number | null): string {
  return seats === null ? 'Unlimited seats' : String(seats);
}

/** The fetch options for the check. The key is in the JSON body only. */
export function validateRequestInit(key: string, signal?: AbortSignal): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
    credentials: 'omit',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal,
  };
}

export type CheckResult =
  | { kind: 'bad-shape' }
  | ValidateReply
  | { kind: 'network' }
  | { kind: 'timeout' };

type FetchLike = (url: string, init: RequestInit) => Promise<{ status: number; json(): Promise<unknown> }>;

/**
 * Validate the shape, then ask the billing server. A network failure and a
 * CORS refusal look the same from a page (fetch rejects with a TypeError), so
 * both are "network".
 */
export async function checkLicense(
  rawKey: string,
  url: string,
  fetchImpl: FetchLike,
  timeoutMs: number = VALIDATE_TIMEOUT_MS,
): Promise<CheckResult> {
  const key = normaliseKeyInput(rawKey);
  if (!isLicenseKey(key)) return { kind: 'bad-shape' };

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetchImpl(url, validateRequestInit(key, controller.signal));
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      if (timedOut) return { kind: 'timeout' };
      return { kind: 'unexpected' };
    }
    return parseValidateReply(response.status, body);
  } catch {
    return timedOut ? { kind: 'timeout' } : { kind: 'network' };
  } finally {
    clearTimeout(timer);
  }
}
