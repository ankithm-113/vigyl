/**
 * End-to-end encryption between the app and the daemon (Month 10).
 *
 * The Month 10 guide's relay claimed it "never sees command content — it
 * forwards encrypted frames", but nothing encrypted anything: the relay would
 * have read every command, every line of output and every approval. This is
 * the encryption, and it is independent of the relay: the relay only ever
 * carries the existing HMAC handshake, one public nonce, and envelopes.
 *
 * ## Keys
 *
 * After the HMAC handshake succeeds (the same one a direct connection uses),
 * the daemon picks a random 32-byte server nonce and sends it in the clear.
 * Both sides then run HKDF-SHA256 with
 *
 *   ikm  = the device secret, as UTF-8 (the same bytes the HMAC uses as its key)
 *   salt = "vigyl-e2e-v1" LF clientNonce LF serverNonce
 *   info = "vigyl-e2e-v1" LF deviceId LF timestamp
 *
 * for 64 bytes: the first 32 are the client-to-server AES-256-GCM key, the
 * last 32 the server-to-client key. A key per direction means the two sides
 * can never encrypt under the same key and nonce. The relay sees both nonces
 * but not the secret, so it cannot derive either key; a fresh server nonce per
 * connection means no two sessions share keys, even for a replayed handshake.
 *
 * ## Frames
 *
 * Every frame after the server nonce is `{"v":1,"n":<b64>,"c":<b64>}`:
 * `n` is the 12-byte GCM nonce, `c` the ciphertext with its 16-byte tag. The
 * nonce is one direction byte ('C' or 'S'), three zero bytes and a 64-bit
 * big-endian counter that starts at 0 and goes up by one per frame. The
 * receiver refuses a counter it has accepted before and one more than
 * REPLAY_WINDOW behind the highest it has accepted, and only moves its window
 * after the tag verifies, so a forged frame cannot push real ones out.
 *
 * Direct LAN connections are unchanged (no envelope): older apps keep
 * working, and the relay is the only place a third party carries the bytes.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const NL = String.fromCharCode(10);

export const E2E_VERSION = 1;
export const E2E_LABEL = 'vigyl-e2e-v1';
/** How far behind the highest accepted counter a frame may still arrive. */
export const REPLAY_WINDOW = 32;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
export const SERVER_NONCE_BYTES = 32;
/** Counters stop well before 2^53, where a JS number stops being exact. */
export const MAX_COUNTER = 2 ** 48;

export type E2ERole = 'client' | 'server';
export type E2EFailure = 'malformed' | 'version' | 'nonce' | 'replay' | 'auth' | 'exhausted';

export class E2EError extends Error {
  constructor(readonly reason: E2EFailure) {
    super('E2E frame refused: ' + reason);
    this.name = 'E2EError';
  }
}

export interface HandshakeFacts {
  /** The device secret exactly as the HMAC uses it. */
  secret: string;
  deviceId: string;
  /** The handshake's timestamp header, as sent. */
  timestamp: string;
  /** The handshake's nonce header, as sent. */
  clientNonce: string;
  /** The daemon's random nonce for this connection (base64url). */
  serverNonce: string;
}

export interface SessionKeys {
  clientToServer: Buffer;
  serverToClient: Buffer;
}

export function deriveSessionKeys(facts: HandshakeFacts): SessionKeys {
  const ikm = Buffer.from(facts.secret, 'utf8');
  const salt = Buffer.from([E2E_LABEL, facts.clientNonce, facts.serverNonce].join(NL), 'utf8');
  const info = Buffer.from([E2E_LABEL, facts.deviceId, facts.timestamp].join(NL), 'utf8');
  const okm = Buffer.from(hkdfSync('sha256', ikm, salt, info, 64));
  return { clientToServer: okm.subarray(0, 32), serverToClient: okm.subarray(32, 64) };
}

/** A fresh server nonce: 32 random bytes, base64url. */
export function makeServerNonce(): string {
  return randomBytes(SERVER_NONCE_BYTES).toString('base64url');
}

const SERVER_NONCE_PATTERN = new RegExp('^[A-Za-z0-9_-]{43}$');

export function isServerNonce(value: unknown): value is string {
  return typeof value === 'string' && SERVER_NONCE_PATTERN.test(value);
}

/** The one plaintext frame the daemon sends after the handshake. */
export function e2eInitFrame(serverNonce: string): string {
  return JSON.stringify({ type: 'e2e', v: E2E_VERSION, nonce: serverNonce });
}

export function parseE2EInit(raw: string): string | undefined {
  try {
    const value = JSON.parse(raw) as { type?: unknown; v?: unknown; nonce?: unknown };
    if (value === null || typeof value !== 'object') return undefined;
    if (value.type !== 'e2e' || value.v !== E2E_VERSION || !isServerNonce(value.nonce)) return undefined;
    return value.nonce;
  } catch {
    return undefined;
  }
}

const BASE64_PATTERN = new RegExp('^[A-Za-z0-9+/]*={0,2}$');

/** Strict base64: canonical padding only, so one frame has one spelling. */
export function decodeBase64(text: unknown): Buffer | undefined {
  if (typeof text !== 'string' || text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) return undefined;
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : undefined;
}

const DIRECTION: Record<'c2s' | 's2c', number> = { c2s: 0x43, s2c: 0x53 };

export function frameNonce(direction: 'c2s' | 's2c', counter: number): Buffer {
  const nonce = Buffer.alloc(NONCE_BYTES);
  nonce[0] = DIRECTION[direction];
  nonce.writeUInt32BE(Math.floor(counter / 2 ** 32), 4);
  nonce.writeUInt32BE(counter % 2 ** 32, 8);
  return nonce;
}

/** The counter in a nonce for this direction, or undefined if it is not one of ours. */
export function nonceCounter(nonce: Buffer, direction: 'c2s' | 's2c'): number | undefined {
  if (nonce.length !== NONCE_BYTES) return undefined;
  if (nonce[0] !== DIRECTION[direction] || nonce[1] !== 0 || nonce[2] !== 0 || nonce[3] !== 0) return undefined;
  const counter = nonce.readUInt32BE(4) * 2 ** 32 + nonce.readUInt32BE(8);
  return counter < MAX_COUNTER ? counter : undefined;
}

/**
 * Which counters have been accepted. A counter is new if it is above the
 * highest seen, or within the window below it and not seen yet.
 */
export class ReplayWindow {
  private highest = -1;
  private readonly seen = new Set<number>();

  constructor(private readonly size: number = REPLAY_WINDOW) {}

  allows(counter: number): boolean {
    if (counter > this.highest) return true;
    if (counter <= this.highest - this.size) return false;
    return !this.seen.has(counter);
  }

  /** Call only after the frame's tag verified. */
  accept(counter: number): void {
    this.seen.add(counter);
    if (counter > this.highest) this.highest = counter;
    for (const old of this.seen) if (old <= this.highest - this.size) this.seen.delete(old);
  }
}

const AAD = Buffer.from(E2E_LABEL, 'utf8');

export interface Envelope {
  v: number;
  n: string;
  c: string;
}

/** True for anything shaped like an envelope (it says nothing about the contents). */
export function looksLikeEnvelope(raw: string): boolean {
  try {
    const value = JSON.parse(raw) as Partial<Envelope>;
    return value !== null && typeof value === 'object' && typeof value.n === 'string' && typeof value.c === 'string';
  } catch {
    return false;
  }
}

/**
 * One side of one connection. `seal` turns a frame into an envelope, `open`
 * an envelope back into the frame, or throws E2EError.
 */
export class E2ESession {
  private readonly sendKey: Buffer;
  private readonly receiveKey: Buffer;
  private readonly sendDirection: 'c2s' | 's2c';
  private readonly receiveDirection: 'c2s' | 's2c';
  private sendCounter = 0;
  private readonly window = new ReplayWindow();

  constructor(keys: SessionKeys, role: E2ERole) {
    if (role === 'client') {
      this.sendKey = keys.clientToServer;
      this.receiveKey = keys.serverToClient;
      this.sendDirection = 'c2s';
      this.receiveDirection = 's2c';
    } else {
      this.sendKey = keys.serverToClient;
      this.receiveKey = keys.clientToServer;
      this.sendDirection = 's2c';
      this.receiveDirection = 'c2s';
    }
  }

  static fromHandshake(facts: HandshakeFacts, role: E2ERole): E2ESession {
    return new E2ESession(deriveSessionKeys(facts), role);
  }

  seal(plaintext: string): string {
    if (this.sendCounter >= MAX_COUNTER) throw new E2EError('exhausted');
    const nonce = frameNonce(this.sendDirection, this.sendCounter++);
    const cipher = createCipheriv('aes-256-gcm', this.sendKey, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(AAD);
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    const envelope: Envelope = { v: E2E_VERSION, n: nonce.toString('base64'), c: body.toString('base64') };
    return JSON.stringify(envelope);
  }

  open(raw: string): string {
    let value: Partial<Envelope>;
    try {
      value = JSON.parse(raw) as Partial<Envelope>;
    } catch {
      throw new E2EError('malformed');
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new E2EError('malformed');
    if (typeof value.n !== 'string' || typeof value.c !== 'string') throw new E2EError('malformed');
    if (value.v !== E2E_VERSION) throw new E2EError('version');
    const nonce = decodeBase64(value.n);
    const body = decodeBase64(value.c);
    if (!nonce || !body || body.length < TAG_BYTES) throw new E2EError('malformed');
    const counter = nonceCounter(nonce, this.receiveDirection);
    if (counter === undefined) throw new E2EError('nonce');
    if (!this.window.allows(counter)) throw new E2EError('replay');

    let plaintext: string;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.receiveKey, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(AAD);
      decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
      plaintext = Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]).toString('utf8');
    } catch {
      throw new E2EError('auth');
    }
    this.window.accept(counter);
    return plaintext;
  }
}
