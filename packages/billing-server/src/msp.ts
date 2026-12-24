import { createHmac, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config';
import { transaction, type License } from './db';
import { deriveOrgKey, hashKey } from './keys';
import { purchasedPlugins } from './marketplace';
import { portalCookieName, readPortalSession, sameSecret, type Session } from './portal';
import type { Dependencies, Mailer } from './webhook';

// MSP mode (Month 16 feature 57): orgs above teams. An msp licence (the msp
// plan) owns up to `seats` client orgs; each has its own licence key, seats and
// branding. The API is JSON under /account/msp and accepts only a customer
// portal session whose verified GitHub emails include the msp licence's email.
// One MSP can never name another's org: every org lookup is scoped to the
// session's own msp licences, and an org it does not own is a plain 404.
// Client keys are never in a response: they are mailed to the msp licence's
// email, like every other key this server issues.

export const MAX_DISPLAY_NAME = 80;
export const MAX_LOGO_URL = 512;
export const MAX_ORG_SEATS = 1000;
export const ROTATE_LIMIT = 3;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ACCENT = new RegExp('^#[0-9a-fA-F]{6}$');
const ORG_ID = new RegExp('^org_[A-Za-z0-9_-]{16}$');

export interface MspOrg {
  id: string;
  msp_subscription_id: string;
  display_name: string;
  logo_url: string | null;
  accent_color: string | null;
  seats: number;
  key_hash: string;
  key_version: number;
  active: number;
  created_at: string;
  updated_at: string;
}

export interface Branding {
  display_name: string;
  logo_url?: string;
  accent_color?: string;
}

export function isOrgId(value: unknown): value is string {
  return typeof value === 'string' && ORG_ID.test(value);
}

// Printable text only: no C0 or C1 control characters, no DEL, no padding.
export function isDisplayName(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length > MAX_DISPLAY_NAME || value.trim() !== value) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

/** The normalised https URL, or undefined. No credentials, at most MAX_LOGO_URL long. */
export function logoUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.length || value.length > MAX_LOGO_URL) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return undefined;
  return url.href.length <= MAX_LOGO_URL ? url.href : undefined;
}

export function isAccentColor(value: unknown): value is string {
  return typeof value === 'string' && ACCENT.test(value);
}

export function brandingOf(org: Pick<MspOrg, 'display_name' | 'logo_url' | 'accent_color'>): Branding {
  return {
    display_name: org.display_name,
    ...(org.logo_url ? { logo_url: org.logo_url } : {}),
    ...(org.accent_color ? { accent_color: org.accent_color } : {}),
  };
}

export interface OrgFields {
  display_name?: string;
  logo_url?: string | null;
  accent_color?: string | null;
  seats?: number;
  active?: boolean;
}

/**
 * Checks a create (every required field) or an update (only the fields sent).
 * null clears the logo or the colour. Errors are fixed text: the submitted
 * value is never echoed back.
 */
export function parseOrgFields(body: Record<string, unknown>, update: boolean):
    { ok: true; fields: OrgFields } | { ok: false; error: string } {
  const fields: OrgFields = {};
  if (body.display_name !== undefined || !update) {
    if (!isDisplayName(body.display_name)) {
      return { ok: false, error: 'display_name must be 1-' + MAX_DISPLAY_NAME + ' printable characters' };
    }
    fields.display_name = body.display_name;
  }
  if (body.logo_url === null) fields.logo_url = null;
  else if (body.logo_url !== undefined) {
    const url = logoUrl(body.logo_url);
    if (!url) return { ok: false, error: 'logo_url must be an https URL of at most ' + MAX_LOGO_URL + ' characters' };
    fields.logo_url = url;
  }
  if (body.accent_color === null) fields.accent_color = null;
  else if (body.accent_color !== undefined) {
    if (!isAccentColor(body.accent_color)) return { ok: false, error: 'accent_color must be #rrggbb' };
    fields.accent_color = body.accent_color.toLowerCase();
  }
  if (body.seats !== undefined) {
    const seats = body.seats;
    if (typeof seats !== 'number' || !Number.isSafeInteger(seats) || seats < 1 || seats > MAX_ORG_SEATS) {
      return { ok: false, error: 'seats must be a whole number from 1 to ' + MAX_ORG_SEATS };
    }
    fields.seats = seats;
  } else if (!update) {
    fields.seats = 1;
  }
  if (body.active !== undefined) {
    if (!update || typeof body.active !== 'boolean') return { ok: false, error: 'active must be true or false' };
    fields.active = body.active;
  }
  return { ok: true, fields };
}

export const isCurrent = (license: Pick<License, 'active' | 'valid_until'>, now: number) =>
  !!license.active && Date.parse(license.valid_until) > now;

/**
 * Is this client org's licence valid now? Its own switch, its MSP's licence,
 * and its place within the MSP's org limit: when the MSP lowers its quantity,
 * the orgs it created last stop validating first.
 */
export function orgIsCurrent(db: DatabaseSync, org: MspOrg, msp: License | undefined, now: number): msp is License {
  if (!org.active || !msp || msp.plan !== 'msp' || !isCurrent(msp, now)) return false;
  const { n } = db.prepare(`SELECT count(*) AS n FROM msp_orgs WHERE msp_subscription_id = ? AND active = 1
      AND (created_at < ? OR (created_at = ? AND id < ?))`)
    .get(msp.subscription_id, org.created_at, org.created_at, org.id) as { n: number };
  return n < msp.seats;
}

export function orgByKeyHash(db: DatabaseSync, keyHash: string): MspOrg | undefined {
  return db.prepare('SELECT * FROM msp_orgs WHERE key_hash = ?').get(keyHash) as MspOrg | undefined;
}

// Counts only; one row per org and UTC day.
export function recordValidation(db: DatabaseSync, orgId: string, now: Date): void {
  db.prepare(`INSERT INTO msp_validations (org_id, day, count) VALUES (?, ?, 1)
    ON CONFLICT(org_id, day) DO UPDATE SET count = count + 1`).run(orgId, now.toISOString().slice(0, 10));
}

// Part 2 feature 114: the MSP client health board.

export const MAX_HEALTH_COUNT = 100_000;
// A daemon re-validates at least daily, so a day and a bit is normal.
export const AMBER_AFTER_MS = 26 * HOUR;
export const RED_AFTER_MS = 72 * HOUR;

export interface OrgHealth {
  last_validated_at: string;
  open_incidents: number | null;
  failed_checks: number | null;
  reported_at: string | null;
}

function healthCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_HEALTH_COUNT
    ? value : undefined;
}

/**
 * Store a client org's validation time and, when its daemon sent them, its
 * counts. Only the two integers are read from health_summary: any other
 * field (a hostname, a message) is never stored or shown.
 */
export function recordOrgHealth(db: DatabaseSync, orgId: string, summary: unknown, now: Date): void {
  const body = summary && typeof summary === 'object' && !Array.isArray(summary) ? summary as Record<string, unknown> : {};
  const incidents = healthCount(body.open_incidents);
  const failed = healthCount(body.failed_checks);
  const at = now.toISOString();
  if (incidents === undefined || failed === undefined) {
    db.prepare(`INSERT INTO msp_org_health (org_id, last_validated_at) VALUES (?, ?)
      ON CONFLICT(org_id) DO UPDATE SET last_validated_at = excluded.last_validated_at`).run(orgId, at);
    return;
  }
  db.prepare(`INSERT INTO msp_org_health (org_id, last_validated_at, open_incidents, failed_checks, reported_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(org_id) DO UPDATE SET last_validated_at = excluded.last_validated_at,
    open_incidents = excluded.open_incidents, failed_checks = excluded.failed_checks, reported_at = excluded.reported_at`)
    .run(orgId, at, incidents, failed, at);
}

export type BoardStatus = 'green' | 'amber' | 'red' | 'off';

/**
 * Red: never seen, silent for over 72 hours, or open incidents. Amber: silent
 * for over 26 hours, or failed checks. Green otherwise. An org switched off
 * (or past its MSP's org limit) is 'off'.
 */
export function boardStatus(health: OrgHealth | undefined, now: number, current: boolean):
    { status: BoardStatus; reason: string } {
  if (!current) return { status: 'off', reason: 'licence not active' };
  if (!health) return { status: 'red', reason: 'never validated' };
  const age = now - Date.parse(health.last_validated_at);
  if (!(age <= RED_AFTER_MS)) return { status: 'red', reason: 'no validation for over 72 hours' };
  if ((health.open_incidents ?? 0) > 0) return { status: 'red', reason: 'open incidents' };
  if (age > AMBER_AFTER_MS) return { status: 'amber', reason: 'no validation for over 26 hours' };
  if ((health.failed_checks ?? 0) > 0) return { status: 'amber', reason: 'failed checks' };
  return { status: 'green', reason: health.reported_at ? 'healthy' : 'validating; no counts reported' };
}

export function orgHealth(db: DatabaseSync, orgId: string): OrgHealth | undefined {
  return db.prepare('SELECT last_validated_at, open_incidents, failed_checks, reported_at FROM msp_org_health WHERE org_id = ?')
    .get(orgId) as OrgHealth | undefined;
}

const MONTH = new RegExp('^[0-9]{4}-(0[1-9]|1[0-2])$');

export interface ReportRow {
  org: string;
  status: BoardStatus;
  reason: string;
  last_validated_at: string;
  open_incidents: string;
  failed_checks: string;
  validations: number;
  days_validated: number;
  key_rotations: number;
  renews: string;
}

// A spreadsheet runs a cell that starts with = + - @ (or a tab or CR) as a formula.
function csvCell(value: string | number): string {
  let text = String(value);
  if (/^[=+@-]/.test(text) || text.startsWith(String.fromCharCode(9)) || text.startsWith(String.fromCharCode(13))) {
    text = "'" + text;
  }
  return /[",]/.test(text) || text.includes(String.fromCharCode(10)) || text.includes(String.fromCharCode(13))
    ? '"' + text.replaceAll('"', '""') + '"' : text;
}

const REPORT_COLUMNS: (keyof ReportRow)[] = ['org', 'status', 'reason', 'last_validated_at', 'open_incidents',
  'failed_checks', 'validations', 'days_validated', 'key_rotations', 'renews'];

export function reportCsv(rows: ReportRow[]): string {
  const NL = String.fromCharCode(13, 10);
  return [REPORT_COLUMNS.join(','), ...rows.map(row => REPORT_COLUMNS.map(column => csvCell(row[column])).join(','))]
    .join(NL) + NL;
}

// Markdown table cells: no pipes, no line breaks, no HTML.
function mdCell(value: string | number): string {
  return String(value).replaceAll('|', '/').replaceAll('<', '(').replaceAll('>', ')');
}

export function reportMarkdown(month: string, rows: ReportRow[], generated: string): string {
  const NL = String.fromCharCode(10);
  const counts = { green: 0, amber: 0, red: 0, off: 0 };
  for (const row of rows) counts[row.status]++;
  return [
    '# Client health report, ' + month,
    '',
    'Generated ' + generated + '. ' + rows.length + ' client orgs: ' + counts.green + ' green, ' + counts.amber +
      ' amber, ' + counts.red + ' red, ' + counts.off + ' off.',
    '',
    '| Client | Status | Why | Last validated | Open incidents | Failed checks | Validations | Days seen | Key rotations | Renews |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map(row => '| ' + REPORT_COLUMNS.map(column => mdCell(row[column])).join(' | ') + ' |'),
    '',
    'Counts are what each client server reported with its licence check. No hostnames are collected.',
    '',
  ].join(NL);
}

function sendOrgKey(config: Config, mailer: Mailer, msp: License, org: MspOrg, key: string): Promise<unknown> {
  return mailer.sendMail({
    from: config.mailFrom,
    // Always the address on the msp licence, never one from a request.
    to: msp.email,
    subject: 'Vigyl client licence for ' + org.display_name,
    text: [
      'A licence key for your client org "' + org.display_name + '":',
      '',
      '  ' + key,
      '',
      "Activate it on the client's server:",
      '  vigyl license activate ' + key,
      '',
      'Rotating the key in the MSP API stops this one at once.',
      'Docs: https://vigyl.dev/docs',
      '',
      '- Ankith, Nulldesk',
    ].join(String.fromCharCode(10)),
  });
}

export function orgView(org: MspOrg) {
  return {
    id: org.id,
    display_name: org.display_name,
    logo_url: org.logo_url,
    accent_color: org.accent_color,
    seats: org.seats,
    active: !!org.active,
    created_at: org.created_at,
    updated_at: org.updated_at,
  };
}

export function createMspHandler(deps: Dependencies, readBody: (request: IncomingMessage) => Promise<Buffer>) {
  const { config, db, mailer, clock } = deps;
  // Only a portal session authenticates here, so without the portal there is no API.
  if (!config.githubClientId || !config.githubClientSecret) return;
  const cookieName = portalCookieName(config);
  const origin = new URL(config.publicUrl).origin;

  function send(response: ServerResponse, status: number, body: object): void {
    response.writeHead(status, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    });
    response.end(JSON.stringify(body));
  }

  // Emails are ASCII (isEmail), so SQLite's lower() and toLowerCase() agree.
  function accounts(session: Session): License[] {
    return db.prepare(`SELECT * FROM licenses WHERE plan = 'msp' AND lower(email) IN (SELECT value FROM json_each(?))
      ORDER BY valid_until DESC, key_hash`).all(JSON.stringify(session.emails)) as unknown as License[];
  }

  // An opaque per-session name for an msp licence, as the portal names licences.
  const handle = (session: Session, license: License) =>
    createHmac('sha256', session.idHash).update('msp ' + license.subscription_id).digest('base64url');

  function orgsOf(license: License): MspOrg[] {
    return db.prepare('SELECT * FROM msp_orgs WHERE msp_subscription_id = ? ORDER BY created_at, id')
      .all(license.subscription_id) as unknown as MspOrg[];
  }

  const activeCount = (license: License) => (db.prepare(
    'SELECT count(*) AS n FROM msp_orgs WHERE msp_subscription_id = ? AND active = 1')
    .get(license.subscription_id) as { n: number }).n;

  // The org and its account, only when the account is one of this session's.
  function owned(session: Session, id: string): { org: MspOrg; account: License } | undefined {
    if (!isOrgId(id)) return undefined;
    for (const account of accounts(session)) {
      const org = db.prepare('SELECT * FROM msp_orgs WHERE id = ? AND msp_subscription_id = ?')
        .get(id, account.subscription_id) as MspOrg | undefined;
      if (org) return { org, account };
    }
    return undefined;
  }

  const refetch = (id: string) => db.prepare('SELECT * FROM msp_orgs WHERE id = ?').get(id) as unknown as MspOrg;

  async function mailKey(response: ServerResponse, status: number, account: License, org: MspOrg): Promise<void> {
    try {
      await sendOrgKey(config, mailer, account, org, deriveOrgKey(config.licenseKeySecret, org.id, org.key_version));
    } catch {
      console.error('MSP client key email delivery failed');
      send(response, 502, { error: 'The key could not be emailed. Rotate it to send a new one.', org: orgView(org) });
      return;
    }
    send(response, status, { org: orgView(org), key_sent_to: account.email });
  }

  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    let url: URL;
    try {
      url = new URL(request.url ?? '', 'http://x');
    } catch {
      return false;
    }
    if (url.pathname !== '/account/msp' && !url.pathname.startsWith('/account/msp/')) return false;
    const parts = url.pathname.split('/').slice(3);
    const route = request.method === 'GET' && url.pathname === '/account/msp' ? 'list'
      : request.method === 'POST' && parts.length === 1 && parts[0] === 'orgs' ? 'create'
      : request.method === 'POST' && parts.length === 2 && parts[0] === 'orgs' ? 'update'
      : request.method === 'POST' && parts.length === 3 && parts[0] === 'orgs' && parts[2] === 'rotate' ? 'rotate'
      : request.method === 'GET' && parts.length === 3 && parts[0] === 'orgs' && parts[2] === 'usage' ? 'usage'
      : request.method === 'GET' && parts.length === 1 && parts[0] === 'board' ? 'board'
      : request.method === 'GET' && parts.length === 1 && parts[0] === 'report' ? 'report'
      : undefined;
    if (!route) {
      send(response, 404, { error: 'Not found' });
      return true;
    }
    const now = clock();
    const time = now.getTime();

    let body: Record<string, unknown> = {};
    if (request.method === 'POST') {
      const raw = await readBody(request);
      // A cross-site page cannot send this JSON without a preflight this
      // server never answers, and browsers send Origin on every POST.
      const sent = request.headers.origin;
      if (sent !== undefined && sent !== origin) {
        send(response, 403, { error: 'This request came from another site and was refused' });
        return true;
      }
      if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        send(response, 415, { error: 'Send JSON' });
        return true;
      }
      try {
        const parsed: unknown = JSON.parse(raw.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        body = parsed as Record<string, unknown>;
      } catch {
        send(response, 400, { error: 'Send a JSON object' });
        return true;
      }
    }

    const session = readPortalSession(db, request, cookieName, time);
    if (!session) {
      send(response, 401, { error: 'Sign in at /account first' });
      return true;
    }
    if (request.method === 'POST') {
      const csrf = request.headers['x-csrf-token'];
      if (typeof csrf !== 'string' || !sameSecret(csrf, session.csrf)) {
        send(response, 403, { error: 'Missing or expired X-CSRF-Token: read it again from GET /account/msp' });
        return true;
      }
    }

    if (route === 'list') {
      send(response, 200, {
        csrf: session.csrf,
        accounts: accounts(session).map(account => ({
          account: handle(session, account),
          active: isCurrent(account, time),
          valid_until: account.valid_until.slice(0, 10),
          org_limit: account.seats,
          orgs_active: activeCount(account),
          orgs: orgsOf(account).map(orgView),
        })),
      });
      return true;
    }

    if (route === 'board' || route === 'report') {
      // The board is always now; only the report takes a month.
      const month = (route === 'report' ? url.searchParams.get('month') : null) ?? now.toISOString().slice(0, 7);
      const format = url.searchParams.get('format') ?? 'csv';
      if (route === 'report' && (!MONTH.test(month) || (format !== 'csv' && format !== 'md'))) {
        send(response, 400, { error: 'Use ?month=YYYY-MM&format=csv or format=md' });
        return true;
      }
      const start = Date.parse(month + '-01T00:00:00.000Z');
      const end = new Date(start);
      end.setUTCMonth(end.getUTCMonth() + 1);
      const rows: (ReportRow & { id: string; account: string })[] = [];
      for (const account of accounts(session)) {
        for (const org of orgsOf(account)) {
          const health = orgHealth(db, org.id);
          const verdict = boardStatus(health, time, orgIsCurrent(db, org, account, time));
          const seen = db.prepare(`SELECT coalesce(sum(count), 0) AS total, count(*) AS days FROM msp_validations
            WHERE org_id = ? AND day >= ? AND day < ?`).get(org.id, month + '-01', end.toISOString().slice(0, 10)) as
            { total: number; days: number };
          const rotations = (db.prepare('SELECT count(*) AS n FROM msp_rotations WHERE org_id = ? AND at >= ? AND at < ?')
            .get(org.id, start, end.getTime()) as { n: number }).n;
          rows.push({
            id: org.id, account: handle(session, account), org: org.display_name, ...verdict,
            last_validated_at: health?.last_validated_at ?? '',
            open_incidents: health?.open_incidents === null || health === undefined ? '' : String(health.open_incidents),
            failed_checks: health?.failed_checks === null || health === undefined ? '' : String(health.failed_checks),
            validations: seen.total, days_validated: seen.days, key_rotations: rotations,
            renews: account.valid_until.slice(0, 10),
          });
        }
      }
      if (route === 'board') {
        send(response, 200, { generated_at: now.toISOString(), orgs: rows.map(row => ({
          id: row.id, account: row.account, display_name: row.org, status: row.status, reason: row.reason,
          last_validated_at: row.last_validated_at || null,
          open_incidents: row.open_incidents === '' ? null : Number(row.open_incidents),
          failed_checks: row.failed_checks === '' ? null : Number(row.failed_checks),
          renews: row.renews,
        })) });
        return true;
      }
      const plain = rows.map(({ id: _id, account: _account, ...row }) => row);
      const csv = format === 'csv';
      response.writeHead(200, {
        'Content-Type': csv ? 'text/csv; charset=utf-8' : 'text/markdown; charset=utf-8',
        'Content-Disposition': 'attachment; filename="vigyl-clients-' + month + (csv ? '.csv"' : '.md"'),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      });
      response.end(csv ? reportCsv(plain) : reportMarkdown(month, plain, now.toISOString()));
      return true;
    }

    if (route === 'create') {
      const account = typeof body.account === 'string'
        ? accounts(session).find(candidate => sameSecret(handle(session, candidate), body.account as string))
        : undefined;
      if (!account) {
        send(response, 404, { error: 'No such MSP account on this sign-in' });
        return true;
      }
      if (!isCurrent(account, time)) {
        send(response, 403, { error: 'This MSP subscription is not active' });
        return true;
      }
      const parsed = parseOrgFields(body, false);
      if (!parsed.ok) {
        send(response, 400, { error: parsed.error });
        return true;
      }
      const fields = parsed.fields;
      const id = 'org_' + randomBytes(12).toString('base64url');
      const at = now.toISOString();
      const created = transaction(db, () => {
        if (activeCount(account) >= account.seats) return false;
        db.prepare(`INSERT INTO msp_orgs (id, msp_subscription_id, display_name, logo_url, accent_color, seats,
            key_hash, key_version, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`)
          .run(id, account.subscription_id, fields.display_name!, fields.logo_url ?? null, fields.accent_color ?? null,
            fields.seats!, hashKey(deriveOrgKey(config.licenseKeySecret, id, 1)), at, at);
        return true;
      });
      if (!created) {
        send(response, 409, { error: 'Every client org on this plan is in use (' + account.seats + ')' });
        return true;
      }
      await mailKey(response, 201, account, refetch(id));
      return true;
    }

    const found = owned(session, parts[1] ?? '');
    if (!found) {
      send(response, 404, { error: 'No such client org on this sign-in' });
      return true;
    }
    const { org, account } = found;

    if (route === 'usage') {
      const since = new Date(time - 29 * DAY).toISOString().slice(0, 10);
      const validations = db.prepare(`SELECT coalesce(sum(count), 0) AS total, count(*) AS days
        FROM msp_validations WHERE org_id = ? AND day >= ?`).get(org.id, since) as { total: number; days: number };
      const rotations = (db.prepare('SELECT count(*) AS n FROM msp_rotations WHERE org_id = ? AND at > ?')
        .get(org.id, time - 30 * DAY) as { n: number }).n;
      send(response, 200, {
        org: org.id,
        active: !!org.active,
        seats: org.seats,
        validations_last_30_days: validations.total,
        days_validated_last_30_days: validations.days,
        key_rotations_last_30_days: rotations,
        plugins_purchased: purchasedPlugins(db, 'org:' + org.id).length,
      });
      return true;
    }

    if (!isCurrent(account, time)) {
      send(response, 403, { error: 'This MSP subscription is not active' });
      return true;
    }

    if (route === 'update') {
      const parsed = parseOrgFields(body, true);
      if (!parsed.ok) {
        send(response, 400, { error: parsed.error });
        return true;
      }
      const fields = parsed.fields;
      const updated = transaction(db, () => {
        if (fields.active === true && !org.active && activeCount(account) >= account.seats) return false;
        db.prepare(`UPDATE msp_orgs SET display_name = ?, logo_url = ?, accent_color = ?, seats = ?, active = ?,
            updated_at = ? WHERE id = ? AND msp_subscription_id = ?`)
          .run(fields.display_name ?? org.display_name,
            fields.logo_url === undefined ? org.logo_url : fields.logo_url,
            fields.accent_color === undefined ? org.accent_color : fields.accent_color,
            fields.seats ?? org.seats, fields.active === undefined ? org.active : fields.active ? 1 : 0,
            now.toISOString(), org.id, account.subscription_id);
        return true;
      });
      if (!updated) {
        send(response, 409, { error: 'Every client org on this plan is in use (' + account.seats + ')' });
        return true;
      }
      send(response, 200, { org: orgView(refetch(org.id)) });
      return true;
    }

    // rotate: a new version, so the old key stops validating at once.
    if (!org.active) {
      send(response, 409, { error: 'Turn this client org on before rotating its key' });
      return true;
    }
    db.prepare('DELETE FROM msp_rotations WHERE at <= ?').run(time - 30 * DAY);
    const recent = (db.prepare('SELECT count(*) AS n FROM msp_rotations WHERE org_id = ? AND at > ?')
      .get(org.id, time - HOUR) as { n: number }).n;
    if (recent >= ROTATE_LIMIT) {
      send(response, 429, { error: 'This key was rotated ' + ROTATE_LIMIT + ' times in the last hour. Try again later.' });
      return true;
    }
    const version = org.key_version + 1;
    // Counted before sending, so a failing mail server is not retried without limit.
    transaction(db, () => {
      db.prepare('INSERT INTO msp_rotations (org_id, at) VALUES (?, ?)').run(org.id, time);
      db.prepare('UPDATE msp_orgs SET key_version = ?, key_hash = ?, updated_at = ? WHERE id = ?')
        .run(version, hashKey(deriveOrgKey(config.licenseKeySecret, org.id, version)), now.toISOString(), org.id);
    });
    await mailKey(response, 200, account, refetch(org.id));
    return true;
  };
}
