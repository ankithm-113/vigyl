/**
 * Deploy freeze calendar (part 2, feature 88).
 *
 * .vigyl/freezes.json lists windows in which deploys are refused: holidays,
 * launch days, a weekly "no deploys after Friday 16:00". Each window has a
 * reason and an IANA time zone, and is either one-time (start and end as
 * local wall-clock times, "2026-12-24T00:00") or weekly ("Fri 16:00" to
 * "Mon 08:00"; it may wrap past Sunday).
 *
 * What a deploy is comes from the deploy watch and the secrets gate: a shell
 * command isDeployCommand says is one, or a deploy tool (SECRETS_GATE_TOOLS).
 * The daemon checks every one of those right before it would run, after its
 * approval, so an approval given before a freeze started cannot slip through.
 *
 * Inside a freeze a deploy is refused unless an override is waiting:
 * "/freeze override <reason>" asks for one, and only an admin who is not the
 * requester can approve it (the approval store with an ApproverCheck, as for
 * grants). An approved override lets exactly one deploy through, within
 * freeze.override_minutes, for that freeze only. Requests, approvals, uses
 * and refusals are all audit-logged.
 *
 * Fails closed: a freezes.json that cannot be read refuses every deploy until
 * it is fixed (`vigyl freeze list` names the problem), as policy.json does.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

import { writeFileAtomic } from './incidents';
import { isTimeZone, localTime } from './policy';

export const FREEZES_FILENAME = 'freezes.json';
export const MAX_FREEZES = 200;
export const MAX_FREEZE_REASON = 200;
export const FREEZE_ID_PATTERN = new RegExp('^fz_[0-9a-f]{8}$');

const LOCAL_TIME = new RegExp('^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})$');
const WEEK_TIME = new RegExp('^(sun|mon|tue|wed|thu|fri|sat)[a-z]* ([0-9]{1,2}):([0-9]{2})$', 'i');
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function printable(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return false;
  }
  return true;
}

export function validFreezeReason(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && value.length >= 1 && value.length <= MAX_FREEZE_REASON && printable(value);
}

/** "2026-12-24T00:00": a real calendar date and a 24-hour time. */
export function isLocalDateTime(value: string): boolean {
  const m = LOCAL_TIME.exec(value);
  if (m === null) return false;
  const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || d < 1) return false;
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return d <= days;
}

/** "Fri 16:00" -> minutes after Sunday 00:00, or undefined. */
export function weekMinute(value: string): number | undefined {
  const m = WEEK_TIME.exec(value.trim());
  if (m === null) return undefined;
  const day = DAYS.indexOf((m[1] ?? '').toLowerCase());
  const hours = Number(m[2]);
  const minutes = Number(m[3]);
  if (day === -1 || hours > 23 || minutes > 59) return undefined;
  return day * 1440 + hours * 60 + minutes;
}

const WeeklySchema = z.strictObject({
  from: z.string().refine((v) => weekMinute(v) !== undefined, 'must be "<Day> HH:MM", for example "Fri 16:00"'),
  to: z.string().refine((v) => weekMinute(v) !== undefined, 'must be "<Day> HH:MM", for example "Mon 08:00"'),
}).refine((w) => weekMinute(w.from) !== weekMinute(w.to), 'from and to must differ');

const FreezeSchema = z.strictObject({
  id: z.string().regex(FREEZE_ID_PATTERN),
  reason: z.string().refine(validFreezeReason, 'is 1-' + MAX_FREEZE_REASON + ' printable characters'),
  tz: z.string().refine(isTimeZone, 'is not a known IANA time zone'),
  start: z.string().refine(isLocalDateTime, 'must be a local time "YYYY-MM-DDTHH:MM"').optional(),
  end: z.string().refine(isLocalDateTime, 'must be a local time "YYYY-MM-DDTHH:MM"').optional(),
  weekly: WeeklySchema.optional(),
  createdBy: z.string().min(1).max(256).optional(),
}).superRefine((f, ctx) => {
  const once = f.start !== undefined || f.end !== undefined;
  if (once && f.weekly !== undefined) ctx.addIssue({ code: 'custom', message: 'is either one-time (start, end) or weekly, not both' });
  if (!once && f.weekly === undefined) ctx.addIssue({ code: 'custom', message: 'needs start and end, or weekly' });
  if (once && (f.start === undefined || f.end === undefined)) ctx.addIssue({ code: 'custom', message: 'needs both start and end' });
  if (f.start !== undefined && f.end !== undefined && !(f.start < f.end)) ctx.addIssue({ code: 'custom', message: 'must end after it starts' });
});

const FileSchema = z.strictObject({ version: z.literal(1), freezes: z.array(FreezeSchema).max(MAX_FREEZES) });

export type Freeze = z.infer<typeof FreezeSchema>;

export type FreezeLoad =
  | { status: 'none'; freezes: [] }
  | { status: 'ok'; freezes: Freeze[] }
  | { status: 'invalid'; errors: string[] };

export function freezesPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', FREEZES_FILENAME);
}

export function parseFreezes(value: unknown): FreezeLoad {
  const parsed = FileSchema.safeParse(value);
  if (!parsed.success) {
    return { status: 'invalid', errors: parsed.error.issues.slice(0, 20).map((issue) => (issue.path.join('.') || 'file') + ': ' + issue.message) };
  }
  const ids = new Set<string>();
  for (const freeze of parsed.data.freezes) {
    if (ids.has(freeze.id)) return { status: 'invalid', errors: ['freezes: the id ' + freeze.id + ' is used twice'] };
    ids.add(freeze.id);
  }
  return { status: 'ok', freezes: parsed.data.freezes };
}

export function loadFreezes(workspaceRoot: string): FreezeLoad {
  let text: string;
  try {
    text = fs.readFileSync(freezesPath(workspaceRoot), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'none', freezes: [] };
    return { status: 'invalid', errors: ['the file could not be read'] };
  }
  try {
    return parseFreezes(JSON.parse(text));
  } catch {
    return { status: 'invalid', errors: ['the file is not valid JSON'] };
  }
}

export function saveFreezes(workspaceRoot: string, freezes: readonly Freeze[]): void {
  const file = freezesPath(workspaceRoot);
  const checked = parseFreezes({ version: 1, freezes });
  if (checked.status !== 'ok') throw new Error('Refusing to write an invalid freezes.json: ' + (checked.status === 'invalid' ? checked.errors.join('; ') : ''));
  writeFileAtomic(file, JSON.stringify({ version: 1, freezes }, null, 2) + String.fromCharCode(10));
  try {
    fs.chmodSync(path.dirname(file), 0o700);
  } catch {
    // The directory belongs to someone else; the file itself is 0600.
  }
}

export function newFreezeId(): string {
  return 'fz_' + randomBytes(4).toString('hex');
}

const wallClocks = new Map<string, Intl.DateTimeFormat>();

/** `at` as "YYYY-MM-DDTHH:MM" on the wall clock of `timeZone`. */
export function wallClock(at: Date, timeZone: string): string {
  let format = wallClocks.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    wallClocks.set(timeZone, format);
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(at)) parts[part.type] = part.value;
  const hour = String(Number(parts.hour ?? '0') % 24).padStart(2, '0');
  return parts.year + '-' + parts.month + '-' + parts.day + 'T' + hour + ':' + parts.minute;
}

/** Is `at` inside this freeze? One-time windows include start and exclude end. */
export function freezeActive(freeze: Freeze, at: Date): boolean {
  if (freeze.weekly !== undefined) {
    const from = weekMinute(freeze.weekly.from)!;
    const to = weekMinute(freeze.weekly.to)!;
    const { day, minutes } = localTime(at, freeze.tz);
    const now = day * 1440 + minutes;
    return from < to ? now >= from && now < to : now >= from || now < to;
  }
  const clock = wallClock(at, freeze.tz);
  return clock >= freeze.start! && clock < freeze.end!;
}

export function describeFreeze(freeze: Freeze): string {
  const when = freeze.weekly !== undefined
    ? 'every week ' + freeze.weekly.from + ' to ' + freeze.weekly.to
    : freeze.start + ' to ' + freeze.end;
  return freeze.id + ': ' + when + ' (' + freeze.tz + '): ' + freeze.reason;
}

export type FreezeCheck =
  | { frozen: false }
  | { frozen: true; freeze: Freeze }
  | { frozen: true; invalid: string[] };

export function activeFreeze(load: FreezeLoad, at: Date): FreezeCheck {
  if (load.status === 'invalid') return { frozen: true, invalid: load.errors };
  for (const freeze of load.freezes) if (freezeActive(freeze, at)) return { frozen: true, freeze };
  return { frozen: false };
}

// ---------------------------------------------------------------------------
// One-time overrides
// ---------------------------------------------------------------------------

export interface FreezeOverride {
  id: string;
  freezeId: string;
  reason: string;
  requestedBy: string;
  approvedBy: string;
  expiresAt: number;
}

export interface FreezeOverrideRequest {
  freezeId: string;
  reason: string;
  requestedBy: string;
}

/**
 * Approved overrides waiting for their one deploy. Kept in memory: a restart
 * drops them, which errs on the side of the freeze.
 */
export class FreezeOverrides {
  private readonly waiting = new Map<string, FreezeOverride>();

  constructor(private readonly now: () => number = Date.now) {}

  add(request: FreezeOverrideRequest, approvedBy: string, minutes: number): FreezeOverride {
    const override: FreezeOverride = {
      id: 'fo_' + randomBytes(4).toString('hex'),
      ...request,
      approvedBy,
      expiresAt: this.now() + minutes * 60_000,
    };
    this.waiting.set(override.id, override);
    return override;
  }

  /** Take the oldest live override for this freeze; it is gone after this. */
  consume(freezeId: string): FreezeOverride | undefined {
    const now = this.now();
    for (const [id, override] of this.waiting) {
      if (override.expiresAt <= now) {
        this.waiting.delete(id);
        continue;
      }
      if (override.freezeId === freezeId) {
        this.waiting.delete(id);
        return override;
      }
    }
    return undefined;
  }

  list(): FreezeOverride[] {
    const now = this.now();
    return [...this.waiting.values()].filter((o) => o.expiresAt > now);
  }

  clear(): number {
    const n = this.waiting.size;
    this.waiting.clear();
    return n;
  }
}

// ---------------------------------------------------------------------------
// "/freeze ..." from a chat
// ---------------------------------------------------------------------------

export type FreezeCommand =
  | { action: 'list' }
  | { action: 'override'; reason: string }
  | { action: 'usage'; message: string };

export const FREEZE_USAGE = 'Usage: /freeze (list the freezes and whether one is on now), /freeze override <reason> (ask an admin for one deploy inside the current freeze).';

export function parseFreezeCommand(text: string): FreezeCommand | undefined {
  const trimmed = text.trim();
  if (trimmed !== '/freeze' && !trimmed.startsWith('/freeze ') && trimmed !== '/freezes') return undefined;
  const rest = trimmed === '/freezes' ? '' : trimmed.slice('/freeze'.length).trim();
  if (rest === '' || rest === 'list') return { action: 'list' };
  if (rest === 'override' || rest.startsWith('override ')) {
    const reason = rest.slice('override'.length).trim();
    if (!validFreezeReason(reason)) return { action: 'usage', message: 'An override needs a reason of 1-' + MAX_FREEZE_REASON + ' characters: /freeze override <reason>.' };
    return { action: 'override', reason };
  }
  return { action: 'usage', message: FREEZE_USAGE };
}
