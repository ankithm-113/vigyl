/**
 * Expert sessions (part 2 feature 112), the daemon's half of a scaffold.
 *
 * A customer asks for an expert in the billing portal and says what access
 * the session would need (a grant scope and minutes). The request arrives
 * here with the next licence check (BillingManager.expertRequests). Nothing
 * happens on its own: "/expert allow <request id>" puts a grant request in
 * front of the customer, and only their Approve (an owner or admin, in the
 * app or chat) creates the grant. The grant is an ordinary JIT grant
 * (grants.ts) held by "expert:<id>": scoped, audited at every step, ending
 * by itself at expiresAt, revocable with "/expert revoke <grant id>". The
 * session is recorded when recordings are on, like any other run.
 *
 * Booking, payment, vetting and live matching are not in this version:
 * they are the owner's to arrange (docs/EXPERTS.md).
 */
import type { ExpertRequest } from './billing';
import { GRANT_ID_PATTERN, isGrantScope, validGrantMinutes, type GrantRequest } from './grants';

export const EXPERT_PREFIX = 'expert:';
const REQUEST_ID = new RegExp('^xr_[0-9a-f]{16}$');
const SPACES = new RegExp('[ ' + String.fromCharCode(9) + ']+');

export const EXPERT_USAGE =
  'Usage: /expert lists expert session requests and expert grants; /expert allow <request id> asks you to approve one; ' +
  '/expert revoke <grant id> ends an expert grant now.';

export type ExpertCommand =
  | { action: 'list' }
  | { action: 'allow'; id: string }
  | { action: 'revoke'; id: string }
  | { action: 'usage'; message: string };

/** Parse "/expert ..." or "/experts". Anything else is undefined. */
export function parseExpertCommand(text: string): ExpertCommand | undefined {
  const words = text.trim().split(SPACES);
  const head = (words[0] ?? '').toLowerCase();
  if (head !== '/expert' && head !== '/experts') return undefined;
  const verb = (words[1] ?? '').toLowerCase();
  if (verb === '' || verb === 'list') return words.length <= 2 ? { action: 'list' } : { action: 'usage', message: EXPERT_USAGE };
  const id = words[2] ?? '';
  if (words.length === 3 && verb === 'allow' && REQUEST_ID.test(id)) return { action: 'allow', id };
  if (words.length === 3 && verb === 'revoke' && GRANT_ID_PATTERN.test(id)) return { action: 'revoke', id };
  return { action: 'usage', message: EXPERT_USAGE };
}

export const isExpertHolder = (user: string) => user.startsWith(EXPERT_PREFIX);

/**
 * The grant request for one expert session, or a reason it cannot be one.
 * The scope and minutes come from the request the customer made; they are
 * checked again here as any grant is.
 */
export function expertGrantRequest(request: ExpertRequest): { ok: true; grant: GrantRequest } | { ok: false; reason: string } {
  if (!isGrantScope(request.scope)) return { ok: false, reason: 'The request asks for access Vigyl does not grant (' + String(request.scope).slice(0, 64) + ').' };
  if (!validGrantMinutes(request.minutes)) return { ok: false, reason: 'The request asks for more minutes than a grant allows.' };
  return {
    ok: true,
    grant: {
      user: EXPERT_PREFIX + request.expert.id,
      scope: request.scope,
      minutes: request.minutes,
      reason: 'Expert session ' + request.id + ' with ' + request.expert.name,
    },
  };
}

export function describeExpertRequest(request: ExpertRequest): string {
  return request.id + ': ' + request.expert.name + ' asks for ' + request.scope + ' for ' + request.minutes + ' min';
}
