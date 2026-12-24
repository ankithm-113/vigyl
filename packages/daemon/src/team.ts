import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { audit } from './audit-log';

export type TeamRole = 'admin' | 'member';

export interface TeamMember {
  deviceId: string;
  name: string;
  role: TeamRole;
  addedAt: string;
  lastSeen?: string;
}

export interface InviteCreated { ok: true; token: string; expiresAt: string }
export type InviteResult = InviteCreated | { ok: false; reason: string };
export type RedeemResult = { ok: true; member: TeamMember } | { ok: false; reason: string };

export interface TeamManagerOptions {
  stateDir: string;
  /** null means unlimited (an Enterprise licence): seats never block an invite. */
  seatLimit: () => number | null;
  now?: () => Date;
  randomBytes?: (size: number) => Buffer;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const INVALID_INVITE = 'This invite is not valid. Ask for a new one.';
const slash = String.fromCharCode(92);
const nonPrintable = new RegExp([slash + 'p{C}', slash + 'p{Zl}', slash + 'p{Zp}'].join('|'), 'u');
function validName(name: string): boolean {
  return name === name.trim() && [...name].length >= 1 && [...name].length <= 64 && !nonPrintable.test(name);
}

const MemberSchema = z.strictObject({
  deviceId: z.string().min(1),
  name: z.string().refine(validName),
  role: z.enum(['admin', 'member']),
  addedAt: z.iso.datetime(),
  lastSeen: z.iso.datetime().optional(),
});
const InviteSchema = z.strictObject({
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  usedAt: z.iso.datetime().optional(),
  usedBy: z.string().min(1).optional(),
}).refine(invite =>
  Date.parse(invite.expiresAt) - Date.parse(invite.createdAt) === DAY_MS &&
  (invite.usedBy === undefined || invite.usedAt !== undefined));
const TeamSchema = z.strictObject({
  members: z.array(MemberSchema),
  invites: z.array(InviteSchema),
}).refine(team =>
  new Set(team.members.map(member => member.deviceId)).size === team.members.length &&
  new Set(team.invites.map(invite => invite.hash)).size === team.invites.length);
type TeamState = z.infer<typeof TeamSchema>;
type StoredInvite = z.infer<typeof InviteSchema>;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export class TeamManager {
  private readonly file: string;
  private readonly now: () => Date;
  private readonly random: (size: number) => Buffer;
  private readonly inFlight = new Set<string>();

  constructor(private readonly options: TeamManagerOptions) {
    this.file = path.join(options.stateDir, 'team.json');
    this.now = options.now ?? (() => new Date());
    this.random = options.randomBytes ?? randomBytes;
  }

  /**
   * Bring the member list in line with the authorized devices. Pass each
   * device's label: without it a device added by `vigyl device add` showed in
   * TEAM under its id (Month 4 phone test). A member still named by its id is
   * renamed once its label is known; a name chosen at redemption is kept.
   */
  sync(authorizedDevices: readonly (string | { deviceId: string; label?: string })[]): void {
    const team = this.load();
    const labels = new Map<string, string | undefined>();
    for (const device of authorizedDevices) {
      if (typeof device === 'string') {
        if (!labels.has(device)) labels.set(device, undefined);
      } else {
        const label = device.label?.trim();
        labels.set(device.deviceId, label !== undefined && validName(label) ? label : labels.get(device.deviceId));
      }
    }
    const previous = team.members.length;
    for (const gone of team.members.filter(member => !labels.has(member.deviceId))) {
      audit(this.options.stateDir, { type: 'team_member_removed', actor: 'system', target: gone.deviceId, outcome: 'success', detail: { reason: 'device revoked' } });
    }
    team.members = team.members.filter(member => labels.has(member.deviceId));
    let changed = previous !== team.members.length;
    for (const member of team.members) {
      const label = labels.get(member.deviceId);
      if (label !== undefined && member.name === member.deviceId) {
        member.name = label;
        changed = true;
      }
    }
    for (const [deviceId, label] of labels) {
      if (team.members.some(member => member.deviceId === deviceId)) continue;
      // Only the local machine owner can add a device outside an invite.
      team.members.push({ deviceId, name: label ?? deviceId, role: 'admin', addedAt: this.now().toISOString() });
      audit(this.options.stateDir, { type: 'team_member_added', actor: 'owner', target: deviceId, outcome: 'success', detail: { role: 'admin' } });
      changed = true;
    }
    if (changed) this.save(team);
  }

  createInvite(by: string): InviteResult {
    const team = this.load();
    if (by !== 'owner' && !team.members.some(member => member.deviceId === by && member.role === 'admin')) {
      return { ok: false, reason: 'Only admins can create invites.' };
    }
    const now = this.now();
    const limit = this.options.seatLimit();
    if (limit !== null && this.countSeats(team, now) + this.inFlight.size >= limit) {
      return { ok: false, reason: this.limitReason(limit) };
    }
    const token = 'vgi_' + this.random(32).toString('base64url');
    const hash = hashToken(token);
    if (team.invites.some(invite => invite.hash === hash)) {
      return { ok: false, reason: 'Could not create a unique invite. Try again.' };
    }
    const expiresAt = new Date(now.getTime() + DAY_MS).toISOString();
    team.invites.push({ hash, createdAt: now.toISOString(), expiresAt });
    this.save(team);
    return { ok: true, token, expiresAt };
  }

  async redeemInvite(token: string, name: string, createDevice: () => Promise<{ deviceId: string }>): Promise<RedeemResult> {
    const team = this.load();
    const now = this.now();
    const hash = hashToken(token);
    const invite = team.invites.find(candidate => candidate.hash === hash);
    if (!invite || !this.isPending(invite, now)) return { ok: false, reason: INVALID_INVITE };
    name = name.trim();
    if (!validName(name)) return { ok: false, reason: 'Name must contain 1-64 printable characters.' };
    const limit = this.options.seatLimit();
    // This invite already occupies one seat; redemption converts that seat to a member.
    if (limit !== null && this.countSeats(team, now) + this.inFlight.size > limit) {
      return { ok: false, reason: this.limitReason(limit) };
    }

    // Persist consumption before yielding, even if device creation subsequently fails.
    invite.usedAt = now.toISOString();
    this.save(team);
    this.inFlight.add(hash);
    try {
      const { deviceId } = await createDevice();
      const member: TeamMember = { deviceId, name, role: 'member', addedAt: this.now().toISOString() };
      const latest = this.load();
      const consumed = latest.invites.find(candidate => candidate.hash === hash);
      if (consumed) consumed.usedBy = deviceId;
      latest.members = latest.members.filter(existing => existing.deviceId !== deviceId);
      latest.members.push(member);
      this.save(latest);
      audit(this.options.stateDir, { type: 'team_member_added', actor: name, target: deviceId, outcome: 'success', detail: { role: 'member', via: 'invite' } });
      return { ok: true, member: { ...member } };
    } finally {
      this.inFlight.delete(hash);
    }
  }

  isAdmin(deviceId: string): boolean {
    return this.load().members.some(member => member.deviceId === deviceId && member.role === 'admin');
  }

  isMember(deviceId: string): boolean {
    return this.load().members.some(member => member.deviceId === deviceId);
  }

  members(): TeamMember[] {
    return this.load().members.map(member => ({ ...member }));
  }

  pendingInvites(): Array<{ expiresAt: string }> {
    const now = this.now();
    return this.load().invites.filter(invite => this.isPending(invite, now)).map(({ expiresAt }) => ({ expiresAt }));
  }

  /** The limit every check uses, so what the app shows is what is enforced. null: unlimited. */
  seatLimit(): number | null {
    return this.options.seatLimit();
  }

  seatsUsed(): number {
    return this.countSeats(this.load(), this.now());
  }

  /** `by` is who removed it, for the audit log: an admin device id, or 'owner' for the CLI. */
  removeMember(deviceId: string, by = 'owner'): boolean {
    const team = this.load();
    const index = team.members.findIndex(member => member.deviceId === deviceId);
    if (index === -1) return false;
    team.members.splice(index, 1);
    this.save(team);
    audit(this.options.stateDir, { type: 'team_member_removed', actor: by, target: deviceId, outcome: 'success' });
    return true;
  }

  touch(deviceId: string): void {
    const team = this.load();
    const member = team.members.find(candidate => candidate.deviceId === deviceId);
    if (!member) return;
    const now = this.now();
    if (member.lastSeen !== undefined && now.getTime() - Date.parse(member.lastSeen) < 60_000) return;
    member.lastSeen = now.toISOString();
    this.save(team);
  }

  private isPending(invite: StoredInvite, now: Date): boolean {
    return invite.usedAt === undefined && Date.parse(invite.expiresAt) > now.getTime();
  }

  private countSeats(team: TeamState, now: Date): number {
    return team.members.length + team.invites.filter(invite => this.isPending(invite, now)).length;
  }

  private limitReason(limit: number): string {
    return `Seat limit reached (${limit}). Upgrade at vigyl.dev/pricing or run vigyl license activate <key>.`;
  }

  private load(): TeamState {
    // The CLI and daemon share the same workspace; refresh rather than keeping a stale snapshot.
    try {
      const parsed = TeamSchema.safeParse(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      if (parsed.success) return parsed.data;
    } catch {
      // Missing or corrupt state is recovered by sync with the authorized device list.
    }
    return { members: [], invites: [] };
  }

  private save(team: TeamState): void {
    const cutoff = this.now().getTime() - 7 * DAY_MS;
    team.invites = team.invites.filter(invite => Date.parse(invite.usedAt ?? invite.expiresAt) >= cutoff);
    fs.mkdirSync(this.options.stateDir, { recursive: true, mode: 0o700 });
    // Windows ignores POSIX modes. chmod repairs permissions on existing paths.
    fs.chmodSync(this.options.stateDir, 0o700);
    const temporary = this.file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(team, null, 2), { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, this.file);
  }
}
