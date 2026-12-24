import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProgramsConfig } from './business-config';
import type { Config } from './config';
import { bySubscription, transaction, type License } from './db';
import { deriveKey, hashKey } from './keys';
import { sendLicenseEmail, type Mailer } from './webhook';

// The student and open-source programme (part 2 feature 110). A signed-in
// portal user applies with one of their GitHub-verified emails:
//  - students: the email's domain must be .edu, .ac.<country code> or one of
//    STUDENT_DOMAINS; an admin then approves or rejects it by hand;
//  - maintainers: GitHub must say, through the user's own OAuth token, that
//    they have admin or maintain permission on the named repo; then it is
//    approved at once (OSS_AUTO_APPROVE, default on) or waits for an admin.
// Approval grants a free PRO licence for 12 months; approving again later
// renews it for 12 more. Stored: the email, the evidence (an email domain or
// owner/repo), the GitHub login the check ran as, the result and the decision.

export const PROGRAM_DAYS = 365;
const DAY = 24 * 60 * 60 * 1000;
const REPO = new RegExp('^[A-Za-z0-9]([A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}$');
const APPLICATION_ID = new RegExp('^app_[A-Za-z0-9_-]{16}$');
const COUNTRY_AC = new RegExp('[.]ac[.][a-z]{2}$');

export type ProgramKind = 'student' | 'oss';

export interface Application {
  id: string;
  kind: ProgramKind;
  email: string;
  evidence: string;
  github_login: string | null;
  check_result: 'passed' | 'failed' | 'not_checked';
  status: 'pending' | 'approved' | 'rejected';
  decided_by: 'auto' | 'admin' | null;
  created_at: string;
  decided_at: string | null;
}

export const isApplicationId = (value: unknown): value is string => typeof value === 'string' && APPLICATION_ID.test(value);

/** Is this email's domain a student domain: .edu, .ac.<cc>, or a configured one (or its subdomain)? */
export function isStudentEmail(email: string, programs: Pick<ProgramsConfig, 'studentDomains'>): boolean {
  const at = email.lastIndexOf('@');
  if (at < 1) return false;
  const domain = email.slice(at + 1).toLowerCase();
  if (domain.endsWith('.edu') || COUNTRY_AC.test(domain)) return true;
  return programs.studentDomains.some(listed => domain === listed || domain.endsWith('.' + listed));
}

/** "owner/repo" from "owner/repo" or a github.com URL, or undefined. */
export function parseRepo(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 300) return undefined;
  let text = value.trim();
  for (const prefix of ['https://github.com/', 'http://github.com/', 'github.com/']) {
    if (text.toLowerCase().startsWith(prefix)) text = text.slice(prefix.length);
  }
  while (text.endsWith('/')) text = text.slice(0, -1);
  if (text.endsWith('.git')) text = text.slice(0, -4);
  return REPO.test(text) ? text : undefined;
}

export function newApplication(db: DatabaseSync, kind: ProgramKind, email: string, evidence: string, now: string): Application {
  const id = 'app_' + randomBytes(12).toString('base64url');
  db.prepare(`INSERT INTO program_applications (id, kind, email, evidence, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(id, kind, email.toLowerCase(), evidence, now);
  return applicationById(db, id)!;
}

export function applicationById(db: DatabaseSync, id: string): Application | undefined {
  return db.prepare('SELECT * FROM program_applications WHERE id = ?').get(id) as Application | undefined;
}

export function applicationsFor(db: DatabaseSync, emails: string[]): Application[] {
  return db.prepare(`SELECT * FROM program_applications WHERE email IN (SELECT value FROM json_each(?))
    ORDER BY created_at DESC LIMIT 50`).all(JSON.stringify(emails)) as unknown as Application[];
}

/** The synthetic subscription id of a programme licence: one per kind and email, so approval again renews it. */
export function programSubscriptionId(kind: ProgramKind, email: string): string {
  return 'program_' + kind + '_' + createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 24);
}

export const isProgramLicence = (license: Pick<License, 'subscription_id'>) => license.subscription_id.startsWith('program_');

/**
 * Approve a pending application: a free PRO licence until 12 months from now,
 * or 12 months past the end of the current one. Returns the licence to mail,
 * or undefined when the application is not pending.
 */
export function approveApplication(db: DatabaseSync, config: Config, id: string, by: 'auto' | 'admin', now: Date):
    License | undefined {
  return transaction(db, () => {
    const application = applicationById(db, id);
    if (!application || application.status !== 'pending') return undefined;
    const subscription = programSubscriptionId(application.kind, application.email);
    const existing = bySubscription(db, subscription);
    const from = Math.max(now.getTime(), existing && existing.active ? Date.parse(existing.valid_until) : 0);
    const until = new Date(from + PROGRAM_DAYS * DAY).toISOString();
    const at = now.toISOString();
    db.prepare(`INSERT INTO licenses (key_hash, subscription_id, customer_id, email, plan, seats, valid_until, active,
        email_sent, created_at, updated_at) VALUES (?, ?, NULL, ?, 'pro', 1, ?, 1, 0, ?, ?)
      ON CONFLICT(subscription_id) DO UPDATE SET valid_until = excluded.valid_until, active = 1, email_sent = 0,
        updated_at = excluded.updated_at`)
      .run(hashKey(deriveKey(config.licenseKeySecret, subscription)), subscription, application.email, until, at, at);
    db.prepare(`UPDATE program_applications SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?`)
      .run(by, at, id);
    return bySubscription(db, subscription);
  });
}

export function rejectApplication(db: DatabaseSync, id: string, now: Date): boolean {
  return db.prepare(`UPDATE program_applications SET status = 'rejected', decided_by = 'admin', decided_at = ?
    WHERE id = ? AND status = 'pending'`).run(now.toISOString(), id).changes > 0;
}

/** Mail a programme licence's key; failures are logged with fixed text and the row stays unsent. */
export async function mailProgramLicence(db: DatabaseSync, config: Config, mailer: Mailer, license: License,
    now: Date): Promise<boolean> {
  const key = deriveKey(config.licenseKeySecret, license.subscription_id);
  if (hashKey(key) !== license.key_hash) {
    console.error('Programme licence email refused: licence key mismatch');
    return false;
  }
  try {
    await sendLicenseEmail(config, mailer, license, key);
    db.prepare('UPDATE licenses SET email_sent = 1, updated_at = ? WHERE subscription_id = ?')
      .run(now.toISOString(), license.subscription_id);
    return true;
  } catch {
    console.error('Programme licence email delivery failed');
    return false;
  }
}

export interface RepoCheck {
  login: string;
  passed: boolean;
}

/**
 * Ask GitHub, as the user, what permission they have on the repo. Only admin
 * or maintain passes; write, triage, read, a missing repo or any error fail.
 * The token is used here and never stored or logged.
 */
export async function checkMaintainer(fetchGitHub: typeof fetch, api: string, timeoutMs: number, token: string,
    repo: string): Promise<RepoCheck> {
  const headers = { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'vigyl-billing-portal' };
  const user = await fetchGitHub(api + '/user', { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers });
  if (!user.ok) throw new Error();
  const profile: unknown = await user.json();
  const login = profile && typeof profile === 'object' ? (profile as Record<string, unknown>).login : undefined;
  if (typeof login !== 'string' || !login || login.length > 39) throw new Error();
  const reply = await fetchGitHub(api + '/repos/' + repo, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers });
  if (!reply.ok) return { login, passed: false };
  const body: unknown = await reply.json();
  const permissions = body && typeof body === 'object' ? (body as Record<string, unknown>).permissions : undefined;
  const value = permissions && typeof permissions === 'object' ? permissions as Record<string, unknown> : {};
  return { login, passed: value.admin === true || value.maintain === true };
}

export function recordCheck(db: DatabaseSync, id: string, check: RepoCheck | undefined): void {
  db.prepare(`UPDATE program_applications SET check_result = ?, github_login = ? WHERE id = ? AND status = 'pending'`)
    .run(check?.passed ? 'passed' : 'failed', check?.login ?? null, id);
}

/** For GET /admin/programs: newest first, pending ones on top. */
export function programsReport(db: DatabaseSync, now: Date) {
  const rows = db.prepare(`SELECT * FROM program_applications
    ORDER BY status = 'pending' DESC, created_at DESC LIMIT 500`).all() as unknown as Application[];
  return {
    applications: rows.map(row => ({ ...row })),
    generated_at: now.toISOString(),
    note: 'Approve with POST /admin/programs/<id>/approve, reject with POST /admin/programs/<id>/reject.',
  };
}
