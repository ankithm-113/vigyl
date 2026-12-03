import { createHash, createHmac } from 'node:crypto';

// A retry can regenerate the same key without storing a usable credential in SQLite.
export function deriveKey(secret: string, subscriptionId: string): string {
  return 'vgl_' + createHmac('sha256', secret).update(subscriptionId).digest('base64url');
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function isLicenseKey(key: unknown): key is string {
  return typeof key === 'string' && key.length >= 8 && key.length <= 200 &&
    !/[^A-Za-z0-9_-]/.test(key);
}
