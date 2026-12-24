import type { DatabaseSync } from 'node:sqlite';
import { byHash, bySubscription, type License } from './db';
import { purchasedPlugins } from './marketplace';
import { brandingOf, isCurrent, orgByKeyHash, orgIsCurrent, recordValidation, type MspOrg } from './msp';

// Who a licence key belongs to: a subscription's licence, or (Month 16) an
// MSP client org. Both are looked up by the key's SHA-256 only.
export type Holder =
  | { kind: 'subscription'; license: License; ref: string }
  | { kind: 'org'; org: MspOrg; msp: License; ref: string };

// The seats an msp licence's own key gets on the MSP's own servers: TEAM's.
export const MSP_OWNER_SEATS = 10;

/** The current holder of a key hash, or undefined when unknown, revoked or expired. */
export function currentHolder(db: DatabaseSync, keyHash: string, now: number): Holder | undefined {
  const license = byHash(db, keyHash);
  if (license) {
    return isCurrent(license, now) ? { kind: 'subscription', license, ref: 'sub:' + license.subscription_id } : undefined;
  }
  const org = orgByKeyHash(db, keyHash);
  if (!org) return undefined;
  const msp = bySubscription(db, org.msp_subscription_id);
  return orgIsCurrent(db, org, msp, now) ? { kind: 'org', org, msp, ref: 'org:' + org.id } : undefined;
}

/**
 * The /license/validate reply for a current holder. A subscription's reply is
 * exactly what it was before Month 16 unless it bought a plugin. The daemon
 * knows four plans, so an msp licence and its client orgs answer as TEAM; a
 * client org's reply adds its org and branding and nothing about the MSP or
 * its other clients.
 */
export function validationReply(db: DatabaseSync, holder: Holder, now: Date): object {
  const bought = purchasedPlugins(db, holder.ref);
  const plugins = bought.length ? { plugins: bought } : {};
  if (holder.kind === 'org') {
    recordValidation(db, holder.org.id, now);
    return {
      valid: true, plan: 'team', validUntil: holder.msp.valid_until, seats: holder.org.seats,
      org: { id: holder.org.id, name: holder.org.display_name },
      branding: brandingOf(holder.org),
      ...plugins,
    };
  }
  const license = holder.license;
  if (license.plan === 'msp') {
    return { valid: true, plan: 'team', validUntil: license.valid_until, seats: MSP_OWNER_SEATS, ...plugins };
  }
  // The daemon accepts an optional string, not a nullable teamId. Seats
  // are null for Enterprise only (stored 0, unlimited); PRO and TEAM
  // replies are exactly what they were.
  return {
    valid: true, plan: license.plan, validUntil: license.valid_until,
    seats: license.plan === 'enterprise' ? null : license.seats,
    ...(license.team_id === null ? {} : { teamId: license.team_id }),
    ...plugins,
  };
}
