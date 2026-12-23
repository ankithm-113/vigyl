/**
 * The team protocol between the app and the daemon (Month 4 Days 17-18).
 *
 * The daemon answers three commands on the authenticated WebSocket, outside
 * the command log: `/team` (the team snapshot), `/invite` (a one-time token)
 * and `/team remove <deviceId>` (admin only; returns the new snapshot). Their
 * replies carry structured `data`; these parsers are the only place the app
 * trusts that shape, and anything unexpected is rejected, not guessed at.
 */

export type TeamRole = 'admin' | 'member';

export interface TeamMemberView {
  deviceId: string;
  name: string;
  role: TeamRole;
  addedAt: string;
  lastSeen?: string;
  /** This phone's own device. */
  you: boolean;
}

export interface TeamSnapshot {
  seats: { used: number; limit: number | null };
  members: TeamMemberView[];
  pendingInvites: Array<{ expiresAt: string }>;
  /** Whether this phone's device may invite and remove. */
  isAdmin: boolean;
}

export interface InviteToken {
  token: string;
  expiresAt: string;
}

/** What the screens call; the connection controller implements it. */
export interface TeamActions {
  team(): Promise<TeamSnapshot>;
  invite(): Promise<InviteToken>;
  removeMember(deviceId: string): Promise<TeamSnapshot>;
}

/** Raised for a refusal the daemon explained (not admin, seat limit, ...). */
export class TeamRequestError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000;
const isDate = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));

function hexOf(value: unknown, length: number): value is string {
  if (typeof value !== 'string' || value.length !== length) return false;
  for (const c of value) if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
  return true;
}

/** The `data` of a `/team` or `/team remove` reply, or null if it is not one. */
export function parseTeamSnapshot(data: unknown): TeamSnapshot | null {
  if (!isObject(data) || data['status'] !== 'team') return null;
  const seats = data['seats'];
  if (!isObject(seats) || !isCount(seats['used'])) return null;
  const limit = seats['limit'];
  if (limit !== null && !isCount(limit)) return null;
  const members = data['members'];
  const pending = data['pendingInvites'];
  if (!Array.isArray(members) || members.length > 1000 || !Array.isArray(pending) || pending.length > 1000) return null;
  if (typeof data['isAdmin'] !== 'boolean') return null;

  const parsed: TeamMemberView[] = [];
  for (const m of members) {
    if (!isObject(m) || !hexOf(m['deviceId'], 24) || !isText(m['name'], 64) || !isDate(m['addedAt'])) return null;
    if (m['role'] !== 'admin' && m['role'] !== 'member') return null;
    if (m['lastSeen'] !== undefined && !isDate(m['lastSeen'])) return null;
    if (typeof m['you'] !== 'boolean') return null;
    parsed.push({
      deviceId: m['deviceId'],
      name: m['name'],
      role: m['role'],
      addedAt: m['addedAt'],
      ...(m['lastSeen'] === undefined ? {} : { lastSeen: m['lastSeen'] as string }),
      you: m['you'],
    });
  }
  const invites: Array<{ expiresAt: string }> = [];
  for (const p of pending) {
    if (!isObject(p) || !isDate(p['expiresAt'])) return null;
    invites.push({ expiresAt: p['expiresAt'] });
  }
  return { seats: { used: seats['used'], limit }, members: parsed, pendingInvites: invites, isAdmin: data['isAdmin'] };
}

/** The `data` of an `/invite` reply, or null. */
export function parseInvite(data: unknown): InviteToken | null {
  if (!isObject(data) || data['status'] !== 'invite') return null;
  const token = data['token'];
  if (!isInviteToken(token) || !isDate(data['expiresAt'])) return null;
  return { token, expiresAt: data['expiresAt'] as string };
}

/** 'vgi_' + 43 base64url characters (32 random bytes), as the daemon issues them. */
export function isInviteToken(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 47 || !value.startsWith('vgi_')) return false;
  for (const c of value.slice(4)) {
    if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-' || c === '_')) return false;
  }
  return true;
}
