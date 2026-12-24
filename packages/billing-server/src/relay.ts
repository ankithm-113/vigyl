import { createHmac } from 'node:crypto';
import type { License } from './db';

/**
 * Relay server credentials (Month 10). The billing server is the only place
 * that knows whether a licence is paid, so it is the only issuer of the
 * credential a daemon needs to open a room on the relay.
 *
 * - Signed with RELAY_SIGNING_KEY, which only this server and the relay hold.
 *   It signs server credentials and nothing else: phones get client
 *   credentials from their own daemon (signed with the daemon's room key).
 * - The room id is derived here from the subscription and the daemon's server
 *   id, never chosen by the caller, so one licence cannot take another's room.
 * - Short-lived (RELAY_CREDENTIAL_TTL_MS); the daemon refreshes it over the
 *   open connection, and a lapsed licence stops getting new ones.
 * - `ck`, the daemon's Ed25519 public key, is bound in: the relay checks the
 *   room's client credentials against it.
 *
 * The format is checked by packages/relay/src/credential.ts.
 */
export const SERVER_SIGNING_PREFIX = 'vigyl-relay-server.';
export const RELAY_CREDENTIAL_TTL_MS = 15 * 60 * 1000;

const SERVER_ID = new RegExp('^srv_[0-9a-f]{16}$');
const CLIENT_KEY = new RegExp('^[A-Za-z0-9_-]{43}$');

export function isServerId(value: unknown): value is string {
  return typeof value === 'string' && SERVER_ID.test(value);
}

/** A raw 32-byte Ed25519 public key, base64url without padding. */
export function isClientKey(value: unknown): value is string {
  return typeof value === 'string' && CLIENT_KEY.test(value);
}

export function roomFor(signingKey: string, license: Pick<License, 'subscription_id'>, serverId: string): string {
  const digest = createHmac('sha256', signingKey)
    .update(['vigyl-relay-room', license.subscription_id, serverId].join(String.fromCharCode(10)))
    .digest('base64url');
  return 'r' + digest.slice(0, 31);
}

export function issueServerCredential(
  signingKey: string,
  room: string,
  clientKey: string,
  now: number,
  ttlMs: number = RELAY_CREDENTIAL_TTL_MS,
): { credential: string; room: string; expiresAt: number } {
  const exp = Math.floor((now + ttlMs) / 1000);
  const payload = Buffer.from(JSON.stringify({ v: 1, room, role: 'server', exp, ck: clientKey }), 'utf8').toString('base64url');
  const signature = createHmac('sha256', signingKey).update(SERVER_SIGNING_PREFIX + payload).digest('base64url');
  return { credential: payload + '.' + signature, room, expiresAt: exp * 1000 };
}

/** Fixed-window limits for POST /relay/credential: per licence, and one window for everyone. */
export const RELAY_LIMIT_PER_KEY = 10;
export const RELAY_LIMIT_TOTAL = 300;
export const RELAY_WINDOW_MS = 60_000;

export function createRelayLimiter() {
  let total: number[] = [];
  const perKey = new Map<string, number[]>();
  return {
    /** Undefined when allowed; otherwise the seconds to wait. */
    take(keyHash: string, now: number): number | undefined {
      total = total.filter(at => at > now - RELAY_WINDOW_MS);
      const mine = (perKey.get(keyHash) ?? []).filter(at => at > now - RELAY_WINDOW_MS);
      const full = total.length >= RELAY_LIMIT_TOTAL ? total : mine.length >= RELAY_LIMIT_PER_KEY ? mine : undefined;
      if (full) {
        perKey.set(keyHash, mine);
        return Math.max(1, Math.ceil((full[0]! + RELAY_WINDOW_MS - now) / 1000));
      }
      total.push(now);
      mine.push(now);
      perKey.set(keyHash, mine);
      // Bound the map: drop keys whose windows are empty.
      if (perKey.size > 10_000) {
        for (const [key, times] of perKey) if (!times.some(at => at > now - RELAY_WINDOW_MS)) perKey.delete(key);
      }
      return undefined;
    },
  };
}
