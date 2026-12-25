/**
 * Bans (part 2, feature 98): address validation, the allow-list, the
 * commands per backend, expiry, and auto-ban being off by default.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  BanAllowList,
  BanManager,
  banCommand,
  checkBanTarget,
  readBans,
  setupCommands,
  sshClientAddress,
  unbanCommand,
  windowsRuleName,
} from './auto-ban';
import { parseIp, type ParsedIp } from './ip-address';
import type { CommandRunner } from './log-analyzer';
import { AutoBanConfigSchema } from './security-trust-config';

const HOUR = 60 * 60 * 1000;

function ip(text: string): ParsedIp {
  const parsed = parseIp(text);
  assert.ok(parsed !== undefined);
  return parsed;
}

function allowList(overrides: { allow?: string[]; ban_private?: boolean } = {}, env: NodeJS.ProcessEnv = {}, devices: string[] = []): BanAllowList {
  return new BanAllowList({ config: { allow: overrides.allow ?? [], ban_private: overrides.ban_private ?? false }, env, deviceAddresses: () => devices });
}

describe('what can be banned', () => {
  it('one IPv4 or IPv6 address only: no hostname, no CIDR, no junk', () => {
    const allow = allowList();
    assert.equal(checkBanTarget('203.0.113.9', allow).ok, true);
    assert.equal(checkBanTarget('2001:db8::9', allow).ok, true);
    for (const bad of ['example.com', 'evil.example.org', '203.0.113.0/24', '2001:db8::/48', '203.0.113.9; rm -rf /', '$(id)', '', '0.0.0.0', '255.255.255.255', '224.0.0.5', '::']) {
      const result = checkBanTarget(bad, allow);
      assert.equal(result.ok, false, bad);
    }
    const cidr = checkBanTarget('203.0.113.0/24', allow);
    assert.ok(!cidr.ok && cidr.reason.includes('CIDR'));
    const host = checkBanTarget('example.com', allow);
    assert.ok(!host.ok && host.reason.includes('hostnames'));
  });

  it('the allow-list is never banned: config entries, the SSH client, paired devices, private ranges', () => {
    const allow = allowList({ allow: ['198.51.100.0/24', '2001:db8:1::5'] }, { SSH_CONNECTION: '203.0.113.77 51515 10.0.0.2 22' }, ['::ffff:192.0.2.44']);
    const refused = (text: string): string => {
      const result = checkBanTarget(text, allow);
      assert.equal(result.ok, false, text);
      return result.ok ? '' : result.reason;
    };
    assert.ok(refused('198.51.100.200').includes('auto_ban.allow'));
    assert.ok(refused('2001:db8:1::5').includes('auto_ban.allow'));
    assert.ok(refused('203.0.113.77').includes('SSH client'));
    assert.ok(refused('192.0.2.44').includes('paired device'));
    assert.ok(refused('10.1.2.3').includes('private'));
    assert.ok(refused('127.0.0.1').includes('private'));
    assert.ok(refused('fe80::1').includes('private'));
    assert.equal(checkBanTarget('203.0.113.78', allow).ok, true);
    // Private ranges only with ban_private, and the SSH client is protected even then.
    const opted = allowList({ ban_private: true }, { SSH_CONNECTION: '10.0.0.9 1 10.0.0.2 22' });
    assert.equal(checkBanTarget('10.1.2.3', opted).ok, true);
    assert.equal(checkBanTarget('10.0.0.9', opted).ok, false);
  });

  it('reads SSH_CONNECTION and SSH_CLIENT, and ignores junk in them', () => {
    assert.equal(sshClientAddress({ SSH_CONNECTION: '2001:db8::7 5000 2001:db8::1 22' })?.text, '2001:db8::7');
    assert.equal(sshClientAddress({ SSH_CLIENT: '203.0.113.5 5000 22' })?.text, '203.0.113.5');
    assert.equal(sshClientAddress({ SSH_CONNECTION: 'host.example 5000 x 22' }), undefined);
    assert.equal(sshClientAddress({}), undefined);
  });

  it('bad allow entries are reported, not trusted as "allow everything"', () => {
    const allow = allowList({ allow: ['not-an-ip', '0.0.0.0/0x'] });
    assert.deepEqual(allow.invalidEntries, ['not-an-ip', '0.0.0.0/0x']);
    assert.equal(checkBanTarget('203.0.113.9', allow).ok, true);
  });
});

describe('the commands', () => {
  it('are argument arrays per backend with only the canonical address in them', () => {
    const v4 = ip('203.0.113.9');
    const v6 = ip('2001:DB8::9');
    assert.deepEqual(banCommand('nftables', v4, 24), { file: 'nft', args: ['add', 'element', 'inet', 'vigyl', 'banned', '{', '203.0.113.9', 'timeout', '24h', '}'] });
    assert.deepEqual(banCommand('nftables', v6, 2).args.slice(4, 7), ['banned6', '{', '2001:db8::9']);
    assert.deepEqual(unbanCommand('nftables', v4), { file: 'nft', args: ['delete', 'element', 'inet', 'vigyl', 'banned', '{', '203.0.113.9', '}'] });
    assert.deepEqual(banCommand('ufw', v4, 24), { file: 'ufw', args: ['insert', '1', 'deny', 'from', '203.0.113.9', 'comment', 'vigyl-ban'] });
    assert.deepEqual(banCommand('pf', v4, 24), { file: 'pfctl', args: ['-a', 'vigyl', '-t', 'banned', '-T', 'add', '203.0.113.9'] });
    const windows = banCommand('windows', v6, 24);
    assert.equal(windows.file, 'powershell.exe');
    assert.ok(windows.args[3]!.includes("-RemoteAddress '2001:db8::9'"));
    assert.equal(windowsRuleName(v6), 'vigyl-ban-2001-db8--9');
    for (const backend of ['nftables', 'ufw', 'pf', 'windows'] as const) {
      for (const command of [banCommand(backend, v4, 1), unbanCommand(backend, v4), ...setupCommands(backend, '/tmp/x.conf')]) {
        assert.ok(Array.isArray(command.args));
        // No argument ever starts with "-" followed by a digit (nft would read it as an option).
        assert.ok(command.args.every((arg) => typeof arg === 'string' && !/^-[0-9]/.test(arg)), JSON.stringify(command));
      }
    }
    assert.throws(() => banCommand('nftables', v4, 0));
    assert.throws(() => banCommand('nftables', { family: 4, text: "1.2.3.4' ; rm", bytes: [1, 2, 3, 4] }, 1));
  });
});

describe('the ban manager', () => {
  let dir: string;
  let now: number;
  let calls: string[][];
  let fail: boolean;
  const runner: CommandRunner = async (file, args) => {
    calls.push([file, ...args]);
    return fail ? { kind: 'failed', stdout: '' } : { kind: 'ok', stdout: '' };
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-bans-'));
    now = Date.parse('2026-12-25T10:00:00Z');
    calls = [];
    fail = false;
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function manager(overrides: Record<string, unknown> = {}, devices: string[] = [], backend = 'pf', env: NodeJS.ProcessEnv = {}): BanManager {
    const config = AutoBanConfigSchema.parse({ backend, ...overrides });
    return new BanManager({ stateDir: dir, auditDir: dir, config, allow: new BanAllowList({ config, env, deviceAddresses: () => devices }), runner, now: () => now });
  }

  it('auto-ban is off by default', async () => {
    const config = AutoBanConfigSchema.parse({});
    assert.equal(config.enabled, false);
    assert.equal(config.duration_hours, 24);
    assert.equal(config.ban_private, false);
    assert.ok(config.threshold.failures >= 10);
    assert.equal(await manager().maybeAutoBan('203.0.113.9', 10_000, 'brute force'), undefined);
    assert.equal(calls.length, 0);
    // The threshold cannot be configured low.
    assert.throws(() => AutoBanConfigSchema.parse({ threshold: { failures: 3 } }));
  });

  it('when enabled, bans only at or above the threshold, still allow-listed, still expiring', async () => {
    const bans = manager({ enabled: true, threshold: { failures: 30, window_minutes: 10 } }, ['198.51.100.7']);
    assert.equal(await bans.maybeAutoBan('203.0.113.9', 29, 'brute force'), undefined);
    assert.equal(calls.length, 0);
    const banned = await bans.maybeAutoBan('203.0.113.9', 30, 'brute force');
    assert.ok(banned?.ok);
    assert.equal(banned.record.by, 'auto');
    assert.equal(banned.record.expiresAt, now + 24 * HOUR);
    const device = await bans.maybeAutoBan('198.51.100.7', 500, 'brute force');
    assert.ok(device !== undefined && !device.ok && device.reason.includes('paired device'));
    const audit = fs.readdirSync(path.join(dir, 'audit')).map((name) => fs.readFileSync(path.join(dir, 'audit', name), 'utf8')).join('');
    assert.ok(audit.includes('"ip_ban"'));
    assert.ok(audit.includes('"auto"'));
  });

  it('apply re-checks the allow-list: a phone that connected since the proposal is not banned', async () => {
    const devices: string[] = [];
    const bans = manager({}, devices);
    const proposal = await bans.propose('203.0.113.50', 'brute force');
    assert.ok(proposal.ok);
    devices.push('203.0.113.50');
    const applied = await bans.apply('203.0.113.50', 'brute force', 'approval');
    assert.ok(!applied.ok && applied.reason.includes('paired device'));
    assert.equal(calls.length, 0);
    assert.deepEqual(readBans(dir), []);
  });

  it('propose runs nothing; apply sets the backend up once, bans, records; expiry lifts it', async () => {
    const bans = manager();
    const proposal = await bans.propose('203.0.113.9', 'brute force');
    assert.ok(proposal.ok && proposal.proposal.command === 'pfctl -a vigyl -t banned -T add 203.0.113.9');
    assert.equal(calls.length, 0);
    const applied = await bans.apply('203.0.113.9', 'brute force', 'approval');
    assert.ok(applied.ok);
    assert.deepEqual(calls.map((c) => c[0]), ['pfctl', 'pfctl']);
    assert.equal(fs.readFileSync(path.join(dir, 'pf-vigyl.conf'), 'utf8').includes('block drop in quick from <banned>'), true);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'bans.json')).mode & 0o777, 0o600);
    // A second ban does not set up again; the same address is not banned twice.
    await bans.apply('203.0.113.10', 'x', 'approval');
    await bans.apply('203.0.113.9', 'x', 'approval');
    assert.equal(calls.length, 3);
    assert.equal(bans.list().length, 2);
    // Not yet expired: nothing lifted.
    assert.deepEqual(await bans.sweep(), []);
    now += 24 * HOUR;
    calls = [];
    const lifted = await bans.sweep();
    assert.deepEqual(lifted.sort(), ['203.0.113.10', '203.0.113.9']);
    assert.deepEqual(calls.map((c) => c.slice(-2)), [['delete', '203.0.113.9'], ['delete', '203.0.113.10']]);
    assert.deepEqual(bans.list(), []);
  });

  it('an expired nftables element times out in the kernel; a failed delete is retried next sweep', async () => {
    const nft = manager({}, [], 'nftables');
    assert.ok((await nft.apply('203.0.113.9', 'x', 'approval')).ok);
    now += 25 * HOUR;
    calls = [];
    assert.deepEqual(await nft.sweep(), ['203.0.113.9']);
    assert.equal(calls.length, 0);

    const ufw = manager({}, [], 'ufw');
    assert.ok((await ufw.apply('203.0.113.11', 'x', 'approval')).ok);
    now += 25 * HOUR;
    fail = true;
    assert.deepEqual(await ufw.sweep(), []);
    assert.equal(ufw.list().length, 1);
    fail = false;
    assert.deepEqual(await ufw.sweep(), ['203.0.113.11']);
  });

  it('a failing firewall command is reported and nothing is recorded', async () => {
    fail = true;
    const result = await manager().apply('203.0.113.9', 'x', 'approval');
    assert.ok(!result.ok && result.reason.includes('root'));
    assert.deepEqual(readBans(dir), []);
  });

  it('remove lifts a ban (vigyl bans remove)', async () => {
    const bans = manager();
    await bans.apply('203.0.113.9', 'x', 'cli');
    calls = [];
    assert.deepEqual(await bans.remove('203.0.113.9', 'cli'), { ok: true });
    assert.deepEqual(calls, [['pfctl', '-a', 'vigyl', '-t', 'banned', '-T', 'delete', '203.0.113.9']]);
    assert.equal((await bans.remove('203.0.113.9', 'cli')).ok, false);
    assert.equal((await bans.remove('example.com', 'cli')).ok, false);
  });

  it('a hand-edited bans.json with a bad address is ignored', () => {
    fs.writeFileSync(path.join(dir, 'bans.json'), JSON.stringify({ version: 1, bans: [{ ip: '1.2.3.4; rm -rf /', backend: 'pf', bannedAt: 1, expiresAt: 2, reason: '', by: 'cli' }] }));
    assert.deepEqual(readBans(dir), []);
  });
});

describe('no shell anywhere in features 97-100', () => {
  it('the modules run programs only through the execFile runner with argument arrays', () => {
    const src = path.resolve(__dirname, '..', '..', 'src');
    for (const name of ['login-watch.ts', 'auto-ban.ts', 'firewall-drift.ts', 'config-drift.ts', 'security-trust.ts']) {
      const text = fs.readFileSync(path.join(src, name), 'utf8');
      assert.ok(!text.includes("from 'node:child_process'") && !text.includes("from 'child_process'"), name + ' must not spawn programs itself');
      assert.ok(!new RegExp('shell' + ':' + ' *true').test(text), name);
      assert.ok(!text.includes('execSync') && !text.includes('spawnSync'), name);
    }
  });
});
