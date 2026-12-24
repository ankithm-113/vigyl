/**
 * Checking relay credentials. Only checking: the relay mints nothing.
 *
 * Two kinds, two keys, so neither can stand in for the other:
 *
 * - **Server credentials** are issued by the billing server for a paid
 *   licence and HMAC-SHA256-signed with RELAY_SIGNING_KEY, which the relay and
 *   the billing server share. Claims: room, role "server", expiry, and `ck`,
 *   the daemon's Ed25519 room key (public half).
 * - **Client credentials** are issued by the daemon to its own paired devices
 *   and Ed25519-signed with that room key. The relay verifies them with the
 *   `ck` of the server currently connected for the room, so it can check a
 *   phone's credential but cannot make one, and one room's key opens no other.
 *
 * The guide signed both kinds with one RELAY_SECRET, and its cluster code
 * imported the issuer on the client side; neither is possible here.
 *
 * Format: base64url(JSON claims) "." base64url(signature), where the signed
 * bytes are a fixed prefix plus the encoded claims (domain separation).
 */
import { createHmac, createPublicKey, timingSafeEqual, verify as edVerify } from 'node:crypto';

export const SERVER_SIGNING_PREFIX = 'vigyl-relay-server.';
export const CLIENT_SIGNING_PREFIX = 'vigyl-relay-client.';

const ROOM = new RegExp('^[A-Za-z0-9_-]{8,64}$');
const SUBJECT = new RegExp('^[A-Za-z0-9_-]{4,64}$');
const PUBLIC_KEY = new RegExp('^[A-Za-z0-9_-]{43}$');
const PART = new RegExp('^[A-Za-z0-9_-]+$');
const MAX_TOKEN = 4096;

export interface ServerClaims {
  v: 1;
  room: string;
  role: 'server';
  exp: number;
  ck: string;
}

export interface ClientClaims {
  v: 1;
  room: string;
  role: 'client';
  sub: string;
  exp: number;
}

export type Claims = ServerClaims | ClientClaims;

function split(token: unknown): { payload: string; signature: Buffer; claims: Record<string, unknown> } | undefined {
  if (typeof token !== 'string' || token.length > MAX_TOKEN) return undefined;
  const parts = token.split('.');
  if (parts.length !== 2) return undefined;
  const [payload, signature] = parts as [string, string];
  if (!PART.test(payload) || !PART.test(signature)) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
    if (claims === null || typeof claims !== 'object' || Array.isArray(claims)) return undefined;
    return { payload, signature: Buffer.from(signature, 'base64url'), claims: claims as Record<string, unknown> };
  } catch {
    return undefined;
  }
}

/** Which kind a token claims to be, before any signature is checked. Routing only. */
export function claimedRole(token: unknown): 'server' | 'client' | undefined {
  const role = split(token)?.claims['role'];
  return role === 'server' || role === 'client' ? role : undefined;
}

function fresh(exp: unknown, now: number): exp is number {
  return typeof exp === 'number' && Number.isInteger(exp) && exp * 1000 > now;
}

export function verifyServerCredential(token: unknown, signingKey: string, now: number = Date.now()): ServerClaims | undefined {
  const parts = split(token);
  if (!parts) return undefined;
  const expected = createHmac('sha256', signingKey).update(SERVER_SIGNING_PREFIX + parts.payload).digest();
  if (parts.signature.length !== expected.length || !timingSafeEqual(parts.signature, expected)) return undefined;
  const c = parts.claims;
  if (c['v'] !== 1 || c['role'] !== 'server') return undefined;
  if (typeof c['room'] !== 'string' || !ROOM.test(c['room'])) return undefined;
  if (typeof c['ck'] !== 'string' || !PUBLIC_KEY.test(c['ck'])) return undefined;
  if (!fresh(c['exp'], now)) return undefined;
  return { v: 1, room: c['room'], role: 'server', exp: c['exp'], ck: c['ck'] };
}

/** `roomKey` is the connected server's `ck`; `room` the room it serves. */
export function verifyClientCredential(
  token: unknown,
  roomKey: string,
  room: string,
  now: number = Date.now(),
): ClientClaims | undefined {
  const parts = split(token);
  if (!parts) return undefined;
  const c = parts.claims;
  if (c['v'] !== 1 || c['role'] !== 'client' || c['room'] !== room) return undefined;
  if (typeof c['sub'] !== 'string' || !SUBJECT.test(c['sub'])) return undefined;
  if (!fresh(c['exp'], now)) return undefined;
  let ok = false;
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: roomKey }, format: 'jwk' });
    ok = edVerify(null, Buffer.from(CLIENT_SIGNING_PREFIX + parts.payload, 'utf8'), key, parts.signature);
  } catch {
    ok = false;
  }
  if (!ok) return undefined;
  return { v: 1, room, role: 'client', sub: c['sub'], exp: c['exp'] };
}

/** The room a client token names, for finding the room's key. Not yet trusted. */
export function claimedRoom(token: unknown): string | undefined {
  const room = split(token)?.claims['room'];
  return typeof room === 'string' && ROOM.test(room) ? room : undefined;
}
