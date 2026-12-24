import { createHash, createHmac } from 'node:crypto';

// A retry can regenerate the same key without storing a usable credential in SQLite.
export function deriveKey(secret: string, subscriptionId: string): string {
  return 'vgl_' + createHmac('sha256', secret).update(subscriptionId).digest('base64url');
}

// An MSP client org's key (Month 16). The space keeps these inputs apart from
// Stripe subscription ids, which never contain one; a new version rotates it.
export function deriveOrgKey(secret: string, orgId: string, version: number): string {
  return 'vgl_' + createHmac('sha256', secret).update('msp-org ' + orgId + ' ' + version).digest('base64url');
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export function isLicenseKey(key: unknown): key is string {
  return typeof key === 'string' && key.length >= 8 && key.length <= 200 &&
    !/[^A-Za-z0-9_-]/.test(key);
}
