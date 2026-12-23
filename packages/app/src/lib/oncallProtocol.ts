export interface OnCallMember {
  deviceId: string;
  name: string;
}

export interface ShiftView extends OnCallMember {
  id: string;
  start: string;
  end: string;
  you: boolean;
}

export interface OnCallSnapshot {
  status: 'oncall';
  isAdmin: boolean;
  current: ShiftView | null;
  upcoming: ShiftView[];
  members: OnCallMember[];
}

export interface OnCallActions {
  oncall(): Promise<OnCallSnapshot>;
  addShift(deviceId: string, start: string, end: string): Promise<OnCallSnapshot>;
  removeShift(id: string): Promise<OnCallSnapshot>;
}

export class OnCallRequestError extends Error {}

const DAY = 86_400_000;
const deviceId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{24}$/.test(v);
const shiftId = (v: unknown): v is string => typeof v === 'string' && /^sh_[0-9a-f]{12}$/.test(v);

function utc(value: unknown): value is string {
  if (typeof value !== 'string' ||
      !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,3})?Z$/.test(value)) return false;
  // Date.parse normalizes impossible dates and midnight written as 24:00.
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

function validPeriod(start: string, end: string): boolean {
  const duration = Date.parse(end) - Date.parse(start);
  return duration > 0 && duration <= 31 * DAY;
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

// The team limit counts Unicode code points. Keep names on a single line
// so attribution cannot introduce another line above the approval command.
export function isOnCallName(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.trim() !== value || [...value].length > 64) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

function member(value: Record<string, unknown>): value is Record<string, unknown> & OnCallMember {
  return deviceId(value.deviceId) && isOnCallName(value.name);
}

function shift(value: unknown): value is ShiftView {
  return exact(value, ['id', 'deviceId', 'name', 'start', 'end', 'you']) &&
    member(value) && shiftId(value.id) && typeof value.you === 'boolean' &&
    utc(value.start) && utc(value.end) && validPeriod(value.start, value.end);
}

export function parseOnCallSnapshot(data: unknown): OnCallSnapshot | null {
  if (!exact(data, ['status', 'isAdmin', 'current', 'upcoming', 'members'])) return null;
  const { status, isAdmin, current, upcoming, members } = data;
  if (status !== 'oncall' || typeof isAdmin !== 'boolean' ||
      (current !== null && !shift(current)) || !Array.isArray(upcoming) || upcoming.length > 50 ||
      !Array.isArray(members) || (!isAdmin && members.length > 0)) return null;

  const devices = new Set<string>();
  for (const m of members) {
    if (!exact(m, ['deviceId', 'name']) || !member(m) || devices.has(m.deviceId)) return null;
    devices.add(m.deviceId);
  }
  // The daemon decides what is current. Only compare shifts to each other here.
  const ids = new Set(current ? [current.id] : []);
  let lastEnd = current ? Date.parse(current.end) : -Infinity;
  for (const item of upcoming) {
    if (!shift(item) || ids.has(item.id) || Date.parse(item.start) < lastEnd) return null;
    ids.add(item.id);
    lastEnd = Date.parse(item.end);
  }
  return { status, isAdmin, current, upcoming, members };
}

export function onCallCommand(): string {
  return '/oncall';
}

export function addShiftCommand(device: string, start: string, end: string, now = Date.now()): string {
  if (!deviceId(device)) throw new OnCallRequestError('Invalid device id.');
  if (!utc(start) || !utc(end)) throw new OnCallRequestError('Invalid shift time.');
  if (!validPeriod(start, end)) throw new OnCallRequestError('End must be after start and within 31 days.');
  if (Date.parse(start) > now + 365 * DAY) throw new OnCallRequestError('Start must be within 365 days.');
  if (Date.parse(end) < now) throw new OnCallRequestError('End cannot be in the past.');
  return '/oncall add ' + device + ' ' + start + ' ' + end;
}

export function removeShiftCommand(id: string): string {
  if (!shiftId(id)) throw new OnCallRequestError('Invalid shift id.');
  return '/oncall remove ' + id;
}
