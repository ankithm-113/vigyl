/**
 * Signing the WebSocket handshake.
 *
 * The daemon (`packages/daemon/src/ws-server.ts`) accepts a connection only if
 * it carries four headers and a signature it can recompute:
 *
 *   signature = hex( HMAC-SHA256( key = secret as UTF-8,
 *                                 data = deviceId + LF + timestamp + LF + nonce ) )
 *
 * The guide's client sent the device id as the signature ("simplified for now"),
 * which the daemon refuses with 4001 on every connection. This file is the real
 * thing, and `auth.test.ts` checks it against the daemon's own `sign` and
 * `authenticate`, not against a copy of them.
 *
 * Two details that are easy to get wrong:
 * - The key is the secret **string as UTF-8**. The daemon calls
 *   `createHmac('sha256', secret)` with the string, so the hex text printed by
 *   `vigyl device add` is used as-is. Hex-decoding it first would produce a
 *   different key and every connection would be refused.
 * - The timestamp is milliseconds since the epoch, sent as a decimal string,
 *   and must be within two minutes of the daemon's clock.
 *
 * Pure: no React Native imports, so it runs under node:test. Randomness is
 * passed in (see `random.ts` for the device implementation).
 */

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

export const HEADER_DEVICE = 'x-vigyl-device';
export const HEADER_SIGNATURE = 'x-vigyl-signature';
export const HEADER_TIMESTAMP = 'x-vigyl-timestamp';
export const HEADER_NONCE = 'x-vigyl-nonce';

/** 16 bytes of randomness, sent as 32 hex characters. */
export const NONCE_BYTES = 16;

// Built from a char code rather than written as an escape: escape sequences
// have been silently rewritten on save in this repo (CLAUDE.md, gotcha 3).
const LF = String.fromCharCode(10);

// The same character classes the daemon enforces. Checked here so a bad value
// fails loudly on the phone instead of as an unexplained 4001.
const DEVICE_ID = /^[A-Za-z0-9_-]{4,64}$/;
const NONCE = /^[A-Za-z0-9_-]{8,128}$/;

export interface DeviceCredentials {
  deviceId: string;
  secret: string;
}

/** Fills `length` bytes with cryptographically secure randomness. */
export type RandomBytes = (length: number) => Uint8Array;

export class AuthConfigError extends Error {
  override name = 'AuthConfigError';
}

export function isValidDeviceId(id: string): boolean {
  return DEVICE_ID.test(id);
}

/** The exact string the daemon signs. */
export function canonicalString(deviceId: string, timestamp: string, nonce: string): string {
  return [deviceId, timestamp, nonce].join(LF);
}

/** Lowercase hex HMAC-SHA256, byte-for-byte what the daemon's `sign` produces. */
export function signRequest(secret: string, deviceId: string, timestamp: string, nonce: string): string {
  const mac = hmac(sha256, utf8ToBytes(secret), utf8ToBytes(canonicalString(deviceId, timestamp, nonce)));
  return bytesToHex(mac);
}

export function makeNonce(randomBytes: RandomBytes): string {
  const bytes = randomBytes(NONCE_BYTES);
  if (bytes.length !== NONCE_BYTES) {
    throw new AuthConfigError(`random source returned ${bytes.length} bytes, expected ${NONCE_BYTES}`);
  }
  // A source that returns all zeros is broken, and would make every nonce the
  // same: the second connection would then be refused as a replay.
  if (bytes.every((b) => b === 0)) {
    throw new AuthConfigError('random source returned only zero bytes');
  }
  return bytesToHex(bytes);
}

export interface BuildHeadersOptions {
  randomBytes: RandomBytes;
  /** Milliseconds since the epoch. Defaults to Date.now(). */
  now?: number;
}

/**
 * The four handshake headers for one connection attempt.
 *
 * Call it again for every attempt, including reconnects: the daemon remembers
 * nonces, so reusing a set of headers is refused as a replay.
 */
export function buildAuthHeaders(
  credentials: DeviceCredentials,
  options: BuildHeadersOptions,
): Record<string, string> {
  const deviceId = credentials.deviceId.trim();
  const secret = credentials.secret.trim();

  if (!isValidDeviceId(deviceId)) {
    throw new AuthConfigError('device id must be 4-64 characters of letters, digits, "_" or "-"');
  }
  if (secret === '') {
    throw new AuthConfigError('device secret is empty');
  }

  const now = options.now ?? Date.now();
  if (!Number.isFinite(now)) throw new AuthConfigError('clock returned a non-finite time');
  const timestamp = String(Math.trunc(now));

  const nonce = makeNonce(options.randomBytes);
  if (!NONCE.test(nonce)) throw new AuthConfigError('generated nonce has an invalid format');

  return {
    [HEADER_DEVICE]: deviceId,
    [HEADER_TIMESTAMP]: timestamp,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: signRequest(secret, deviceId, timestamp, nonce),
  };
}
