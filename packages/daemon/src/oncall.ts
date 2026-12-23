/**
 * On-call rotation (Month 7 Day 2).
 *
 * Who is on call decides who, besides the requester, may approve a team
 * device's command, so the schedule is security state and is treated like
 * team.json: a validated file under the workspace's .vigyl, owner-only,
 * written atomically, and changed only by an admin device over the
 * authenticated WebSocket or by the machine owner through the local CLI.
 *
 * The guide kept the schedule in the home directory, read it back with a bare
 * JSON.parse and let an HTTP route with a licence header edit it. Here a bad
 * entry is dropped (and logged) on load, every change is checked against the
 * rules below, and a member who leaves the team takes their shifts with them.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

import { logger } from './logger';
import type { TeamMember } from './team';

export const ONCALL_FILE = 'oncall.json';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** A shift is at most this long. */
export const MAX_SHIFT_MS = 31 * DAY_MS;
/** A shift may start at most this far ahead. */
export const MAX_LEAD_MS = 365 * DAY_MS;
/** Shifts that ended longer ago than this are pruned. */
export const PRUNE_AFTER_MS = 30 * DAY_MS;
/** How far ahead the "upcoming" list looks. */
export const UPCOMING_WINDOW_MS = 30 * DAY_MS;
export const MAX_SHIFTS = 500;
export const MAX_UPCOMING = 50;

const SHIFT_ID = new RegExp('^sh_[0-9a-f]{12}$');
/** Device ids minted by addDevice: 12 random bytes as lowercase hex. */
const DEVICE_ID = new RegExp('^[0-9a-f]{24}$');

export function isShiftId(value: string): boolean {
  return SHIFT_ID.test(value);
}

export function isOnCallDeviceId(value: string): boolean {
  return DEVICE_ID.test(value);
}

const ShiftSchema = z.strictObject({
  id: z.string().regex(SHIFT_ID),
  deviceId: z.string().regex(DEVICE_ID),
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  createdBy: z.union([z.literal('owner'), z.string().regex(DEVICE_ID)]),
  createdAt: z.iso.datetime(),
});

export type Shift = z.infer<typeof ShiftSchema>;

/** What a device is shown: the member's name and whether it is the viewer's own shift. */
export interface ShiftView {
  id: string;
  deviceId: string;
  name: string;
  start: string;
  end: string;
  you: boolean;
}

export interface OnCallSnapshot {
  status: 'oncall';
  isAdmin: boolean;
  current: ShiftView | null;
  upcoming: ShiftView[];
  /** Who an admin can schedule; empty for members. */
  members: Array<{ deviceId: string; name: string }>;
}

export type ShiftChange = { ok: true; shift: Shift } | { ok: false; reason: string };

/** The part of TeamManager the schedule needs. */
export type OnCallTeam = Pick<{ members(): TeamMember[] }, 'members'>;

export interface OnCallStoreOptions {
  stateDir: string;
  team: OnCallTeam;
  now?: () => Date;
  randomBytes?: (size: number) => Buffer;
}

/** ISO 8601 with Z or an offset, so a time is never read in the server's local zone. */
const InputTime = z.iso.datetime({ offset: true });

function parseInputTime(value: string): number | undefined {
  if (!InputTime.safeParse(value).success) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export class OnCallStore {
  private readonly file: string;
  private readonly now: () => Date;
  private readonly random: (size: number) => Buffer;

  constructor(private readonly options: OnCallStoreOptions) {
    this.file = path.join(options.stateDir, ONCALL_FILE);
    this.now = options.now ?? (() => new Date());
    this.random = options.randomBytes ?? randomBytes;
  }

  /** Every kept shift, sorted by start. */
  shifts(): Shift[] {
    return this.load().map((shift) => ({ ...shift }));
  }

  /** The shift covering now, if any. Start inclusive, end exclusive. */
  current(): Shift | undefined {
    const now = this.now().getTime();
    const found = this.load().find((shift) => Date.parse(shift.start) <= now && now < Date.parse(shift.end));
    return found === undefined ? undefined : { ...found };
  }

  /** Shifts starting within the next 30 days, not counting the current one. */
  upcoming(): Shift[] {
    const now = this.now().getTime();
    return this.load()
      .filter((shift) => {
        const start = Date.parse(shift.start);
        return start > now && start <= now + UPCOMING_WINDOW_MS;
      })
      .slice(0, MAX_UPCOMING)
      .map((shift) => ({ ...shift }));
  }

  add(deviceId: string, startText: string, endText: string, createdBy: string): ShiftChange {
    const id = deviceId.trim();
    if (!isOnCallDeviceId(id)) return { ok: false, reason: 'That is not a device id. See /team for the ids.' };
    if (createdBy !== 'owner' && !isOnCallDeviceId(createdBy)) return { ok: false, reason: 'Unknown requester.' };
    const members = this.options.team.members();
    if (!members.some((member) => member.deviceId === id)) {
      return { ok: false, reason: 'That device is not on this team.' };
    }
    const start = parseInputTime(startText.trim());
    const end = parseInputTime(endText.trim());
    if (start === undefined || end === undefined) {
      return { ok: false, reason: 'Times must be ISO 8601 with a zone, like 2026-12-25T09:00:00Z.' };
    }
    if (end <= start) return { ok: false, reason: 'The shift must end after it starts.' };
    if (end - start > MAX_SHIFT_MS) return { ok: false, reason: 'A shift can be at most 31 days long.' };
    const now = this.now().getTime();
    if (end <= now) return { ok: false, reason: 'That shift has already ended.' };
    if (start > now + MAX_LEAD_MS) return { ok: false, reason: 'A shift can start at most 365 days ahead.' };

    const shifts = this.load();
    const clash = shifts.find((shift) => start < Date.parse(shift.end) && Date.parse(shift.start) < end);
    if (clash !== undefined) {
      return { ok: false, reason: 'That overlaps shift ' + clash.id + ' (' + clash.start + ' to ' + clash.end + ').' };
    }
    if (shifts.length >= MAX_SHIFTS) return { ok: false, reason: 'The schedule is full (500 shifts).' };

    const shift: Shift = {
      id: 'sh_' + this.random(6).toString('hex'),
      deviceId: id,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      createdBy,
      createdAt: new Date(now).toISOString(),
    };
    if (shifts.some((existing) => existing.id === shift.id)) {
      return { ok: false, reason: 'Could not make a unique shift id. Try again.' };
    }
    shifts.push(shift);
    this.save(shifts);
    logger.info('On-call shift added', { shiftId: shift.id, deviceId: id, start: shift.start, end: shift.end, by: createdBy });
    return { ok: true, shift: { ...shift } };
  }

  remove(shiftId: string, by: string): ShiftChange {
    const id = shiftId.trim();
    if (!isShiftId(id)) return { ok: false, reason: 'That is not a shift id. See /oncall for the ids.' };
    const shifts = this.load();
    const index = shifts.findIndex((shift) => shift.id === id);
    if (index === -1) return { ok: false, reason: 'No shift with that id.' };
    const [removed] = shifts.splice(index, 1);
    this.save(shifts);
    logger.info('On-call shift removed', { shiftId: id, by });
    return { ok: true, shift: { ...removed! } };
  }

  /** The /oncall reply. Members see the schedule; only admins get the member list to schedule from. */
  snapshot(viewer: string, isAdmin: boolean): OnCallSnapshot {
    const members = this.options.team.members();
    const names = new Map(members.map((member) => [member.deviceId, member.name]));
    const view = (shift: Shift): ShiftView => ({
      id: shift.id,
      deviceId: shift.deviceId,
      name: names.get(shift.deviceId) ?? shift.deviceId,
      start: shift.start,
      end: shift.end,
      you: shift.deviceId === viewer,
    });
    const current = this.current();
    return {
      status: 'oncall',
      isAdmin,
      current: current === undefined ? null : view(current),
      upcoming: this.upcoming().map(view),
      members: isAdmin ? members.map((member) => ({ deviceId: member.deviceId, name: member.name })) : [],
    };
  }

  /**
   * Read, validate and tidy the schedule. Entries that fail the schema, repeat
   * an id, overlap an earlier one, belong to a device that left the team, or
   * ended more than 30 days ago are dropped; the file is rewritten when that
   * changed anything, so a removed member's shifts do not come back.
   */
  private load(): Shift[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('On-call schedule could not be read; treating it as empty', {
          reason: (err as NodeJS.ErrnoException).code ?? 'unknown',
        });
      }
      return [];
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      logger.warn('On-call schedule is not valid JSON; treating it as empty');
      return [];
    }
    const entries = typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { shifts?: unknown }).shifts)
      ? ((parsed as { shifts: unknown[] }).shifts)
      : undefined;
    if (entries === undefined) {
      logger.warn('On-call schedule has no shifts list; treating it as empty');
      return [];
    }

    const members = new Set(this.options.team.members().map((member) => member.deviceId));
    const cutoff = this.now().getTime() - PRUNE_AFTER_MS;
    const kept: Shift[] = [];
    let invalid = 0;
    let changed = false;
    for (const entry of entries) {
      const result = ShiftSchema.safeParse(entry);
      if (!result.success) {
        invalid++;
        changed = true;
        continue;
      }
      const shift = result.data;
      const start = Date.parse(shift.start);
      const end = Date.parse(shift.end);
      const sound =
        end > start &&
        end - start <= MAX_SHIFT_MS &&
        !kept.some((other) => other.id === shift.id || (start < Date.parse(other.end) && Date.parse(other.start) < end));
      if (!sound) {
        invalid++;
        changed = true;
        continue;
      }
      if (end < cutoff) {
        changed = true;
        continue;
      }
      if (!members.has(shift.deviceId)) {
        // An empty team is what an unreadable or corrupt team.json looks like (a team with a schedule always has its
        // admin): hide the shifts but keep them on disk, or one bad read of team.json would delete the whole schedule.
        if (members.size > 0) changed = true;
        continue;
      }
      kept.push(shift);
    }
    if (invalid > 0) logger.warn('Dropped invalid on-call shifts', { count: invalid });
    kept.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    if (kept.length > MAX_SHIFTS) {
      kept.length = MAX_SHIFTS;
      changed = true;
    }
    if (changed) {
      try {
        this.save(kept);
      } catch (err) {
        logger.warn('On-call schedule could not be tidied', { reason: err instanceof Error ? err.message : String(err) });
      }
    }
    return kept;
  }

  private save(shifts: Shift[]): void {
    const sorted = [...shifts].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    fs.mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    // Windows ignores POSIX modes. chmod repairs permissions on existing paths.
    fs.chmodSync(this.options.stateDir, 0o700);
    const temporary = this.file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify({ shifts: sorted }, null, 2), { mode: 0o600, flag: 'wx' });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, this.file);
    } catch (err) {
      fs.rmSync(temporary, { force: true });
      throw err;
    }
  }
}
