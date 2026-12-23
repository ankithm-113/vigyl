import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { BillingManager } from './billing';
import { TeamManager, type InviteCreated } from './team';

const DAY_MS = 24 * 60 * 60 * 1000;
const INVALID = { ok: false, reason: 'This invite is not valid. Ask for a new one.' };
let workspace: string;
let stateDir: string;
let date: Date;
let limit: number | null;
let entropy: number;

function manager(): TeamManager {
  return new TeamManager({
    stateDir, seatLimit: () => limit, now: () => date,
    randomBytes: size => Buffer.alloc(size, ++entropy),
  });
}
function advance(ms: number): void { date = new Date(date.getTime() + ms); }
function invite(team: TeamManager, by = 'owner'): InviteCreated {
  const result = team.createInvite(by);
  assert.ok(result.ok);
  return result;
}
function stateFile(): string { return path.join(stateDir, 'team.json'); }
function persisted(): string { return fs.readFileSync(stateFile(), 'utf8'); }
const newDevice = async () => ({ deviceId: 'member-device' });

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-team-'));
  stateDir = path.join(workspace, '.vigyl');
  date = new Date('2026-12-15T12:00:00Z');
  limit = 10;
  entropy = 0;
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('team', () => {
  // Month 4 phone test: TEAM showed a device added by `vigyl device add` under its id.
  it('names owner-added devices by their label and renames members still named by id', () => {
    const team = manager();
    team.sync(['old-device']);
    assert.equal(team.members()[0]!.name, 'old-device');
    team.sync([
      { deviceId: 'old-device', label: 'Ankith phone' },
      { deviceId: 'new-device', label: '  Laptop  ' },
      { deviceId: 'bad-label', label: 'x'.repeat(65) },
      { deviceId: 'no-label' },
    ]);
    const names = Object.fromEntries(manager().members().map(member => [member.deviceId, member.name]));
    assert.deepEqual(names, {
      'old-device': 'Ankith phone', 'new-device': 'Laptop', 'bad-label': 'bad-label', 'no-label': 'no-label',
    });
  });

  it('keeps a name chosen at redemption when the device label differs', async () => {
    const team = manager();
    team.sync(['admin']);
    const created = invite(team);
    assert.ok((await team.redeemInvite(created.token, 'Priya', newDevice)).ok);
    team.sync([{ deviceId: 'admin' }, { deviceId: 'member-device', label: 'Priya phone (invited)' }]);
    assert.equal(manager().members().find(member => member.deviceId === 'member-device')!.name, 'Priya');
  });

  it('bootstraps existing and later owner-added devices as admins, reconciles revocations and persists', () => {
    const team = manager();
    team.sync(['first', 'second']);
    assert.equal(team.seatsUsed(), 2);
    assert.equal(team.isAdmin('first'), true);
    assert.equal(team.isAdmin('second'), true);
    assert.equal(team.isMember('unknown'), false);
    team.sync(['second', 'third', 'third']);
    const restarted = manager();
    assert.equal(restarted.isMember('first'), false);
    assert.equal(restarted.isAdmin('third'), true);
    assert.deepEqual(restarted.members().map(member => member.deviceId), ['second', 'third']);
    const copy = restarted.members();
    copy[0]!.role = 'member';
    assert.equal(restarted.isAdmin('second'), true);
    assert.equal(restarted.removeMember('third'), true);
    assert.equal(restarted.removeMember('third'), false);
    assert.equal(manager().isMember('third'), false);
  });

  it('allows admin and owner invites but not members or unknown devices', async () => {
    const team = manager();
    team.sync(['admin']);
    const token = invite(team, 'admin').token;
    const redeemed = await team.redeemInvite(token, '  Teammate  ', newDevice);
    assert.deepEqual(redeemed, { ok: true, member: {
      deviceId: 'member-device', name: 'Teammate', role: 'member', addedAt: date.toISOString(),
    } });
    team.sync(['admin', 'member-device']);
    assert.equal(team.isMember('member-device'), true);
    assert.equal(team.isAdmin('member-device'), false);
    assert.equal(team.createInvite('member-device').ok, false);
    assert.equal(team.createInvite('unknown').ok, false);
    assert.ok(invite(team, 'owner').token);
  });

  it('counts pending invites, checks the current limit at creation and redemption', async () => {
    const team = manager();
    team.sync(['admin']);
    limit = 2;
    const created = invite(team);
    assert.equal(team.seatsUsed(), 2);
    assert.deepEqual(team.pendingInvites(), [{ expiresAt: created.expiresAt }]);
    const refused = team.createInvite('admin');
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.match(refused.reason, /limit.*2/i);
      assert.match(refused.reason, /vigyl.dev.pricing/);
    }
    limit = 1;
    let calls = 0;
    const result = await team.redeemInvite(created.token, 'Person', async () => { calls++; return newDevice(); });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /limit.*1/i);
    assert.equal(calls, 0);
    limit = 2;
    assert.equal((await team.redeemInvite(created.token, 'Person', newDevice)).ok, true);
    assert.equal(team.seatsUsed(), 2);
    assert.deepEqual(team.pendingInvites(), []);
  });

  it('persists only the token hash, with private permissions and a 24-hour expiry', () => {
    const team = manager();
    const created = invite(team);
    assert.match(created.token, /^vgi_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.expiresAt, new Date(date.getTime() + DAY_MS).toISOString());
    assert.equal(persisted().includes(created.token), false);
    assert.ok(persisted().includes(createHash('sha256').update(created.token).digest('hex')));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(stateFile()).mode & 0o777, 0o600);
      fs.chmodSync(stateFile(), 0o644);
      invite(team);
      assert.equal(fs.statSync(stateFile()).mode & 0o777, 0o600);
    }
  });

  it('redeems at 23h59m but not at 24h; unknown, used and expired tokens have one reason', async () => {
    const team = manager();
    const first = invite(team);
    const second = invite(team);
    advance(DAY_MS - 60_000);
    assert.equal((await team.redeemInvite(first.token, 'Person', newDevice)).ok, true);
    assert.deepEqual(await manager().redeemInvite(first.token, 'Person', newDevice), INVALID);
    advance(60_000);
    assert.deepEqual(await team.redeemInvite(second.token, 'Person', newDevice), INVALID);
    assert.deepEqual(await team.redeemInvite('unknown', 'Person', newDevice), INVALID);
    assert.equal(team.seatsUsed(), 1);
    assert.deepEqual(team.pendingInvites(), []);
  });

  it('consumes synchronously: concurrent redemptions call createDevice exactly once', async () => {
    const team = manager();
    const { token } = invite(team);
    let calls = 0;
    let finish!: (device: { deviceId: string }) => void;
    const createDevice = () => {
      calls++;
      return new Promise<{ deviceId: string }>(resolve => { finish = resolve; });
    };
    const first = team.redeemInvite(token, 'Person', createDevice);
    const second = team.redeemInvite(token, 'Person', createDevice);
    assert.equal(calls, 1);
    assert.deepEqual(await second, INVALID);
    finish({ deviceId: 'member-device' });
    assert.equal((await first).ok, true);
    assert.equal(team.members().length, 1);
    assert.match(persisted(), /"usedBy": "member-device"/);
  });

  it('reserves the seat while device creation is in flight', async () => {
    const team = manager();
    limit = 2;
    team.sync(['admin']);
    const { token } = invite(team);
    let finish!: (device: { deviceId: string }) => void;
    const pending = team.redeemInvite(token, 'Person', () =>
      new Promise(resolve => { finish = resolve; }));
    assert.equal(team.createInvite('owner').ok, false);
    finish({ deviceId: 'member-device' });
    assert.equal((await pending).ok, true);
    assert.equal(team.seatsUsed(), 2);
  });

  it('leaves an invite consumed if creation throws and propagates the original error', async () => {
    const team = manager();
    const { token } = invite(team);
    const error = new Error('device creation failed');
    await assert.rejects(team.redeemInvite(token, 'Person', async () => { throw error; }), error);
    assert.deepEqual(await manager().redeemInvite(token, 'Person', newDevice), INVALID);
    assert.equal(team.seatsUsed(), 0);
  });

  it('requires a trimmed printable name of 1-64 characters without consuming on validation failure', async () => {
    const team = manager();
    const { token } = invite(team);
    for (const name of ['   ', 'a'.repeat(65), 'A' + String.fromCharCode(10) + 'B', 'A' + String.fromCharCode(127) + 'B']) {
      assert.equal((await team.redeemInvite(token, name, newDevice)).ok, false);
    }
    assert.equal(team.pendingInvites().length, 1);
    assert.equal((await team.redeemInvite(token, '  Ada  ', newDevice)).ok, true);
    assert.equal(team.members()[0]?.name, 'Ada');
  });

  it('throttles touches per device to one save per minute', () => {
    const team = manager();
    team.sync(['first', 'second']);
    team.touch('first');
    const previous = persisted();
    advance(59_999);
    team.touch('first');
    team.touch('missing');
    assert.equal(persisted(), previous);
    team.touch('second');
    assert.equal(team.members()[1]?.lastSeen, date.toISOString());
    advance(1);
    team.touch('first');
    assert.equal(team.members()[0]?.lastSeen, date.toISOString());
  });

  it('drops used and expired invites more than seven days old on save', async () => {
    const team = manager();
    const used = invite(team);
    const expired = invite(team);
    await team.redeemInvite(used.token, 'Person', newDevice);
    const usedHash = createHash('sha256').update(used.token).digest('hex');
    const expiredHash = createHash('sha256').update(expired.token).digest('hex');
    advance(7 * DAY_MS + 1);
    invite(team);
    assert.equal(persisted().includes(usedHash), false);
    assert.equal(persisted().includes(expiredHash), true);
    advance(DAY_MS);
    invite(team);
    assert.equal(persisted().includes(expiredHash), false);
  });

  it('recovers corrupt or schema-invalid state and bootstraps authorized devices again', () => {
    fs.mkdirSync(stateDir);
    for (const corrupt of ['{', JSON.stringify({ members: [{ deviceId: 'admin', role: 'bad' }], invites: [] })]) {
      fs.writeFileSync(stateFile(), corrupt);
      const team = manager();
      assert.deepEqual(team.members(), []);
      team.sync(['admin']);
      assert.equal(team.isAdmin('admin'), true);
      assert.equal(manager().isAdmin('admin'), true);
    }
  });

  it('sees invites and member changes made by another manager in the same workspace', async () => {
    const daemon = manager();
    daemon.sync(['admin']);
    const cli = manager();
    const { token } = invite(cli);
    assert.equal((await daemon.redeemInvite(token, 'Person', newDevice)).ok, true);
    assert.equal(cli.isMember('member-device'), true);
    cli.removeMember('member-device');
    assert.equal(daemon.isMember('member-device'), false);
  });
});

// Month 6 Day 6: an Enterprise licence has no seat limit (null), so seats never block an invite.
describe('team with unlimited seats', () => {
  it('creates and redeems invites past any count when the limit is null', async () => {
    const team = manager();
    team.sync(['admin']);
    limit = null;
    assert.equal(team.seatLimit(), null);
    const created = Array.from({ length: 30 }, () => invite(team, 'admin'));
    assert.equal(team.seatsUsed(), 31);
    let device = 0;
    for (const { token } of created.slice(0, 12)) {
      const result = await team.redeemInvite(token, 'Person', async () => ({ deviceId: 'member-' + ++device }));
      assert.equal(result.ok, true);
    }
    assert.equal(team.members().length, 13);
    assert.equal(team.seatsUsed(), 31);
    // A limit coming back (licence expired to free) applies again at once.
    limit = 1;
    assert.equal(team.createInvite('admin').ok, false);
  });

  it('a real Enterprise BillingManager gives the team no seat limit', async () => {
    const billing = new BillingManager({
      stateDir, billingUrl: 'https://billing.example', now: () => date,
      fetch: async () => Response.json({ valid: true, plan: 'enterprise', seats: null, validUntil: '2028-01-01T00:00:00Z' }),
    });
    await billing.init();
    assert.equal((await billing.activateLicense('fixture-license_ab12')).success, true);
    const team = new TeamManager({ stateDir, seatLimit: () => billing.seatLimit(), now: () => date,
      randomBytes: size => Buffer.alloc(size, ++entropy) });
    team.sync(['admin']);
    for (let i = 0; i < 15; i++) assert.equal(team.createInvite('admin').ok, true);
    assert.equal(team.seatLimit(), null);
    assert.equal(team.seatsUsed(), 16);
  });
});
