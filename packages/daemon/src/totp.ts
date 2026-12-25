/**
 * TOTP second factor for step-up approvals (part 3, feature 139).
 *
 * RFC 6238 over RFC 4226 HOTP, with HMAC-SHA1, 30-second steps and 6 digits
 * (what every authenticator app does by default), node:crypto only. A code is
 * accepted for the current step and one step either side, and only once:
 * the last step used is stored per device and a code for that step or an
 * earlier one is refused, so a code seen over someone's shoulder cannot be
 * replayed, not even inside its own 30 seconds.
 *
 * One shared secret per paired device, enrolled with `vigyl device totp
 * enroll <device>` (the only time the secret is shown), kept in
 * <workspace>/.vigyl/totp.json, 0600, replaced atomically. The code is
 * checked against the secret of the device that sends the approval, never
 * another device's.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

export const TOTP_FILENAME = 'totp.json';
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Steps either side of now that are still accepted. */
export const TOTP_WINDOW = 1;
const SECRET_BYTES = 20;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const CODE_PATTERN = new RegExp('^[0-9]{6}$');
const SECRET_PATTERN = new RegExp('^[A-Z2-7]{16,128}$');

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    // Keep only the bits not yet written, so the value never overflows 32 bits.
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().split('=').join('').split(' ').join('');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error('Not base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

/** RFC 4226 HOTP: dynamic truncation of HMAC-SHA1(key, 8-byte big-endian counter). */
export function hotp(key: Buffer, counter: number, digits: number = TOTP_DIGITS): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', key).update(message).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 15;
  const binary =
    (((mac[offset] ?? 0) & 127) << 24) |
    ((mac[offset + 1] ?? 0) << 16) |
    ((mac[offset + 2] ?? 0) << 8) |
    (mac[offset + 3] ?? 0);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** RFC 6238 time step for a moment in ms. */
export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

export function totpCode(key: Buffer, nowMs: number, digits: number = TOTP_DIGITS): string {
  return hotp(key, totpStep(nowMs), digits);
}

/** The step a code matches within the window, or undefined. Every candidate is compared. */
export function matchTotp(key: Buffer, code: string, nowMs: number): number | undefined {
  if (!CODE_PATTERN.test(code)) return undefined;
  const now = totpStep(nowMs);
  const given = Buffer.from(code, 'utf8');
  let matched: number | undefined;
  for (let step = now - TOTP_WINDOW; step <= now + TOTP_WINDOW; step += 1) {
    if (step < 0) continue;
    const expected = Buffer.from(hotp(key, step), 'utf8');
    if (timingSafeEqual(expected, given) && matched === undefined) matched = step;
  }
  return matched;
}

const EntrySchema = z.strictObject({
  secret: z.string().regex(SECRET_PATTERN),
  created_at: z.iso.datetime(),
  last_step: z.number().int().min(-1),
  last_used_at: z.iso.datetime().nullable(),
});
const FileSchema = z.strictObject({ version: z.literal(1), devices: z.record(z.string().min(1).max(256), EntrySchema) });
type TotpFile = z.infer<typeof FileSchema>;

export interface TotpEnrollment {
  deviceId: string;
  /** Base32, shown once. */
  secret: string;
  /** For a QR code or an authenticator app's "enter a key" screen. */
  uri: string;
}

export interface TotpDeviceSummary {
  deviceId: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export function totpPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', TOTP_FILENAME);
}

function writeAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}

export class TotpStore {
  readonly file: string;
  private readonly now: () => number;

  constructor(workspaceRoot: string, options: { now?: () => number } = {}) {
    this.file = totpPath(workspaceRoot);
    this.now = options.now ?? Date.now;
  }

  /** A new secret for the device, replacing any earlier one. */
  enroll(deviceId: string, label = 'Vigyl'): TotpEnrollment {
    if (deviceId.trim() === '' || deviceId.length > 256) throw new Error('A device id is 1 to 256 characters.');
    const data = this.load();
    const secret = base32Encode(randomBytes(SECRET_BYTES));
    data.devices[deviceId] = { secret, created_at: new Date(this.now()).toISOString(), last_step: -1, last_used_at: null };
    writeAtomic(this.file, data);
    const account = encodeURIComponent(label + ':' + deviceId);
    const uri = 'otpauth://totp/' + account + '?secret=' + secret + '&issuer=' + encodeURIComponent(label) +
      '&algorithm=SHA1&digits=' + TOTP_DIGITS + '&period=' + TOTP_STEP_SECONDS;
    return { deviceId, secret, uri };
  }

  remove(deviceId: string): boolean {
    const data = this.load();
    if (!Object.prototype.hasOwnProperty.call(data.devices, deviceId)) return false;
    delete data.devices[deviceId];
    writeAtomic(this.file, data);
    return true;
  }

  has(deviceId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.load().devices, deviceId);
  }

  /** Enrolled devices, never their secrets. */
  list(): TotpDeviceSummary[] {
    return Object.entries(this.load().devices)
      .map(([deviceId, entry]) => ({ deviceId, createdAt: entry.created_at, lastUsedAt: entry.last_used_at }))
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  }

  /**
   * True once for a code that matches this device's secret within the window
   * and is for a later step than any code it used before. The step is stored
   * before returning, so the same code is refused the second time.
   */
  verify(deviceId: string, code: string): boolean {
    if (typeof code !== 'string' || !CODE_PATTERN.test(code)) return false;
    let data: TotpFile;
    try {
      data = this.load();
    } catch {
      return false;
    }
    const entry = Object.prototype.hasOwnProperty.call(data.devices, deviceId) ? data.devices[deviceId] : undefined;
    if (entry === undefined) return false;
    let key: Buffer;
    try {
      key = base32Decode(entry.secret);
    } catch {
      return false;
    }
    const now = this.now();
    const step = matchTotp(key, code, now);
    if (step === undefined || step <= entry.last_step) return false;
    entry.last_step = step;
    entry.last_used_at = new Date(now).toISOString();
    try {
      writeAtomic(this.file, data);
    } catch {
      // A code that could not be marked used must not count: it could be replayed.
      return false;
    }
    return true;
  }

  private load(): TotpFile {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return { version: 1, devices: {} };
    }
    try {
      const parsed = FileSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      // fall through
    }
    throw new Error(TOTP_FILENAME + ' is not valid; fix or remove it (vigyl device totp enroll writes a new one).');
  }
}
