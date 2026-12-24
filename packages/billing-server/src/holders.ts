import type { DatabaseSync } from 'node:sqlite';
import { byHash, bySubscription, type License } from './db';
import { creditAccountByKeyHash, creditTotal, recordCreditsUsed, type CreditAccount } from './credits';
import { pendingExpertRequests } from './experts';
import { purchasedPlugins } from './marketplace';
import { brandingOf, isCurrent, orgByKeyHash, orgIsCurrent, recordOrgHealth, recordValidation, type MspOrg } from './msp';

// Who a licence key belongs to: a subscription's licence, or (Month 16) an
// MSP client org. Both are looked up by the key's SHA-256 only.
export type Holder =
  | { kind: 'subscription'; license: License; ref: string }
  | { kind: 'org'; org: MspOrg; msp: License; ref: string }
  // Part 2 feature 109: a pay-as-you-go credit account. It has no plan.
  | { kind: 'credits'; account: CreditAccount; ref: string };

// A credit account's reply is valid for this long and renewed by every
// validation: credits themselves never expire.
export const CREDITS_REPLY_DAYS = 30;

// The seats an msp licence's own key gets on the MSP's own servers: TEAM's.
export const MSP_OWNER_SEATS = 10;

/** The current holder of a key hash, or undefined when unknown, revoked or expired. */
export function currentHolder(db: DatabaseSync, keyHash: string, now: number): Holder | undefined {
  const license = byHash(db, keyHash);
  if (license) {
    return isCurrent(license, now) ? { kind: 'subscription', license, ref: 'sub:' + license.subscription_id } : undefined;
  }
  const org = orgByKeyHash(db, keyHash);
  if (!org) {
    const account = creditAccountByKeyHash(db, keyHash);
    return account ? { kind: 'credits', account, ref: 'cred:' + account.id } : undefined;
  }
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
export function validationReply(db: DatabaseSync, holder: Holder, now: Date,
    report: Record<string, unknown> = {}): object {
  if (holder.kind === 'credits') {
    // The daemon treats this as the free plan plus a credit total to spend
    // after its free quota. Its own count of used credits comes back here.
    recordCreditsUsed(db, holder.account, report.credits_used, now.toISOString());
    return {
      valid: true, plan: 'free',
      validUntil: new Date(now.getTime() + CREDITS_REPLY_DAYS * 24 * 60 * 60 * 1000).toISOString(),
      credits: { total: creditTotal(db, holder.account.id) },
    };
  }
  const bought = purchasedPlugins(db, holder.ref);
  const plugins = bought.length ? { plugins: bought } : {};
  if (holder.kind === 'org') {
    recordValidation(db, holder.org.id, now);
    // Part 2 feature 114: the client's counts, for the MSP board. Counts only.
    recordOrgHealth(db, holder.org.id, report.health_summary, now);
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
  // Part 2 feature 112: expert sessions this licence's owner asked for, which
  // the daemon shows for approval. Present only when there are some.
  const experts = pendingExpertRequests(db, license.email, now);
  return {
    valid: true, plan: license.plan, validUntil: license.valid_until,
    seats: license.plan === 'enterprise' ? null : license.seats,
    ...(license.team_id === null ? {} : { teamId: license.team_id }),
    ...plugins,
    ...(experts.length ? { expert_requests: experts } : {}),
  };
}
