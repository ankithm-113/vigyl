/**
 * Scheduled requests (Month 16, feature 51): "every weekday at 8am summarize
 * overnight errors" becomes a cron entry that runs a Vigyl request as the
 * person who made it.
 *
 * The rule, from the guide and kept exactly: a scheduled job can never run a
 * destructive action. It is enforced twice.
 *
 *   - At definition time (checkScheduleDefinition): the cron and time zone
 *     must parse, the request may not be a slash command, and a request that
 *     reads as destructive (requestRisk: the shell classifier, the blocklist,
 *     a list of destructive verbs and, for /schedule, the model's own view,
 *     which can only raise the risk) is refused and never saved.
 *   - At run time: the same check again, then the request goes through
 *     daemon.handleCommand as the creator with `unattended: true`, so the
 *     normal gates apply and the daemon itself refuses anything destructive
 *     and asks a person for anything that is not read-only. An approval the
 *     daemon still marks destructive is denied here, never forwarded.
 *
 * A write waits in the normal approval store for the creator. Nobody answers
 * before it expires: the run is marked expired and nothing ran.
 *
 * The natural-language form is never saved on the model's word: /schedule
 * shows the parsed cron, time zone and request back as a one-tap approval
 * ("Schedule this? 0 8 * * 1-5 Asia/Kolkata: ...") and only the yes saves it.
 *
 * The cron parser is our own (five fields, ranges, lists, steps, names, L
 * for the last day of the month) and next-run times are worked out in a
 * named IANA time zone with Intl, so there is no dependency. Daylight saving:
 * a wall-clock time that happens twice runs once, at the first; one that
 * does not exist that day (the spring-forward gap) runs at the same clock
 * time after the jump (02:30 becomes 03:30), once.
 *
 * Missed runs (the daemon was down): at most one catch-up run on start, and
 * only when a missed time is within the grace window (default 10 minutes);
 * older ones are skipped and logged.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod/v4';
import { ApprovalStore, type ApprovalDelegate, type ApprovalOwner, type PendingApproval } from './hitl';
import type { LlmProvider } from './llm';
import { logger } from './logger';
import { classifyShellCommand } from './runbooks';
import type { SecurityLayer } from './security';
import type { AuditInput } from './audit-log';
import type { ApprovalRequiredResult, CommandResult } from './daemon';

const NL = String.fromCharCode(10);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// ---------------------------------------------------------------------------
// Cron
// ---------------------------------------------------------------------------

export interface CronExpression {
  source: string;
  minutes: number[];
  hours: number[];
  days: Set<number>;
  /** 'L' in the day-of-month field: the last day of each month. */
  lastDay: boolean;
  months: Set<number>;
  weekdays: Set<number>;
  /** Day of month written as '*' (or '?'): then only the weekday field restricts. */
  dayStar: boolean;
  weekdayStar: boolean;
}

export type CronParseResult = { ok: true; cron: CronExpression } | { ok: false; error: string };

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DIGITS = new RegExp('^[0-9]+$');

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: readonly string[];
  /** Where names start counting: 1 for months, 0 for weekdays. */
  nameBase?: number;
}

const FIELDS: readonly FieldSpec[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES, nameBase: 1 },
  // 7 is Sunday too, as in most crons.
  { name: 'day of week', min: 0, max: 7, names: DAY_NAMES, nameBase: 0 },
];

function fieldValue(text: string, spec: FieldSpec): number | undefined {
  const lower = text.toLowerCase();
  if (spec.names !== undefined) {
    const index = spec.names.indexOf(lower);
    if (index !== -1) return index + (spec.nameBase ?? 0);
  }
  if (!DIGITS.test(lower) || lower.length > 2) return undefined;
  const value = Number(lower);
  return value >= spec.min && value <= spec.max ? value : undefined;
}

function parseField(text: string, spec: FieldSpec): { values: Set<number> } | { error: string } {
  const values = new Set<number>();
  if (text === '') return { error: 'the ' + spec.name + ' field is empty' };
  for (const part of text.split(',')) {
    if (part === '') return { error: 'the ' + spec.name + ' field has an empty list item' };
    const slash = part.split('/');
    if (slash.length > 2) return { error: '"' + part + '" in the ' + spec.name + ' field has two steps' };
    let step = 1;
    if (slash.length === 2) {
      const stepText = slash[1] ?? '';
      if (!DIGITS.test(stepText) || Number(stepText) < 1 || Number(stepText) > spec.max + 1) {
        return { error: 'the step in "' + part + '" (' + spec.name + ') is not a number from 1 to ' + (spec.max + 1) };
      }
      step = Number(stepText);
    }
    const range = slash[0] ?? '';
    let from: number;
    let to: number;
    if (range === '*' || (range === '?' && (spec.name === 'day of month' || spec.name === 'day of week'))) {
      from = spec.min;
      to = spec.name === 'day of week' ? 6 : spec.max;
    } else {
      const ends = range.split('-');
      if (ends.length > 2) return { error: '"' + part + '" in the ' + spec.name + ' field is not a range' };
      const a = fieldValue(ends[0] ?? '', spec);
      if (a === undefined) return { error: '"' + (ends[0] ?? '') + '" is not a valid ' + spec.name };
      from = a;
      if (ends.length === 2) {
        const b = fieldValue(ends[1] ?? '', spec);
        if (b === undefined) return { error: '"' + (ends[1] ?? '') + '" is not a valid ' + spec.name };
        if (b < a) return { error: 'the range "' + range + '" in the ' + spec.name + ' field runs backwards' };
        to = b;
      } else {
        // "5/15" means from 5 to the end in steps of 15.
        to = slash.length === 2 ? (spec.name === 'day of week' ? 6 : spec.max) : a;
      }
    }
    for (let value = from; value <= to; value += step) values.add(spec.name === 'day of week' && value === 7 ? 0 : value);
  }
  return { values };
}

/** Five fields: minute hour day-of-month month day-of-week. */
export function parseCron(expression: string): CronParseResult {
  const source = expression.trim().split(' ').filter((part) => part !== '').join(' ');
  const parts = source === '' ? [] : source.split(' ');
  if (parts.length !== 5) {
    return { ok: false, error: 'a cron needs five fields (minute hour day-of-month month day-of-week), got ' + parts.length };
  }
  const parsed: Set<number>[] = [];
  let lastDay = false;
  for (let i = 0; i < 5; i += 1) {
    const text = parts[i] ?? '';
    const spec = FIELDS[i] as FieldSpec;
    if (i === 2 && text.toUpperCase() === 'L') {
      lastDay = true;
      parsed.push(new Set());
      continue;
    }
    const field = parseField(text, spec);
    if ('error' in field) return { ok: false, error: field.error };
    parsed.push(field.values);
  }
  const star = (text: string): boolean => text === '*' || text === '?';
  return {
    ok: true,
    cron: {
      source,
      minutes: [...(parsed[0] as Set<number>)].sort((a, b) => a - b),
      hours: [...(parsed[1] as Set<number>)].sort((a, b) => a - b),
      days: parsed[2] as Set<number>,
      lastDay,
      months: parsed[3] as Set<number>,
      weekdays: parsed[4] as Set<number>,
      dayStar: !lastDay && star(parts[2] ?? ''),
      weekdayStar: star(parts[4] ?? ''),
    },
  };
}

/** True for a name Intl accepts, such as "Asia/Kolkata" or "UTC". */
export function isValidTimeZone(tz: string): boolean {
  if (tz === '' || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The machine's own zone, or UTC when Intl does not say. */
export function systemTimeZone(): string {
  try {
    const tz = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === 'string' && isValidTimeZone(tz) ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

interface Wall {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let found = formatters.get(tz);
  if (found === undefined) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    });
    formatters.set(tz, found);
  }
  return found;
}

/** The wall clock in `tz` at instant `ms`. */
export function wallClock(ms: number, tz: string): Wall {
  const out: Wall = { y: 0, mo: 0, d: 0, h: 0, mi: 0 };
  for (const part of formatter(tz).formatToParts(new Date(ms))) {
    const value = Number(part.value);
    if (part.type === 'year') out.y = value;
    else if (part.type === 'month') out.mo = value;
    else if (part.type === 'day') out.d = value;
    else if (part.type === 'hour') out.h = value === 24 ? 0 : value;
    else if (part.type === 'minute') out.mi = value;
  }
  return out;
}

/** Local minus UTC, in ms, at instant `ms`. */
function offsetAt(ms: number, tz: string): number {
  const w = wallClock(ms, tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - (ms - (((ms % MINUTE) + MINUTE) % MINUTE));
}

function sameWall(a: Wall, y: number, mo: number, d: number, h: number, mi: number): boolean {
  return a.y === y && a.mo === mo && a.d === d && a.h === h && a.mi === mi;
}

/**
 * The instant a wall-clock time in `tz` means. Twice (fall back): the first.
 * Never (spring forward): the same clock reading with the offset from before
 * the jump, which lands just after it (02:30 becomes 03:30).
 */
export function localToInstant(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  const before = offsetAt(asUtc - 2 * DAY, tz);
  const offsets = new Set([before, offsetAt(asUtc, tz), offsetAt(asUtc + 2 * DAY, tz)]);
  let best: number | undefined;
  for (const offset of offsets) {
    const candidate = asUtc - offset;
    if (sameWall(wallClock(candidate, tz), y, mo, d, h, mi) && (best === undefined || candidate < best)) best = candidate;
  }
  return best ?? asUtc - before;
}

function daysInMonth(y: number, mo: number): number {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

function dayMatches(cron: CronExpression, y: number, mo: number, d: number): boolean {
  const weekday = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  const dom = cron.lastDay ? d === daysInMonth(y, mo) : cron.days.has(d);
  const dow = cron.weekdays.has(weekday);
  // Vixie cron: with both fields restricted, either one matching is enough.
  if (cron.dayStar && cron.weekdayStar) return true;
  if (cron.dayStar) return dow;
  if (cron.weekdayStar) return dom;
  return dom || dow;
}

/** Long enough to find "0 0 29 2 1" (a Monday the 29th of February). */
const MAX_SEARCH_DAYS = 366 * 28;

/** The first run strictly after `afterMs` (minute precision), or undefined if there is none. */
export function nextRun(cron: CronExpression, tz: string, afterMs: number): number | undefined {
  const start = Math.floor(afterMs / MINUTE) * MINUTE + MINUTE;
  const first = wallClock(start, tz);
  const firstMinute = first.h * 60 + first.mi;
  for (let offset = 0; offset < MAX_SEARCH_DAYS; offset += 1) {
    const date = new Date(Date.UTC(first.y, first.mo - 1, first.d + offset));
    const y = date.getUTCFullYear();
    const mo = date.getUTCMonth() + 1;
    const d = date.getUTCDate();
    if (!cron.months.has(mo) || !dayMatches(cron, y, mo, d)) continue;
    let best: number | undefined;
    let bestMinute = 0;
    for (const h of cron.hours) {
      for (const mi of cron.minutes) {
        const minuteOfDay = h * 60 + mi;
        // Earlier on the first day is already past; the margin covers a DST shift.
        if (offset === 0 && minuteOfDay < firstMinute - 180) continue;
        // Wall order is instant order except across a DST gap, which moves a time by at most a few hours.
        if (best !== undefined && minuteOfDay > bestMinute + 180) break;
        const instant = localToInstant(y, mo, d, h, mi, tz);
        if (instant >= start && (best === undefined || instant < best)) {
          best = instant;
          bestMinute = minuteOfDay;
        }
      }
    }
    if (best !== undefined) return best;
  }
  return undefined;
}

export interface DueDecision {
  /** Run now. */
  run: boolean;
  /** A scheduled time older than the grace window was skipped. */
  skippedAt?: number;
  /** The scheduled time being run (the latest within the window). */
  at?: number;
}

/**
 * What one tick should do. `last` is when it last ran (or was created).
 * Any scheduled time in (last, now] within the grace window runs once;
 * a missed time older than that is skipped and reported.
 */
export function decideDue(cron: CronExpression, tz: string, last: number, now: number, graceMs: number): DueDecision {
  const first = nextRun(cron, tz, last);
  if (first === undefined || first > now) return { run: false };
  const windowStart = Math.max(last, now - graceMs - 1);
  const recent = nextRun(cron, tz, windowStart);
  const skipped = first < now - graceMs ? { skippedAt: first } : {};
  if (recent !== undefined && recent <= now) return { run: true, at: recent, ...skipped };
  return { run: false, ...skipped };
}

/** "Mon 2026-12-28 08:00 Asia/Kolkata". */
export function formatInZone(ms: number, tz: string): string {
  const w = wallClock(ms, tz);
  const weekday = DAY_NAMES[new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay()] ?? '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return weekday.charAt(0).toUpperCase() + weekday.slice(1) + ' ' + w.y + '-' + pad(w.mo) + '-' + pad(w.d) + ' ' + pad(w.h) + ':' + pad(w.mi) + ' ' + tz;
}

// ---------------------------------------------------------------------------
// Risk of a request
// ---------------------------------------------------------------------------

/** Words that make a request destructive whatever else it says. */
const DESTRUCTIVE_WORDS = new Set([
  'delete', 'deletes', 'deleting', 'remove', 'removes', 'removing', 'rm', 'rmdir', 'unlink', 'drop', 'drops', 'truncate',
  'destroy', 'destroys', 'wipe', 'wipes', 'purge', 'purges', 'erase', 'erases', 'shred', 'format', 'mkfs', 'kill', 'pkill',
  'killall', 'terminate', 'terminates', 'uninstall', 'uninstalls', 'prune', 'revoke', 'revokes', 'shutdown', 'reboot',
  'poweroff', 'halt', 'overwrite', 'overwrites', 'rollback', 'reset', 'clean', 'cleanup', 'nuke', 'flush', 'evict', 'scale-to-zero',
]);
const WORD_SPLIT = new RegExp('[^a-z0-9_-]+');

export type RequestRisk = 'read' | 'write' | 'destructive';

export interface RequestRiskResult {
  risk: RequestRisk;
  reasons: string[];
}

export interface RequestRiskContext {
  security: Pick<SecurityLayer, 'validateCommand'>;
}

/**
 * How a free-text request reads before anything parses it. Only decides
 * "destructive or not": whether it is read-only is the daemon's call at run
 * time, so anything that is not destructive is reported as 'write' (it may
 * ask). Conservative on purpose: "clean up the logs" is refused.
 */
export function requestRisk(text: string, context: RequestRiskContext): RequestRiskResult {
  const reasons: string[] = [];
  const lower = text.toLowerCase();
  const words = lower.split(WORD_SPLIT).filter((word) => word !== '');
  const hit = words.find((word) => DESTRUCTIVE_WORDS.has(word));
  if (hit !== undefined) reasons.push('it says "' + hit + '"');
  const shell = classifyShellCommand(text);
  if (shell.risk === 'destructive') reasons.push(shell.reason);
  try {
    context.security.validateCommand(text);
  } catch (err) {
    reasons.push('the command blocklist refuses it: ' + ((err instanceof Error ? err.message : String(err)).split(NL)[0] ?? 'blocked'));
  }
  if (reasons.length > 0) return { risk: 'destructive', reasons };
  return { risk: 'write', reasons: ['read-only commands run directly; anything else asks the creator first'] };
}

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

export const SCHEDULE_LIMITS = {
  schedules: 100,
  requestChars: 1000,
  intentChars: 200,
  fileBytes: 256 * 1024,
} as const;

export const SCHEDULE_ID_PATTERN = new RegExp('^s-[0-9a-f]{8}$');

export interface ScheduleLastRun {
  at: number;
  status: 'ok' | 'failed' | 'refused' | 'waiting' | 'expired' | 'denied' | 'skipped';
  detail?: string;
  approvalId?: string;
  expiresAt?: number;
}

export interface Schedule {
  id: string;
  cron: string;
  tz: string;
  /** What it is for, in a few words. */
  intent: string;
  /** What is sent to handleCommand, as the creator. */
  request: string;
  /** Owner key as text ("123456", "dashboard:local", "cli"). */
  createdBy: string;
  /** The approval owner the request runs as; absent for a CLI schedule (any authorized chat may approve). */
  owner?: ApprovalOwner;
  /** Always 'write': a schedule can never be allowed anything destructive. */
  riskCeiling: 'write';
  createdAt: number;
  enabled: boolean;
  /** The last time it ran or a missed time was skipped (catch-up bookkeeping). */
  lastTickAt?: number;
  lastRun?: ScheduleLastRun;
}

export interface ScheduleDefinition {
  cron: string;
  tz: string;
  intent: string;
  request: string;
}

export type DefinitionCheck =
  | { ok: true; cron: CronExpression; risk: RequestRiskResult }
  | { ok: false; problems: string[]; destructive: boolean };

/** Single-line, printable, within the limit. */
function cleanText(value: string, limit: number): string | undefined {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > limit) return undefined;
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return undefined;
  }
  return trimmed;
}

/** The definition-time check. A destructive request is refused here and never saved. */
export function checkScheduleDefinition(def: ScheduleDefinition, context: RequestRiskContext, modelRisk?: RequestRisk): DefinitionCheck {
  const problems: string[] = [];
  const cron = parseCron(def.cron);
  if (!cron.ok) problems.push('cron: ' + cron.error);
  if (!isValidTimeZone(def.tz)) problems.push('"' + def.tz + '" is not an IANA time zone (for example Asia/Kolkata or UTC)');
  const request = cleanText(def.request, SCHEDULE_LIMITS.requestChars);
  if (request === undefined) problems.push('the request must be 1 to ' + SCHEDULE_LIMITS.requestChars + ' characters on one line');
  if (cleanText(def.intent, SCHEDULE_LIMITS.intentChars) === undefined) problems.push('the intent must be 1 to ' + SCHEDULE_LIMITS.intentChars + ' characters on one line');
  if (request !== undefined && request.startsWith('/')) {
    problems.push('a schedule runs a plain request, not a slash command (/agent, /runbook and the rest are not scheduled)');
  }
  let destructive = false;
  let risk: RequestRiskResult = { risk: 'write', reasons: [] };
  if (request !== undefined) {
    risk = requestRisk(request, context);
    if (modelRisk === 'destructive' && risk.risk !== 'destructive') {
      risk = { risk: 'destructive', reasons: ['the model reads it as destructive'] };
    }
    if (risk.risk === 'destructive') {
      destructive = true;
      problems.push('scheduled jobs can never run destructive actions (' + risk.reasons.join('; ') + ')');
    }
  }
  if (problems.length > 0 || !cron.ok) return { ok: false, problems, destructive };
  return { ok: true, cron: cron.cron, risk };
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

export const SCHEDULES_FILE = 'schedules.json';

const ScheduleFileSchema = z.object({
  version: z.literal(1),
  schedules: z.array(
    z.object({
      id: z.string().regex(SCHEDULE_ID_PATTERN),
      cron: z.string(),
      tz: z.string(),
      intent: z.string(),
      request: z.string(),
      createdBy: z.string(),
      owner: z.union([z.string(), z.number()]).optional(),
      riskCeiling: z.literal('write'),
      createdAt: z.number(),
      enabled: z.boolean(),
      lastTickAt: z.number().optional(),
      lastRun: z
        .object({
          at: z.number(),
          status: z.enum(['ok', 'failed', 'refused', 'waiting', 'expired', 'denied', 'skipped']),
          detail: z.string().optional(),
          approvalId: z.string().optional(),
          expiresAt: z.number().optional(),
        })
        .optional(),
    }),
  ),
});

export function schedulesPath(stateDir: string): string {
  return path.join(stateDir, SCHEDULES_FILE);
}

/** Every schedule on file. A missing file is none; a damaged one is none too, and logged. */
export function readSchedules(stateDir: string): Schedule[] {
  const file = schedulesPath(stateDir);
  let text: string;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > SCHEDULE_LIMITS.fileBytes) {
      logger.warn('schedules.json is not a regular file or is too large; no schedules run', { file });
      return [];
    }
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return [];
  }
  try {
    const parsed = ScheduleFileSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      logger.warn('schedules.json is not valid; no schedules run', { file });
      return [];
    }
    return parsed.data.schedules.map((entry) => {
      const { owner, lastTickAt, lastRun, ...rest } = entry;
      return {
        ...rest,
        ...(owner === undefined ? {} : { owner }),
        ...(lastTickAt === undefined ? {} : { lastTickAt }),
        ...(lastRun === undefined ? {} : { lastRun: dropUndefined(lastRun) as unknown as ScheduleLastRun }),
      };
    });
  } catch {
    logger.warn('schedules.json is not JSON; no schedules run', { file });
    return [];
  }
}

function dropUndefined(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) if (entry !== undefined) out[key] = entry;
  return out;
}

/** Owner-only (0600), written to a temporary file and renamed so a crash never leaves half a file. */
export function writeSchedules(stateDir: string, schedules: readonly Schedule[]): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = schedulesPath(stateDir);
  const temp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(temp, JSON.stringify({ version: 1, schedules }, null, 2) + NL, { mode: 0o600 });
  try {
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

export function newScheduleId(): string {
  return 's-' + randomBytes(4).toString('hex');
}

export type AddScheduleResult = { ok: true; schedule: Schedule } | { ok: false; problems: string[]; destructive: boolean };

/** Check, then save. Used by the confirmation and by `vigyl schedule add`. */
export function addSchedule(
  stateDir: string,
  def: ScheduleDefinition,
  creator: { createdBy: string; owner?: ApprovalOwner },
  context: RequestRiskContext,
  now: number = Date.now(),
): AddScheduleResult {
  const check = checkScheduleDefinition(def, context);
  if (!check.ok) return check;
  const schedules = readSchedules(stateDir);
  if (schedules.length >= SCHEDULE_LIMITS.schedules) {
    return { ok: false, problems: ['there are already ' + SCHEDULE_LIMITS.schedules + ' schedules; delete one first'], destructive: false };
  }
  let id = newScheduleId();
  while (schedules.some((entry) => entry.id === id)) id = newScheduleId();
  const schedule: Schedule = {
    id,
    cron: check.cron.source,
    tz: def.tz,
    intent: def.intent.trim(),
    request: def.request.trim(),
    createdBy: creator.createdBy,
    ...(creator.owner === undefined ? {} : { owner: creator.owner }),
    riskCeiling: 'write',
    createdAt: now,
    enabled: true,
  };
  writeSchedules(stateDir, [...schedules, schedule]);
  return { ok: true, schedule };
}

/** Remove one. 'not_yours' when the caller names an owner that is not the creator. */
export function deleteSchedule(stateDir: string, id: string, owner?: ApprovalOwner): 'deleted' | 'unknown' | 'not_yours' {
  const schedules = readSchedules(stateDir);
  const found = schedules.find((entry) => entry.id === id);
  if (found === undefined) return 'unknown';
  if (owner !== undefined && found.owner !== undefined && String(found.owner) !== String(owner)) return 'not_yours';
  writeSchedules(stateDir, schedules.filter((entry) => entry.id !== id));
  return 'deleted';
}

/** One line per schedule, with its next run. */
export function formatSchedules(schedules: readonly Schedule[], now: number = Date.now()): string {
  if (schedules.length === 0) return 'No schedules. Add one with /schedule <when> <what>, for example: /schedule every weekday at 8am summarize overnight errors';
  const lines: string[] = [];
  for (const schedule of schedules) {
    const cron = parseCron(schedule.cron);
    const next = cron.ok && isValidTimeZone(schedule.tz) ? nextRun(cron.cron, schedule.tz, now) : undefined;
    lines.push(
      schedule.id + ': ' + schedule.cron + ' ' + schedule.tz + ': ' + schedule.request +
        ' (by ' + schedule.createdBy + (schedule.enabled ? '' : ', disabled') + ')',
    );
    lines.push('  next: ' + (next === undefined ? 'never' : formatInZone(next, schedule.tz)) +
      (schedule.lastRun === undefined ? '' : '; last: ' + schedule.lastRun.status + ' ' + new Date(schedule.lastRun.at).toISOString()));
  }
  return lines.join(NL);
}

// ---------------------------------------------------------------------------
// Natural language
// ---------------------------------------------------------------------------

export const ScheduleSpecSchema = z.object({
  cron: z.string().describe('Five-field cron: minute hour day-of-month month day-of-week'),
  tz: z.string().describe('IANA time zone, or an empty string to use the default'),
  intent: z.string().describe('What the job is for, in a few words'),
  request: z.string().describe('The request to send to Vigyl each time, without the timing words'),
  risk: z.enum(['read', 'write', 'destructive']).describe('What the request does to the system'),
  understood: z.boolean().describe('False when the text does not describe a schedule'),
});

export type ScheduleSpec = z.infer<typeof ScheduleSpecSchema>;

const SCHEDULE_SYSTEM = [
  'You turn a scheduling request for a DevOps assistant into a cron entry.',
  'Return a five-field cron (minute hour day-of-month month day-of-week; 0 is Sunday; weekdays are 1-5).',
  'tz: an IANA time zone only if the text names one or a city; otherwise an empty string.',
  'request: the task itself, as the person would type it once, without the timing words.',
  'intent: a short label for the task.',
  'risk: read if the task only looks at things, write if it changes anything, destructive if it deletes, removes, kills, wipes, drops or overwrites anything.',
  'understood: false if the text does not say both when and what.',
  'Example: "every weekday at 8am summarize overnight errors" gives cron "0 8 * * 1-5", request "summarize overnight errors".',
].join(NL);

export type ScheduleParse = { ok: true; definition: ScheduleDefinition; modelRisk: RequestRisk } | { ok: false; reason: string };

/** Ask the model (schema-constrained; the providers use temperature 0 where the model takes one). */
export async function parseScheduleText(text: string, llm: LlmProvider, defaultTz: string): Promise<ScheduleParse> {
  const response = await llm.structured({
    schemaName: 'schedule_spec',
    schema: ScheduleSpecSchema,
    system: SCHEDULE_SYSTEM,
    user: text,
    maxTokens: 300,
    timeoutMs: 30_000,
    what: 'parse the schedule',
  });
  const spec = response.parsed;
  if (spec === undefined || !spec.understood) {
    return { ok: false, reason: 'That did not read as a schedule. Say when and what, for example: /schedule every weekday at 8am summarize overnight errors' };
  }
  return {
    ok: true,
    definition: { cron: spec.cron, tz: spec.tz.trim() === '' ? defaultTz : spec.tz.trim(), intent: spec.intent, request: spec.request },
    modelRisk: spec.risk,
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export type ScheduleRequest =
  | { action: 'usage'; message: string }
  | { action: 'list' }
  | { action: 'delete'; id: string }
  | { action: 'add'; text: string };

export const SCHEDULE_USAGE = 'Usage: /schedule <when> <what> (for example: /schedule every weekday at 8am summarize overnight errors), /schedules, or /schedule delete <id>';

/** "/schedule ...", "/schedules". Undefined for anything else. */
export function parseScheduleCommand(text: string): ScheduleRequest | undefined {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (lower === '/schedules' || lower === '/schedule list') return { action: 'list' };
  if (lower !== '/schedule' && !lower.startsWith('/schedule ')) return undefined;
  const rest = trimmed.slice('/schedule'.length).trim();
  if (rest === '') return { action: 'usage', message: SCHEDULE_USAGE };
  const words = rest.split(' ').filter((word) => word !== '');
  if ((words[0] ?? '').toLowerCase() === 'delete') {
    const id = words[1] ?? '';
    if (words.length !== 2 || !SCHEDULE_ID_PATTERN.test(id)) return { action: 'usage', message: 'Usage: /schedule delete <id> (ids look like s-1a2b3c4d; /schedules lists them)' };
    return { action: 'delete', id };
  }
  if (rest.length > SCHEDULE_LIMITS.requestChars + 200) return { action: 'usage', message: 'That schedule is too long.' };
  return { action: 'add', text: rest };
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

/** What a scheduled job or workflow tells people. */
export interface AutomationNotice {
  /** Who it is for: the creator. Absent: the approver chats. */
  owner?: ApprovalOwner;
  title: string;
  text: string;
  level: 'info' | 'warning' | 'error';
  /** A pending approval to put to a person, with buttons. */
  approval?: ApprovalRequiredResult;
}

export interface SchedulerOptions {
  stateDir: string;
  /** Model for /schedule; without one only `vigyl schedule add --cron` works. */
  llm?: LlmProvider;
  defaultTz: string;
  graceMs: number;
  approvalTimeoutSeconds: number;
  security: Pick<SecurityLayer, 'validateCommand'>;
  /** daemon.handleCommand as the creator, with unattended: true. */
  run(request: string, owner: ApprovalOwner | undefined): Promise<CommandResult>;
  /** daemon.deny, for an approval that must not be forwarded. */
  deny(approvalId: string, owner: ApprovalOwner | undefined): void;
  notify(notice: AutomationNotice): void;
  audit(input: AuditInput): void;
  now?: () => number;
}

export interface ScheduleHandleContext {
  owner?: ApprovalOwner;
  delegates?: readonly ApprovalDelegate[];
  charge?: () => void;
}

/** A parsed /schedule waiting for its yes. */
export interface ScheduleDraft {
  definition: ScheduleDefinition;
  createdBy: string;
  owner?: ApprovalOwner;
}

const OUTPUT_CHARS = 600;

function tail(text: string, max: number = OUTPUT_CHARS): string {
  const clean = text.trim();
  return clean.length <= max ? clean : '...' + clean.slice(clean.length - max);
}

/** One short line or block for a notice. */
export function describeResult(result: CommandResult): { status: ScheduleLastRun['status']; text: string } {
  switch (result.status) {
    case 'completed':
      return { status: 'ok', text: '$ ' + result.command + NL + tail(result.output) };
    case 'failed':
      return { status: 'failed', text: '$ ' + result.command + ' failed (' + result.reason + ')' + NL + tail(result.output) };
    case 'tool_result':
      return { status: result.isError ? 'failed' : 'ok', text: result.description + NL + tail(result.text) };
    case 'rejected':
      return { status: 'refused', text: 'Refused: ' + result.reason };
    case 'approval_required':
      return { status: 'waiting', text: 'Waiting for approval: ' + result.description };
    case 'limit_reached':
      return { status: 'failed', text: result.message };
    case 'busy':
    case 'error':
      return { status: 'failed', text: result.reason };
  }
}

export class Scheduler {
  /** Parsed /schedule requests waiting for the one-tap yes. Their own store: a draft can never be claimed as a command. */
  readonly drafts: ApprovalStore<ScheduleDraft>;
  private ticking = false;

  constructor(private readonly options: SchedulerOptions) {
    this.drafts = new ApprovalStore<ScheduleDraft>(
      options.approvalTimeoutSeconds,
      (draft) => 'schedule ' + draft.definition.cron + ' ' + draft.definition.tz + ': ' + draft.definition.request,
    );
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  list(): Schedule[] {
    return readSchedules(this.options.stateDir);
  }

  /** "/schedule ..." from any channel. */
  async handle(request: ScheduleRequest, context: ScheduleHandleContext): Promise<CommandResult> {
    if (request.action === 'usage') return { status: 'rejected', reason: request.message };
    if (request.action === 'list') {
      return { status: 'tool_result', tool: 'schedule', description: 'Schedules', text: formatSchedules(this.list(), this.now()), isError: false };
    }
    if (request.action === 'delete') {
      const outcome = deleteSchedule(this.options.stateDir, request.id, context.owner);
      if (outcome === 'unknown') return { status: 'rejected', reason: 'No schedule ' + request.id + '. /schedules lists them.' };
      if (outcome === 'not_yours') return { status: 'rejected', reason: 'That schedule belongs to someone else.' };
      this.audit('schedule_deleted', context.owner, request.id, 'success');
      return { status: 'tool_result', tool: 'schedule', description: 'Schedule deleted', text: 'Deleted ' + request.id + '.', isError: false };
    }

    if (this.options.llm === undefined) return { status: 'error', reason: 'No model is configured, so /schedule cannot read the text. Use: vigyl schedule add --cron "<cron>" "<request>"' };
    context.charge?.();
    let parsed: ScheduleParse;
    try {
      parsed = await parseScheduleText(request.text, this.options.llm, this.options.defaultTz);
    } catch (err) {
      return { status: 'error', reason: err instanceof Error ? err.message : String(err) };
    }
    if (!parsed.ok) return { status: 'rejected', reason: parsed.reason };
    const check = checkScheduleDefinition(parsed.definition, { security: this.options.security }, parsed.modelRisk);
    if (!check.ok) {
      this.audit('schedule_refused', context.owner, parsed.definition.request.slice(0, 200), 'denied', { problems: check.problems.slice(0, 5), destructive: check.destructive });
      return { status: 'rejected', reason: 'Not scheduled: ' + check.problems.join('; ') };
    }
    const definition = { ...parsed.definition, cron: check.cron.source };
    const draft: ScheduleDraft = {
      definition,
      createdBy: context.owner === undefined ? 'local' : String(context.owner),
      ...(context.owner === undefined ? {} : { owner: context.owner }),
    };
    const reasons = [
      'a schedule is saved only after you confirm what was understood',
      'it runs as you: read-only commands run directly, anything else asks you first, and anything destructive is refused',
    ];
    const approval = this.drafts.create(draft, reasons, context.owner, context.delegates ?? []);
    const next = nextRun(check.cron, definition.tz, this.now());
    return {
      status: 'approval_required',
      approvalId: approval.id,
      command: definition.cron + ' ' + definition.tz + ': ' + definition.request,
      description:
        'Schedule this? ' + definition.cron + ' ' + definition.tz + ': ' + definition.intent +
        (next === undefined ? '' : ' (first run ' + formatInZone(next, definition.tz) + ')'),
      isDestructive: false,
      expiresAt: approval.expiresAt,
      reasons,
    };
  }

  /** The yes: save the draft (checked once more, as it is saved). */
  confirm(approval: PendingApproval<ScheduleDraft>): CommandResult {
    const draft = approval.subject;
    const added = addSchedule(
      this.options.stateDir,
      draft.definition,
      { createdBy: draft.createdBy, ...(draft.owner === undefined ? {} : { owner: draft.owner }) },
      { security: this.options.security },
      this.now(),
    );
    if (!added.ok) return { status: 'rejected', reason: 'Not scheduled: ' + added.problems.join('; ') };
    this.audit('schedule_added', draft.owner, added.schedule.id, 'success', {
      cron: added.schedule.cron,
      tz: added.schedule.tz,
      request: added.schedule.request.slice(0, 200),
      riskCeiling: added.schedule.riskCeiling,
    });
    const cron = parseCron(added.schedule.cron);
    const next = cron.ok ? nextRun(cron.cron, added.schedule.tz, this.now()) : undefined;
    return {
      status: 'tool_result',
      tool: 'schedule',
      description: 'Scheduled ' + added.schedule.id,
      text:
        'Saved ' + added.schedule.id + ': ' + added.schedule.cron + ' ' + added.schedule.tz + ': ' + added.schedule.request + NL +
        'Next run: ' + (next === undefined ? 'never' : formatInZone(next, added.schedule.tz)) + NL +
        'It runs as you. Anything that is not read-only asks you first; anything destructive is refused. /schedule delete ' + added.schedule.id + ' removes it.',
      isError: false,
    };
  }

  denyDraft(id: string, owner: ApprovalOwner | undefined): boolean {
    return this.drafts.deny(id, owner);
  }

  /**
   * One pass: expire unanswered approvals, then run what is due. `starting`
   * marks the first pass after the daemon starts, when missed runs are
   * caught up (at most once each, within the grace window) or skipped.
   */
  async tick(starting = false): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let ran = 0;
    try {
      const now = this.now();
      this.sweep(now);
      for (const schedule of this.list()) {
        if (!schedule.enabled) continue;
        const cron = parseCron(schedule.cron);
        if (!cron.ok || !isValidTimeZone(schedule.tz)) continue;
        const last = schedule.lastTickAt ?? schedule.createdAt;
        const due = decideDue(cron.cron, schedule.tz, last, now, this.options.graceMs);
        if (!due.run && due.skippedAt === undefined) continue;
        if (due.skippedAt !== undefined) {
          logger.info('Scheduled run missed while the daemon was down; skipped', {
            schedule: schedule.id,
            missed: new Date(due.skippedAt).toISOString(),
            graceMinutes: Math.round(this.options.graceMs / MINUTE),
          });
          this.audit('schedule_skipped', schedule.owner, schedule.id, 'denied', { missed: new Date(due.skippedAt).toISOString(), starting });
        }
        this.update(schedule.id, (entry) => ({ ...entry, lastTickAt: now, ...(due.run ? {} : { lastRun: { at: now, status: 'skipped', detail: 'missed while the daemon was down' } }) }));
        if (!due.run) continue;
        ran += 1;
        await this.runOne(schedule, now, starting && due.at !== undefined && due.at < now - MINUTE);
      }
    } finally {
      this.ticking = false;
    }
    return ran;
  }

  /** Run one schedule now (the tick, or a test). */
  async runOne(schedule: Schedule, now: number = this.now(), catchUp = false): Promise<ScheduleLastRun> {
    const title = 'Scheduled ' + schedule.id + ': ' + schedule.intent;
    // Run-time check: the same rule as when it was saved. A file edited by hand gets no pass.
    const check = checkScheduleDefinition(schedule, { security: this.options.security });
    if (!check.ok) {
      const detail = check.problems.join('; ');
      this.record(schedule.id, { at: now, status: 'refused', detail });
      this.audit('schedule_run', schedule.owner, schedule.id, 'denied', { status: 'refused', problems: check.problems.slice(0, 5) });
      this.notify(schedule, title, 'Refused, nothing ran: ' + detail, 'error');
      return { at: now, status: 'refused', detail };
    }
    let result: CommandResult;
    try {
      result = await this.options.run(schedule.request, schedule.owner);
    } catch (err) {
      result = { status: 'error', reason: err instanceof Error ? err.message : String(err) };
    }
    if (result.status === 'approval_required') {
      if (result.isDestructive) {
        // The daemon refuses destructive work for unattended requests before it asks; this is the backstop.
        this.options.deny(result.approvalId, schedule.owner);
        const detail = 'the request turned out to be destructive: ' + result.command;
        this.record(schedule.id, { at: now, status: 'refused', detail });
        this.audit('schedule_run', schedule.owner, schedule.id, 'denied', { status: 'refused', command: result.command.slice(0, 200) });
        this.notify(schedule, title, 'Refused, nothing ran: scheduled jobs never run destructive actions (' + result.command + ').', 'error');
        return { at: now, status: 'refused', detail };
      }
      const run: ScheduleLastRun = { at: now, status: 'waiting', detail: result.command, approvalId: result.approvalId, expiresAt: result.expiresAt };
      this.record(schedule.id, run);
      this.audit('schedule_run', schedule.owner, schedule.id, 'pending', { status: 'waiting', command: result.command.slice(0, 200) });
      this.options.notify({
        ...(schedule.owner === undefined ? {} : { owner: schedule.owner }),
        title,
        text: 'This scheduled request needs your approval before it runs: ' + result.command,
        level: 'warning',
        approval: result,
      });
      return run;
    }
    const described = describeResult(result);
    const run: ScheduleLastRun = { at: now, status: described.status, detail: tail(described.text, 300) };
    this.record(schedule.id, run);
    this.audit('schedule_run', schedule.owner, schedule.id, described.status === 'ok' ? 'success' : described.status === 'refused' ? 'denied' : 'failure', {
      status: described.status,
      ...(catchUp ? { catchUp: true } : {}),
    });
    this.notify(schedule, title + (catchUp ? ' (caught up after a restart)' : ''), described.text, described.status === 'ok' ? 'info' : 'error');
    return run;
  }

  /**
   * A forwarded approval was answered (daemon.approve or deny). True when it
   * was one of ours.
   */
  settled(approvalId: string, outcome: 'approved' | 'denied', result?: CommandResult): boolean {
    const schedule = this.list().find((entry) => entry.lastRun?.status === 'waiting' && entry.lastRun.approvalId === approvalId);
    if (schedule === undefined) return false;
    const now = this.now();
    if (outcome === 'denied') {
      this.record(schedule.id, { at: now, status: 'denied', detail: 'denied by a person' });
      this.audit('schedule_run', schedule.owner, schedule.id, 'denied', { status: 'denied' });
      return true;
    }
    const described = result === undefined ? { status: 'ok' as const, text: 'approved' } : describeResult(result);
    this.record(schedule.id, { at: now, status: described.status, detail: tail(described.text, 300) });
    this.audit('schedule_run', schedule.owner, schedule.id, described.status === 'ok' ? 'success' : 'failure', { status: described.status, approved: true });
    return true;
  }

  /** Waiting runs whose approval is past its expiry: expired, nothing ran. */
  sweep(now: number = this.now()): number {
    let expired = 0;
    for (const schedule of this.list()) {
      const run = schedule.lastRun;
      if (run?.status !== 'waiting' || run.expiresAt === undefined || run.expiresAt > now) continue;
      expired += 1;
      this.record(schedule.id, { at: now, status: 'expired', detail: 'nobody approved it in time; nothing ran' });
      this.audit('schedule_run', schedule.owner, schedule.id, 'denied', { status: 'expired' });
      this.notify(schedule, 'Scheduled ' + schedule.id + ': ' + schedule.intent, 'Nobody approved it in time, so nothing ran.', 'warning');
    }
    return expired;
  }

  private record(id: string, run: ScheduleLastRun): void {
    this.update(id, (entry) => ({ ...entry, lastRun: run }));
  }

  /** Read, change one entry, write: the CLI may have changed the file since. */
  private update(id: string, change: (entry: Schedule) => Schedule): void {
    try {
      const schedules = readSchedules(this.options.stateDir);
      if (!schedules.some((entry) => entry.id === id)) return;
      writeSchedules(this.options.stateDir, schedules.map((entry) => (entry.id === id ? change(entry) : entry)));
    } catch (err) {
      logger.warn('Could not update schedules.json', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  private notify(schedule: Schedule, title: string, text: string, level: AutomationNotice['level']): void {
    try {
      this.options.notify({ ...(schedule.owner === undefined ? {} : { owner: schedule.owner }), title, text, level });
    } catch (err) {
      logger.warn('Schedule notice failed', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  private audit(event: string, owner: ApprovalOwner | undefined, target: string, outcome: AuditInput['outcome'], detail: Record<string, unknown> = {}): void {
    try {
      this.options.audit({ type: 'schedule', actor: owner === undefined ? 'system' : String(owner), target, outcome, detail: { event, ...detail } });
    } catch {
      // audit() never throws; a fake that does must not change the run.
    }
  }

  clear(): number {
    return this.drafts.clear();
  }
}
