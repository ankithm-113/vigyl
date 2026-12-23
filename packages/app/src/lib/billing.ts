/**
 * The paywall's data and its safety checks (Month 4 Days 19-21).
 *
 * The daemon sends `billing_limit` when the free tier refuses a command, and
 * answers `/billing` on demand; both carry the same status. The app opens web
 * pages from it, so every URL is checked here to be plain https to a real
 * host before anything is opened, and the email goes to the billing server in
 * a POST body, never in a URL.
 */

export type PaidPlan = 'pro' | 'team' | 'enterprise';
export type Plan = 'free' | PaidPlan;

function isPaidPlan(plan: unknown): plan is PaidPlan {
  return plan === 'pro' || plan === 'team' || plan === 'enterprise';
}

export function isPlan(plan: unknown): plan is Plan {
  return plan === 'free' || isPaidPlan(plan);
}

export interface BillingStatus {
  /** The daemon's readable text, if this came with a refusal. */
  message?: string;
  plan: Plan;
  used: number;
  /** Commands allowed this month; null when unlimited. */
  limit: number | null;
  upgradeUrl: string;
  checkoutUrl: string;
}

/** What the screens call; the connection controller implements it. */
export interface BillingActions {
  billing(): Promise<BillingStatus>;
}

const MAX_URL = 2048;
const MAX_MESSAGE = 1000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100_000_000;

function hostOk(host: string): boolean {
  if (!host || host.length > 253) return false;
  return host.split('.').every((label) => label.length > 0 && label.length <= 63 &&
    !label.startsWith('-') && !label.endsWith('-') &&
    [...label].every((c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '-'));
}

/**
 * Plain https to a hostname, nothing else: no other scheme (javascript:,
 * intent:, http:), no userinfo (https://good.com@evil.com), no backslashes or
 * spaces a browser might "repair", no control characters.
 */
export function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_URL || !value.startsWith('https://')) return false;
  for (const c of value) {
    const code = c.charCodeAt(0);
    if (code <= 32 || code === 127 || code === 92) return false;
  }
  const rest = value.slice('https://'.length);
  let end = rest.length;
  for (const stop of ['/', '?', '#']) {
    const at = rest.indexOf(stop);
    if (at !== -1 && at < end) end = at;
  }
  const authority = rest.slice(0, end);
  if (authority.includes('@')) return false;
  const colon = authority.indexOf(':');
  const host = colon === -1 ? authority : authority.slice(0, colon);
  if (colon !== -1) {
    const port = authority.slice(colon + 1);
    if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return false;
  }
  return hostOk(host);
}

/** A plausible address: one @, a local part, a dotted host. Not proof it exists. */
export function isValidEmail(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const email = value.trim();
  if (email.length > 254) return false;
  const at = email.indexOf('@');
  if (at < 1 || at !== email.lastIndexOf('@')) return false;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64) return false;
  for (const c of local) {
    const code = c.charCodeAt(0);
    if (code <= 32 || code >= 127 || c === '(' || c === ')' || c === ',' || c === ';' || c === ':' || c === '<' || c === '>' || c === '"' || c === '[' || c === ']' || code === 92) return false;
  }
  return domain.includes('.') && hostOk(domain);
}

/** The status from a billing_limit payload or a /billing reply's data, or null. */
export function parseBillingStatus(value: unknown): BillingStatus | null {
  if (!isRecord(value)) return null;
  const plan = value['plan'];
  if (!isPlan(plan)) return null;
  if (!isCount(value['used'])) return null;
  const limit = value['limit'];
  if (limit !== null && (plan === 'enterprise' || !isCount(limit))) return null;
  // A status the app cannot act on safely is not a status.
  if (!isSafeHttpsUrl(value['upgradeUrl']) || !isSafeHttpsUrl(value['checkoutUrl'])) return null;
  const message = value['message'];
  if (message !== undefined && (typeof message !== 'string' || message.length > MAX_MESSAGE)) return null;
  return {
    ...(typeof message === 'string' ? { message } : {}),
    plan, used: value['used'], limit, upgradeUrl: value['upgradeUrl'], checkoutUrl: value['checkoutUrl'],
  };
}

export type FetchLike = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type CheckoutOutcome = { ok: true; url: string } | { ok: false; reason: string };

/**
 * Ask the billing server for a Stripe checkout page. The email travels in the
 * POST body; the page it returns is opened only if it is plain https.
 */
export async function startCheckout(
  request: { checkoutUrl: string; plan: PaidPlan; email: string },
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  timeoutMs = 15_000,
): Promise<CheckoutOutcome> {
  if (!isSafeHttpsUrl(request.checkoutUrl)) return { ok: false, reason: 'This server has no secure checkout address.' };
  if (!isPaidPlan(request.plan)) return { ok: false, reason: 'Pick PRO, TEAM or ENTERPRISE.' };
  if (!isValidEmail(request.email)) return { ok: false, reason: 'Enter a valid email address.' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(request.checkoutUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan: request.plan, email: request.email.trim() }),
      signal: controller.signal,
    });
    let body: unknown;
    try { body = await response.json(); } catch { body = undefined; }
    if (!response.ok) return { ok: false, reason: 'Checkout is not available right now (' + response.status + ').' };
    const url = isRecord(body) ? body['url'] : undefined;
    if (!isSafeHttpsUrl(url)) return { ok: false, reason: 'The billing server sent an unsafe checkout link. Nothing was opened.' };
    return { ok: true, url };
  } catch {
    return { ok: false, reason: controller.signal.aborted ? 'The billing server did not answer in time.' : 'Could not reach the billing server.' };
  } finally {
    clearTimeout(timer);
  }
}

/** Open a page only if it passes isSafeHttpsUrl. `open` is Linking.openURL in the app. */
export async function openSafeUrl(url: unknown, open: (url: string) => Promise<unknown>): Promise<boolean> {
  if (!isSafeHttpsUrl(url)) return false;
  try {
    await open(url);
    return true;
  } catch {
    return false;
  }
}

/** The hint every paywall shows: a key bought elsewhere is activated on the server. */
export const LICENSE_HINT = 'Already have a key? On the server run: vigyl license activate <key>';
