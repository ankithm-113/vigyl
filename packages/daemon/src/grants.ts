/**
 * Just-in-time access (Month 15, feature 50).
 *
 * "/grant prod:write 30 hotfix for the outage" asks for 30 minutes of
 * prod:write. An admin (or the machine owner), who is not the requester,
 * approves it through the normal approval store; then the requester holds a
 * grant until it expires or is revoked.
 *
 * What a grant does, and all it does: a policy rule with
 * `unless_grant: "<scope>"` (policy.ts) is skipped while the requester holds
 * an active grant for that scope. That rule must be require_approval;
 * validation refuses unless_grant anywhere else. A grant never lifts a deny,
 * never lifts allow_only, and never touches the built-in blocklist, the HITL
 * classification (the model's flags, the operator's keywords, destructive
 * commands) or the tool gate with ALWAYS_APPROVE. Destructive still asks
 * every time.
 *
 * Expiry is checked when a grant is used, against the clock, not only by
 * the sweep timer: a grant past its expiresAt is never active, whether or
 * not the sweep has run. Every request, approval, use, revocation and
 * expiry is audit-logged. .vigyl/grants.json is written 0600 in a 0700
 * directory, by rename.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { audit } from './audit-log';

export const GRANTS_FILENAME = 'grants.json';
export const MIN_GRANT_MINUTES = 1;
export const MAX_GRANT_MINUTES = 480;
export const MAX_GRANT_REASON_CHARS = 200;
/** Expired and revoked grants are kept this long, for the compliance export. */
export const KEEP_INACTIVE_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

const SCOPE_PATTERN = new RegExp('^(?:prod:write|tool:[A-Za-z0-9_.-]{1,128}|command:[a-z0-9_-]{1,64})$');
export const GRANT_ID_PATTERN = new RegExp('^g_[0-9a-f]{12}$');

/** prod:write, tool:<name> or command:<intent>. */
export function isGrantScope(value: unknown): value is string {
  return typeof value === 'string' && SCOPE_PATTERN.test(value);
}

function printable(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return false;
  }
  return true;
}

export function validGrantReason(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && value.length >= 1 && value.length <= MAX_GRANT_REASON_CHARS && printable(value);
}

export function validGrantMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_GRANT_MINUTES && value <= MAX_GRANT_MINUTES;
}

const GrantSchema = z.strictObject({
  id: z.string().regex(GRANT_ID_PATTERN),
  user: z.string().min(1).max(256),
  scope: z.string().refine(isGrantScope),
  reason: z.string().refine(validGrantReason),
  minutes: z.number().refine(validGrantMinutes),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  approvedBy: z.string().min(1).max(256),
  revokedAt: z.iso.datetime().optional(),
  revokedBy: z.string().min(1).max(256).optional(),
  expiryLogged: z.boolean().optional(),
}).refine((grant) => grant.user !== grant.approvedBy)
  .refine((grant) => Date.parse(grant.expiresAt) - Date.parse(grant.createdAt) === grant.minutes * 60_000);
const FileSchema = z.strictObject({ grants: z.array(GrantSchema) });

export type Grant = z.infer<typeof GrantSchema>;
export type GrantStatus = 'active' | 'expired' | 'revoked';

export function grantStatus(grant: Grant, now: Date): GrantStatus {
  if (grant.revokedAt !== undefined) return 'revoked';
  return Date.parse(grant.expiresAt) > now.getTime() ? 'active' : 'expired';
}

/** What waits in the approval store until an admin says yes. */
export interface GrantRequest {
  user: string;
  scope: string;
  minutes: number;
  reason: string;
}

export interface GrantStoreOptions {
  /** The workspace's .vigyl. */
  stateDir: string;
  now?: () => Date;
  random?: (size: number) => Buffer;
}

export class GrantError extends Error {}

export class GrantStore {
  readonly file: string;
  private readonly now: () => Date;
  private readonly random: (size: number) => Buffer;

  constructor(private readonly options: GrantStoreOptions) {
    this.file = path.join(options.stateDir, GRANTS_FILENAME);
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? randomBytes;
  }

  /** Make a grant once it is approved. The approver may not be the holder. */
  create(request: GrantRequest, approvedBy: string): Grant {
    if (!isGrantScope(request.scope)) throw new GrantError('The scope must be prod:write, tool:<name> or command:<intent>.');
    if (!validGrantMinutes(request.minutes)) throw new GrantError('Minutes must be a whole number from ' + MIN_GRANT_MINUTES + ' to ' + MAX_GRANT_MINUTES + '.');
    if (!validGrantReason(request.reason)) throw new GrantError('The reason must be 1-' + MAX_GRANT_REASON_CHARS + ' printable characters.');
    if (request.user === '' || approvedBy === '' || request.user === approvedBy) throw new GrantError('A grant must be approved by someone other than the person it is for.');
    const now = this.now();
    const grant: Grant = {
      id: 'g_' + this.random(6).toString('hex'),
      user: request.user,
      scope: request.scope,
      reason: request.reason,
      minutes: request.minutes,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + request.minutes * 60_000).toISOString(),
      approvedBy,
    };
    const state = this.load();
    if (state.grants.some((existing) => existing.id === grant.id)) throw new GrantError('Could not make a unique grant id. Try again.');
    state.grants.push(grant);
    this.save(state);
    this.audit('created', grant.user, grant, { approvedBy, minutes: grant.minutes, reason: grant.reason, expiresAt: grant.expiresAt });
    return { ...grant };
  }

  /**
   * The requester's active grant for this scope, checked against the clock
   * now (not the sweep): revoked or past expiresAt is never active.
   */
  active(user: string, scope: string): Grant | undefined {
    const now = this.now();
    let best: Grant | undefined;
    for (const grant of this.load().grants) {
      if (grant.user !== user || grant.scope !== scope || grantStatus(grant, now) !== 'active') continue;
      if (best === undefined || Date.parse(grant.expiresAt) > Date.parse(best.expiresAt)) best = grant;
    }
    return best === undefined ? undefined : { ...best };
  }

  /** Audit one use: which rule it lifted, on what. */
  recordUse(grantId: string, user: string, scope: string, ruleId: string, target: string): void {
    audit(this.options.stateDir, { type: 'grant', actor: user, target: grantId, outcome: 'success', detail: { step: 'used', scope, rule: ruleId, on: target.slice(0, 200) } });
  }

  /** With a user: theirs only. Without: all (for admins, the owner and the export). Newest first. */
  list(user?: string): Array<Grant & { status: GrantStatus }> {
    const now = this.now();
    return this.load().grants
      .filter((grant) => user === undefined || grant.user === user)
      .map((grant) => ({ ...grant, status: grantStatus(grant, now) }))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  /** Revoke an active grant. `mayRevokeAny` is for admins and the owner; others may revoke only their own. */
  revoke(id: string, by: string, mayRevokeAny: boolean): { ok: true; grant: Grant } | { ok: false; reason: string } {
    const state = this.load();
    const grant = state.grants.find((candidate) => candidate.id === id);
    if (grant === undefined || (!mayRevokeAny && grant.user !== by)) return { ok: false, reason: 'No grant ' + id + ' that you may revoke.' };
    const status = grantStatus(grant, this.now());
    if (status !== 'active') return { ok: false, reason: 'Grant ' + id + ' is already ' + status + '.' };
    grant.revokedAt = this.now().toISOString();
    grant.revokedBy = by;
    this.save(state);
    this.audit('revoked', by, grant, { holder: grant.user });
    return { ok: true, grant: { ...grant } };
  }

  /**
   * Log grants that have expired since the last sweep, and drop long-gone
   * ones. The timer is only for the log: active() checks expiry itself.
   */
  sweep(): Grant[] {
    const state = this.load();
    const now = this.now();
    const expired: Grant[] = [];
    for (const grant of state.grants) {
      if (grant.revokedAt === undefined && grant.expiryLogged !== true && grantStatus(grant, now) === 'expired') {
        grant.expiryLogged = true;
        expired.push(grant);
      }
    }
    const cutoff = now.getTime() - KEEP_INACTIVE_DAYS * DAY_MS;
    const before = state.grants.length;
    state.grants = state.grants.filter((grant) => Date.parse(grant.revokedAt ?? grant.expiresAt) >= cutoff);
    if (expired.length > 0 || state.grants.length !== before) this.save(state);
    for (const grant of expired) this.audit('expired', 'system', grant, { holder: grant.user });
    return expired.map((grant) => ({ ...grant }));
  }

  private audit(step: string, actor: string, grant: Grant, detail: Record<string, unknown>): void {
    audit(this.options.stateDir, { type: 'grant', actor, target: grant.id, outcome: 'success', detail: { step, scope: grant.scope, ...detail } });
  }

  private load(): { grants: Grant[] } {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { grants: [] };
      throw err;
    }
    // A file that does not validate gives no grants: failing closed means
    // the policy's approvals come back, never that a bad file grants more.
    try {
      const parsed = FileSchema.safeParse(JSON.parse(text));
      return parsed.success ? parsed.data : { grants: [] };
    } catch {
      return { grants: [] };
    }
  }

  private save(state: { grants: Grant[] }): void {
    fs.mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    // Windows ignores POSIX modes; chmod repairs an existing directory elsewhere.
    fs.chmodSync(this.options.stateDir, 0o700);
    const temporary = this.file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, this.file);
  }
}

// ---------------------------------------------------------------------------
// "/grant" and "/grants"
// ---------------------------------------------------------------------------

export const GRANT_USAGE =
  'Usage: /grant <scope> <minutes> <reason>  (scope: prod:write, tool:<name> or command:<intent>; minutes 1-480). ' +
  '/grants lists grants; /grant revoke <id> revokes one; /grant approve <id> or /grant deny <id> answers a request.';

export type GrantCommand =
  | { action: 'list' }
  | { action: 'revoke'; id: string }
  | { action: 'approve'; id: string }
  | { action: 'deny'; id: string }
  | { action: 'request'; scope: string; minutes: number; reason: string }
  | { action: 'usage'; message: string };

const APPROVAL_ID_PATTERN = new RegExp('^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
const SPACES = new RegExp('[ ' + String.fromCharCode(9) + ']+');

/** Parse "/grant ..." or "/grants". Anything else is undefined (not a grant command). */
export function parseGrantCommand(text: string): GrantCommand | undefined {
  const trimmed = text.trim();
  const words = trimmed.split(SPACES);
  const head = (words[0] ?? '').toLowerCase();
  if (head === '/grants') return words.length === 1 ? { action: 'list' } : { action: 'usage', message: GRANT_USAGE };
  if (head !== '/grant') return undefined;
  const verb = (words[1] ?? '').toLowerCase();
  if (verb === '') return { action: 'usage', message: GRANT_USAGE };
  if (verb === 'list' && words.length === 2) return { action: 'list' };
  if (verb === 'revoke' || verb === 'approve' || verb === 'deny') {
    const id = words[2] ?? '';
    // revoke takes a grant id; approve and deny take the request's approval id.
    const valid = verb === 'revoke' ? GRANT_ID_PATTERN.test(id) : APPROVAL_ID_PATTERN.test(id);
    if (words.length !== 3 || !valid) return { action: 'usage', message: GRANT_USAGE };
    return verb === 'revoke' ? { action: 'revoke', id } : verb === 'approve' ? { action: 'approve', id } : { action: 'deny', id };
  }
  const scope = words[1] ?? '';
  if (!SCOPE_PATTERN.test(scope)) return { action: 'usage', message: 'Unknown scope "' + scope.slice(0, 64) + '". ' + GRANT_USAGE };
  const minutesText = words[2] ?? '';
  const minutes = new RegExp('^[0-9]{1,3}$').test(minutesText) ? Number(minutesText) : Number.NaN;
  if (!validGrantMinutes(minutes)) return { action: 'usage', message: 'Minutes must be a whole number from 1 to 480. ' + GRANT_USAGE };
  // The reason is the rest of the message, as typed (inner spacing collapsed).
  const reason = words.slice(3).join(' ');
  if (!validGrantReason(reason)) return { action: 'usage', message: 'Give a reason of 1-200 characters. ' + GRANT_USAGE };
  return { action: 'request', scope, minutes, reason };
}
