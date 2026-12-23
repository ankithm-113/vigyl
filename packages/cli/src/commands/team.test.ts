import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { addDevice, BillingManager, TeamManager, listDevices, VigylConfigSchema } from '@vigylx/daemon';
import { teamInvite, teamRemove, teamStatus } from './team';

const KEY = 'fixture-license_ab12';
let workspace: string;
let stateDir: string;

function options() {
  return {
    loadConfig: () => VigylConfigSchema.parse({
      workspace_root: workspace,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
      billing: { url: 'https://billing.example' },
    }),
    fetch: async () => Response.json({ valid: true, plan: 'team', validUntil: '2099-01-01T00:00:00Z', seats: 10 }),
  };
}
function output(t: TestContext): { read: () => string; clear: () => void } {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return { read: () => lines.join(String.fromCharCode(10)), clear: () => { lines.length = 0; } };
}
async function activateTeam(): Promise<void> {
  const billing = new BillingManager({ stateDir, billingUrl: 'https://billing.example', fetch: options().fetch });
  assert.equal((await billing.activateLicense(KEY)).success, true);
}
function manager(): TeamManager {
  return new TeamManager({ stateDir, seatLimit: () => 10 });
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-team-'));
  stateDir = path.join(workspace, '.vigyl');
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl team', () => {
  it('shows a fresh workspace owner device as an admin without printing secrets', async t => {
    const device = await addDevice(workspace, 'My phone');
    const printed = output(t);
    assert.equal(await teamStatus(options()), 0);
    assert.match(printed.read(), /Plan: FREE/);
    assert.ok(printed.read().includes('Seats: 1/1 used'));
    assert.match(printed.read(), /Members: 1/);
    assert.match(printed.read(), /admin/);
    assert.ok(printed.read().includes(device.deviceId));
    assert.match(printed.read(), /Last seen: Never/);
    assert.match(printed.read(), /Pending invites: 0/);
    assert.ok(!printed.read().includes(device.secret));
    assert.equal(manager().isAdmin(device.deviceId), true);
  });

  it('prints an invite exactly once, persists only its hash, and status shows just its expiry', async t => {
    const device = await addDevice(workspace, 'My phone');
    await activateTeam();
    const printed = output(t);
    assert.equal(await teamInvite(options()), 0);
    const tokens = printed.read().match(/vgi_[A-Za-z0-9_-]{43}/g) ?? [];
    assert.equal(tokens.length, 1);
    const token = tokens[0]!;
    const hash = createHash('sha256').update(token).digest('hex');
    const persisted = fs.readFileSync(path.join(stateDir, 'team.json'), 'utf8');
    assert.ok(!persisted.includes(token));
    assert.ok(persisted.includes(hash));
    const expiry = manager().pendingInvites()[0]?.expiresAt;
    assert.ok(expiry);
    assert.ok(printed.read().includes(expiry));
    assert.match(printed.read(), /Servers > Add Server > Invite Token/);
    printed.clear();
    assert.equal(await teamStatus(options()), 0);
    assert.match(printed.read(), /Plan: TEAM/);
    assert.ok(printed.read().includes('Seats: 2/10 used'));
    assert.match(printed.read(), /Pending invites: 1/);
    assert.ok(printed.read().includes(expiry));
    for (const secret of [token, hash, device.secret, KEY]) assert.ok(!printed.read().includes(secret));
  });

  it('refuses an invite when a free-plan device fills the one seat', async t => {
    await addDevice(workspace);
    const printed = output(t);
    assert.equal(await teamInvite(options()), 1);
    assert.match(printed.read(), /Seat limit reached [(]1[)]/);
    assert.ok(printed.read().includes('vigyl.dev/pricing'));
    assert.ok(!printed.read().includes('vgi_'));
    assert.equal(manager().pendingInvites().length, 0);
  });

  it('revokes and removes a member and allows removing an admin when another remains', async t => {
    const admin = await addDevice(workspace);
    const secondAdmin = await addDevice(workspace);
    const team = manager();
    team.sync([admin.deviceId, secondAdmin.deviceId]);
    const invite = team.createInvite('owner');
    assert.ok(invite.ok);
    const redeemed = await team.redeemInvite(invite.token, 'Teammate', () => addDevice(workspace, 'Teammate'));
    assert.ok(redeemed.ok);
    const id = redeemed.member.deviceId;
    const printed = output(t);
    assert.equal(await teamRemove(id, options()), 0);
    assert.match(printed.read(), /Revoked/);
    assert.equal(listDevices(workspace).some(device => device.deviceId === id), false);
    assert.equal(manager().isMember(id), false);
    assert.equal(await teamRemove(secondAdmin.deviceId, options()), 0);
    assert.equal(listDevices(workspace).length, 1);
    assert.equal(manager().isMember(secondAdmin.deviceId), false);
    assert.equal(manager().isAdmin(admin.deviceId), true);
  });

  it('refuses to remove the last admin or an unknown device', async t => {
    const admin = await addDevice(workspace);
    const printed = output(t);
    assert.equal(await teamRemove(admin.deviceId, options()), 1);
    assert.match(printed.read(), /Cannot remove the last admin/);
    assert.equal(listDevices(workspace).length, 1);
    assert.equal(manager().isAdmin(admin.deviceId), true);
    assert.equal(await teamRemove('unknown', options()), 1);
    assert.match(printed.read(), /No team member/);
  });

  it('an Enterprise licence shows unlimited seats and invites past ten', async t => {
    await addDevice(workspace, 'My phone');
    const enterprise = { ...options(),
      fetch: async () => Response.json({ valid: true, plan: 'enterprise', validUntil: '2099-01-01T00:00:00Z', seats: null }) };
    const billing = new BillingManager({ stateDir, billingUrl: 'https://billing.example', fetch: enterprise.fetch });
    assert.equal((await billing.activateLicense(KEY)).success, true);
    const printed = output(t);
    for (let i = 0; i < 12; i++) assert.equal(await teamInvite(enterprise), 0);
    printed.clear();
    assert.equal(await teamStatus(enterprise), 0);
    assert.match(printed.read(), /Plan: ENTERPRISE/);
    assert.ok(printed.read().includes('Seats: 13 used, unlimited'));
  });
});
