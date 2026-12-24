import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { isValidAdminKey } from './config';
import { affiliatePayoutsReport, isAffiliateId, recordAffiliatePayout } from './affiliates';
import { payoutsReport } from './marketplace';
import { approveApplication, isApplicationId, mailProgramLicence, programsReport, rejectApplication } from './programs';
import type { Dependencies } from './webhook';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const FAILURE_LIMIT = 10;

function digest(key: string): Buffer {
  return createHash('sha256').update(key).digest();
}

type SendJson = (response: ServerResponse, status: number, body: object) => void;

export const ADMIN_PATHS = ['/admin/metrics', '/admin/payouts', '/admin/programs', '/admin/affiliates'];

// Part 2: the admin's write actions. Approving a programme application issues
// a free licence; recording an affiliate payout only notes one made by hand.
const PROGRAM_ACTION = new RegExp('^/admin/programs/(app_[A-Za-z0-9_-]{16})/(approve|reject)$');
const PAYOUT_ACTION = new RegExp('^/admin/affiliates/(af_[A-Za-z0-9_-]{16})/payouts$');

export function isAdminPost(path: string | undefined): boolean {
  const bare = path?.split('?', 1)[0] ?? '';
  return PROGRAM_ACTION.test(bare) || PAYOUT_ACTION.test(bare);
}

export function createAdminHandler({ config, db, clock, mailer }: Dependencies, json: SendJson,
    readBody: (request: IncomingMessage) => Promise<Buffer> = async () => Buffer.alloc(0)) {
  if (!isValidAdminKey(config.adminKey)) return;
  const expected = digest(config.adminKey);
  // One rolling window for all clients. Keep at most ten timestamps.
  let failures: number[] = [];
  let blockedUntil = 0;

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const now = clock();
    const time = now.getTime();
    if (time < blockedUntil) {
      response.setHeader('Retry-After', Math.ceil((blockedUntil - time) / 1000));
      json(response, 429, { error: 'Too many requests' });
      return;
    }

    const header = request.headers.authorization;
    const key = header?.startsWith('Bearer ') ? header.slice(7) : '';
    if (!timingSafeEqual(digest(key), expected)) {
      failures = failures.filter(at => at > time - MINUTE);
      failures.push(time);
      if (failures.length === FAILURE_LIMIT) {
        blockedUntil = time + MINUTE;
        failures = [];
      }
      response.setHeader('WWW-Authenticate', 'Bearer');
      json(response, 401, { error: 'unauthorized' });
      return;
    }
    // The same key and lockout for both reports. Payouts only reports what is
    // owed: paying authors stays a manual step outside this server.
    const path = request.url?.split('?', 1)[0] ?? '';
    if (request.method === 'POST') {
      const program = PROGRAM_ACTION.exec(path);
      if (program && isApplicationId(program[1])) {
        if (program[2] === 'reject') {
          const rejected = rejectApplication(db, program[1], now);
          json(response, rejected ? 200 : 409, rejected ? { ok: true } : { error: 'That application is not pending' });
          return;
        }
        const license = approveApplication(db, config, program[1], 'admin', now);
        if (!license) {
          json(response, 409, { error: 'That application is not pending' });
          return;
        }
        const sent = await mailProgramLicence(db, config, mailer, license, now);
        json(response, 200, { ok: true, valid_until: license.valid_until, key_sent: sent });
        return;
      }
      const payout = PAYOUT_ACTION.exec(path);
      if (payout && isAffiliateId(payout[1])) {
        let body: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse((await readBody(request)).toString('utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
        } catch {
          // An unreadable body is answered like a wrong shape below.
        }
        const result = recordAffiliatePayout(db, payout[1], body, now.toISOString());
        json(response, result.ok ? 200 : result.status, result.ok ? { ok: true } : { error: result.error });
        return;
      }
      json(response, 404, { error: 'Not found' });
      return;
    }
    json(response, 200, path === '/admin/payouts' ? payoutsReport(db, now)
      : path === '/admin/programs' ? programsReport(db, now)
      : path === '/admin/affiliates' ? affiliatePayoutsReport(db, now) : metrics(db, now));
  };
}

function metrics(db: DatabaseSync, now: Date) {
  // Webhooks store UTC ISO strings with milliseconds, so text ordering is chronological.
  const generated = now.toISOString();
  const offset = (days: number) => new Date(now.getTime() + days * DAY).toISOString();
  const counts = db.prepare(`
    WITH licences AS (
      SELECT plan, seats, valid_until, email_sent, created_at,
             active = 1 AND valid_until > $now AS current
      FROM licenses
    )
    SELECT count(*) FILTER (WHERE current) AS active,
           count(*) FILTER (WHERE NOT current) AS inactive,
           count(*) FILTER (WHERE current AND plan = 'pro') AS pro_active,
           coalesce(sum(seats) FILTER (WHERE current AND plan = 'pro'), 0) AS pro_seats,
           count(*) FILTER (WHERE current AND plan = 'team') AS team_active,
           coalesce(sum(seats) FILTER (WHERE current AND plan = 'team'), 0) AS team_seats,
           count(*) FILTER (WHERE current AND plan = 'enterprise') AS enterprise_active,
           count(*) FILTER (WHERE current AND plan = 'msp') AS msp_active,
           count(*) FILTER (WHERE current AND valid_until <= $week) AS expiring,
           count(*) FILTER (WHERE current AND email_sent = 0) AS unsent,
           count(*) FILTER (WHERE created_at BETWEEN $monthAgo AND $now) AS new_licences,
           (SELECT count(*) FROM stripe_events WHERE processed_at BETWEEN $dayAgo AND $now) AS events,
           (SELECT count(*) FROM msp_orgs) AS msp_orgs,
           (SELECT count(*) FROM msp_orgs o JOIN licenses l ON l.subscription_id = o.msp_subscription_id
             WHERE o.active = 1 AND l.plan = 'msp' AND l.active = 1 AND l.valid_until > $now) AS msp_orgs_active
    FROM licences
  `).get({ $now: generated, $week: offset(7), $monthAgo: offset(-30), $dayAgo: offset(-1) })!;

  return {
    licences: { active: counts.active, inactive: counts.inactive },
    by_plan: {
      pro: { active: counts.pro_active, seats: counts.pro_seats },
      team: { active: counts.team_active, seats: counts.team_seats },
      // Enterprise seats are unlimited (stored 0), so there is no sum to report.
      enterprise: { active: counts.enterprise_active, seats: null },
      // An msp licence's seats are client orgs, counted below instead.
      msp: { active: counts.msp_active },
    },
    // Client orgs of MSP accounts: all of them, and those switched on under a current msp licence.
    msp_orgs: { total: counts.msp_orgs, active: counts.msp_orgs_active },
    expiring_within_7_days: counts.expiring,
    email_not_sent: counts.unsent,
    new_last_30_days: counts.new_licences,
    stripe_events_last_24h: counts.events,
    generated_at: generated,
    note: 'Revenue is in the Stripe dashboard; prices live only in Stripe.',
  };
}
