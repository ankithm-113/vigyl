import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isPrintable, type Expert } from './business-config';

// The expert marketplace (part 2 feature 112), a scaffold. Experts are listed
// in EXPERTS_PATH; a signed-in customer asks for a session in the portal and
// says what access it would need (a grant scope and minutes). Booking and
// payment are by contact in this version: nothing is charged, matched or paid
// here. The request reaches the customer's own daemon with its next licence
// check, and access exists only after the customer approves it there: a
// scoped grant for "expert:<id>" that expires on its own and can be revoked.

export const MIN_EXPERT_MINUTES = 15;
export const MAX_EXPERT_MINUTES = 240;
// A request not acted on in this long stops being offered to the daemon.
export const REQUEST_DAYS = 14;
export const MAX_PENDING = 10;
const DAY = 24 * 60 * 60 * 1000;
// The daemon's grant scopes (grants.ts): prod:write, tool:<name>, command:<intent>.
const SCOPE = new RegExp('^(prod:write|tool:[A-Za-z0-9_.-]{1,128}|command:[a-z0-9_-]{1,64})$');
const REQUEST_ID = new RegExp('^xr_[0-9a-f]{16}$');

export const isExpertScope = (value: unknown): value is string => typeof value === 'string' && SCOPE.test(value);
export const isExpertRequestId = (value: unknown): value is string => typeof value === 'string' && REQUEST_ID.test(value);

export interface ExpertRequest {
  id: string;
  expert_id: string;
  expert_name: string;
  email: string;
  scope: string;
  minutes: number;
  note: string | null;
  status: 'requested' | 'cancelled';
  created_at: string;
}

export function parseExpertRequest(experts: Expert[], form: { expert?: unknown; scope?: unknown; minutes?: unknown; note?: unknown }):
    { ok: true; expert: Expert; scope: string; minutes: number; note: string | null } | { ok: false; error: string } {
  const expert = experts.find(candidate => candidate.id === form.expert);
  if (!expert) return { ok: false, error: 'Choose an expert from the list.' };
  if (!isExpertScope(form.scope)) return { ok: false, error: 'The access must be prod:write, tool:<name> or command:<intent>.' };
  const minutes = typeof form.minutes === 'string' && /^[0-9]{1,3}$/.test(form.minutes) ? Number(form.minutes) : Number.NaN;
  if (!(minutes >= MIN_EXPERT_MINUTES && minutes <= MAX_EXPERT_MINUTES)) {
    return { ok: false, error: 'Minutes must be from ' + MIN_EXPERT_MINUTES + ' to ' + MAX_EXPERT_MINUTES + '.' };
  }
  const note = form.note === undefined || form.note === '' ? null : form.note;
  if (note !== null && !isPrintable(note, 500)) return { ok: false, error: 'The note must be up to 500 printable characters on one line.' };
  return { ok: true, expert, scope: form.scope, minutes, note };
}

export function createExpertRequest(db: DatabaseSync, email: string, expert: Expert, scope: string, minutes: number,
    note: string | null, now: string): ExpertRequest {
  const id = 'xr_' + randomBytes(8).toString('hex');
  db.prepare(`INSERT INTO expert_requests (id, expert_id, expert_name, email, scope, minutes, note, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', ?)`)
    .run(id, expert.id, expert.name, email.toLowerCase(), scope, minutes, note, now);
  return db.prepare('SELECT * FROM expert_requests WHERE id = ?').get(id) as unknown as ExpertRequest;
}

export function expertRequestsFor(db: DatabaseSync, emails: string[]): ExpertRequest[] {
  return db.prepare(`SELECT * FROM expert_requests WHERE email IN (SELECT value FROM json_each(?))
    ORDER BY created_at DESC LIMIT 50`).all(JSON.stringify(emails)) as unknown as ExpertRequest[];
}

export function cancelExpertRequest(db: DatabaseSync, emails: string[], id: string): boolean {
  return db.prepare(`UPDATE expert_requests SET status = 'cancelled' WHERE id = ? AND status = 'requested'
    AND email IN (SELECT value FROM json_each(?))`).run(id, JSON.stringify(emails)).changes > 0;
}

/**
 * What /license/validate offers the daemon: open requests made with the
 * licence's email in the last REQUEST_DAYS. No note (it may hold anything)
 * and no email: the daemon needs only what it shows and what a grant takes.
 */
export function pendingExpertRequests(db: DatabaseSync, email: string, now: Date) {
  const since = new Date(now.getTime() - REQUEST_DAYS * DAY).toISOString();
  const rows = db.prepare(`SELECT id, expert_id, expert_name, scope, minutes FROM expert_requests
    WHERE email = ? AND status = 'requested' AND created_at > ? ORDER BY created_at DESC LIMIT ?`)
    .all(email.toLowerCase(), since, MAX_PENDING) as { id: string; expert_id: string; expert_name: string; scope: string; minutes: number }[];
  return rows.map(row => ({ id: row.id, expert: { id: row.expert_id, name: row.expert_name }, scope: row.scope, minutes: row.minutes }));
}
