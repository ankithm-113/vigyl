/**
 * The app's side of the relay envelope (Month 10). Byte-for-byte the scheme
 * in packages/daemon/src/e2e.ts; `e2e.test.ts` checks it against the daemon's
 * own implementation, not against a copy.
 *
 *   keys  = HKDF-SHA256(ikm = secret as UTF-8,
 *                       salt = "vigyl-e2e-v1" LF clientNonce LF serverNonce,
 *                       info = "vigyl-e2e-v1" LF deviceId LF timestamp, 64 bytes)
 *           first 32: app -> daemon, last 32: daemon -> app
 *   frame = {"v":1,"n":b64(12-byte nonce),"c":b64(AES-256-GCM ciphertext + 16-byte tag)}
 *   nonce = direction byte ('C' app -> daemon, 'S' back), 3 zero bytes, 64-bit big-endian counter
 *
 * Pure: HKDF is @noble/hashes (already a dependency); AES-GCM is passed in as
 * an `Aead`, because React Native has no WebCrypto. On the phone that is
 * expo-crypto's AES-GCM (aesGcm.ts, already a dependency); under node:test it
 * is node:crypto. No new dependency.
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';

const LF = String.fromCharCode(10);
export const E2E_LABEL = 'vigyl-e2e-v1';
export const E2E_VERSION = 1;
export const REPLAY_WINDOW = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_COUNTER = 2 ** 48;
const AAD = utf8ToBytes(E2E_LABEL);

/** AES-256-GCM. `seal` returns ciphertext with the tag appended; `open` throws on a bad tag. */
export interface Aead {
  seal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  open(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
}

export type E2EFailure = 'malformed' | 'version' | 'nonce' | 'replay' | 'auth' | 'exhausted';

export class E2EError extends Error {
  override name = 'E2EError';
  constructor(readonly reason: E2EFailure) {
    super('E2E frame refused: ' + reason);
  }
}

export interface HandshakeFacts {
  secret: string;
  deviceId: string;
  timestamp: string;
  clientNonce: string;
  serverNonce: string;
}

// ---- base64 (standard alphabet, canonical padding) ------------------------

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = new Map<string, number>([...ALPHABET].map((c, i) => [c, i]));

export function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += ALPHABET[a >> 2]! + ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    out += b === undefined ? '=' : ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    out += c === undefined ? '=' : ALPHABET[c & 63]!;
  }
  return out;
}

export function fromBase64(text: unknown): Uint8Array | undefined {
  if (typeof text !== 'string' || text.length % 4 !== 0) return undefined;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const body = text.slice(0, text.length - padding);
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let bits = 0;
  let value = 0;
  let o = 0;
  for (const ch of body) {
    const v = LOOKUP.get(ch);
    if (v === undefined) return undefined;
    value = (value << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (value >> bits) & 255;
    }
  }
  // Leftover bits must be zero, so each byte string has one spelling.
  if ((value & ((1 << bits) - 1)) !== 0) return undefined;
  return o === out.length ? out : undefined;
}

// ---- UTF-8 decode (Hermes has TextEncoder but not always TextDecoder) ------

export function utf8Decode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i]!;
    let cp: number;
    let extra: number;
    if (b < 0x80) { cp = b; extra = 0; }
    else if (b >= 0xc2 && b < 0xe0) { cp = b & 0x1f; extra = 1; }
    else if (b >= 0xe0 && b < 0xf0) { cp = b & 0x0f; extra = 2; }
    else if (b >= 0xf0 && b < 0xf5) { cp = b & 0x07; extra = 3; }
    else throw new E2EError('malformed');
    for (let k = 1; k <= extra; k++) {
      const next = bytes[i + k];
      if (next === undefined || (next & 0xc0) !== 0x80) throw new E2EError('malformed');
      cp = (cp << 6) | (next & 0x3f);
    }
    out += String.fromCodePoint(cp);
    i += extra + 1;
  }
  return out;
}

// ---- keys, nonces, window -------------------------------------------------

export function deriveSessionKeys(facts: HandshakeFacts): { clientToServer: Uint8Array; serverToClient: Uint8Array } {
  const okm = hkdf(
    sha256,
    utf8ToBytes(facts.secret),
    utf8ToBytes([E2E_LABEL, facts.clientNonce, facts.serverNonce].join(LF)),
    utf8ToBytes([E2E_LABEL, facts.deviceId, facts.timestamp].join(LF)),
    64,
  );
  return { clientToServer: okm.slice(0, 32), serverToClient: okm.slice(32, 64) };
}

const C2S = 0x43;
const S2C = 0x53;

export function frameNonce(direction: number, counter: number): Uint8Array {
  const nonce = new Uint8Array(NONCE_BYTES);
  nonce[0] = direction;
  const view = new DataView(nonce.buffer);
  view.setUint32(4, Math.floor(counter / 2 ** 32));
  view.setUint32(8, counter % 2 ** 32);
  return nonce;
}

function nonceCounter(nonce: Uint8Array, direction: number): number | undefined {
  if (nonce.length !== NONCE_BYTES || nonce[0] !== direction || nonce[1] !== 0 || nonce[2] !== 0 || nonce[3] !== 0) return undefined;
  const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  const counter = view.getUint32(4) * 2 ** 32 + view.getUint32(8);
  return counter < MAX_COUNTER ? counter : undefined;
}

class ReplayWindow {
  private highest = -1;
  private readonly seen = new Set<number>();

  allows(counter: number): boolean {
    if (counter > this.highest) return true;
    if (counter <= this.highest - REPLAY_WINDOW) return false;
    return !this.seen.has(counter);
  }

  accept(counter: number): void {
    this.seen.add(counter);
    if (counter > this.highest) this.highest = counter;
    for (const old of this.seen) if (old <= this.highest - REPLAY_WINDOW) this.seen.delete(old);
  }
}

const SERVER_NONCE = new RegExp('^[A-Za-z0-9_-]{43}$');

/** The daemon's one plaintext frame after the handshake: its nonce. */
export function parseE2EInit(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const value = JSON.parse(raw) as { type?: unknown; v?: unknown; nonce?: unknown };
    if (value === null || typeof value !== 'object' || value.type !== 'e2e' || value.v !== E2E_VERSION) return undefined;
    return typeof value.nonce === 'string' && SERVER_NONCE.test(value.nonce) ? value.nonce : undefined;
  } catch {
    return undefined;
  }
}

/** The phone's first frame through the relay: the same four signed handshake headers. */
export function relayAuthFrame(headers: Record<string, string>): string {
  return JSON.stringify({ type: 'auth', headers });
}

/**
 * The app's session. Sends take their counter at call time, so frames sealed
 * in order are numbered in order; opens run one at a time, so the replay
 * window cannot be raced by two frames with the same counter.
 */
export class AppE2ESession {
  private readonly sendKey: Uint8Array;
  private readonly receiveKey: Uint8Array;
  private counter = 0;
  private readonly window = new ReplayWindow();
  private opening: Promise<unknown> = Promise.resolve();

  constructor(facts: HandshakeFacts, private readonly aead: Aead) {
    const keys = deriveSessionKeys(facts);
    this.sendKey = keys.clientToServer;
    this.receiveKey = keys.serverToClient;
  }

  async seal(plaintext: string): Promise<string> {
    if (this.counter >= MAX_COUNTER) throw new E2EError('exhausted');
    const nonce = frameNonce(C2S, this.counter++);
    const sealed = await this.aead.seal(this.sendKey, nonce, utf8ToBytes(plaintext), AAD);
    return JSON.stringify({ v: E2E_VERSION, n: toBase64(nonce), c: toBase64(sealed) });
  }

  open(raw: unknown): Promise<string> {
    const result = this.opening.then(() => this.openNow(raw));
    this.opening = result.catch(() => undefined);
    return result;
  }

  private async openNow(raw: unknown): Promise<string> {
    if (typeof raw !== 'string') throw new E2EError('malformed');
    let value: { v?: unknown; n?: unknown; c?: unknown };
    try {
      value = JSON.parse(raw) as typeof value;
    } catch {
      throw new E2EError('malformed');
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new E2EError('malformed');
    if (typeof value.n !== 'string' || typeof value.c !== 'string') throw new E2EError('malformed');
    if (value.v !== E2E_VERSION) throw new E2EError('version');
    const nonce = fromBase64(value.n);
    const body = fromBase64(value.c);
    if (!nonce || !body || body.length < TAG_BYTES) throw new E2EError('malformed');
    const counter = nonceCounter(nonce, S2C);
    if (counter === undefined) throw new E2EError('nonce');
    if (!this.window.allows(counter)) throw new E2EError('replay');
    let plaintext: Uint8Array;
    try {
      plaintext = await this.aead.open(this.receiveKey, nonce, body, AAD);
    } catch {
      throw new E2EError('auth');
    }
    this.window.accept(counter);
    return utf8Decode(plaintext);
  }
}
