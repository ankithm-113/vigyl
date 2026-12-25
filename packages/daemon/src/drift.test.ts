/**
 * Drift (part 2, features 99 and 100): listeners against the ports
 * baseline, firewall rules against the approved snapshot, and a live config
 * file against git.
 */
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CheckpointStore } from './checkpoints';
import { ConfigDrift, diffText, redactLine, sha256, validRef, validRepoFile, type DriftCheckpointInput } from './config-drift';
import { FirewallDriftTracker, diffRules, firewallCommand, hashLines, normalizeNft, normalizePf, normalizeWindowsRules, snapshotFrom } from './firewall-drift';
import type { CommandRunner } from './log-analyzer';
import { PortDriftTracker, baselineFrom, diffListeners, type Listener } from './ports';

const NL = String.fromCharCode(10);

describe('open-port drift', () => {
  const base: Listener[] = [
    { address: '0.0.0.0', port: 22, pid: 10, process: 'sshd' },
    { address: '127.0.0.1', port: 5432, pid: 11, process: 'postgres' },
  ];

  it('a new listener and a removed one are both changes', () => {
    const baseline = baselineFrom(base, 1);
    const now: Listener[] = [base[0]!, { address: '0.0.0.0', port: 8080, pid: 12, process: 'node' }];
    assert.deepEqual(diffListeners(now, baseline), [
      { kind: 'removed', port: 5432, process: 'postgres' },
      { kind: 'added', port: 8080, process: 'node' },
    ]);
    assert.deepEqual(diffListeners(base, baseline), []);
  });

  it('alerts once per change, and again if the change goes away and comes back', () => {
    const baseline = baselineFrom(base, 1);
    const tracker = new PortDriftTracker();
    const extra: Listener = { address: '0.0.0.0', port: 8080, pid: 12, process: 'node' };
    assert.equal(tracker.check([...base, extra], baseline).length, 1);
    assert.equal(tracker.check([...base, extra], baseline).length, 0);
    assert.equal(tracker.check([...base, extra], baseline).length, 0);
    // A second change while the first lasts: only the second is new.
    const another: Listener = { address: '0.0.0.0', port: 9000, pid: 13, process: 'redis' };
    assert.deepEqual(tracker.check([...base, extra, another], baseline).map((c) => c.port), [9000]);
    assert.equal(tracker.check(base, baseline).length, 0);
    assert.equal(tracker.check([...base, extra], baseline).length, 1);
  });
});

describe('firewall drift', () => {
  const RULESET = [
    'table inet filter {',
    '  chain input {',
    '    type filter hook input priority filter; policy drop;',
    '    tcp dport 22 counter packets 120 bytes 7200 accept # handle 4',
    '  }',
    '  set f2b {',
    '    type ipv4_addr',
    '    elements = { 198.51.100.1,',
    '                 198.51.100.2 }',
    '  }',
    '}',
    'table inet vigyl {',
    '  set banned {',
    '    type ipv4_addr',
    '    flags timeout',
    '    elements = { 203.0.113.9 timeout 1d expires 23h }',
    '  }',
    '  chain input {',
    '    ip saddr @banned drop',
    '  }',
    '}',
    'table ip ufw {',
    '  chain ufw-user-input {',
    '    ip saddr 203.0.113.10 counter packets 1 bytes 60 drop comment "vigyl-ban"',
    '  }',
    '}',
  ].join(NL);

  it('ignores counters, handles, set elements, Vigyl’s own table and Vigyl’s ufw rules', () => {
    const lines = normalizeNft(RULESET);
    assert.ok(!lines.some((line) => line.includes('203.0.113')));
    assert.ok(!lines.some((line) => line.includes('198.51.100')));
    assert.ok(!lines.some((line) => line.includes('vigyl')));
    assert.ok(lines.includes('tcp dport 22 counter accept'));
    const busier = RULESET.replace('packets 120 bytes 7200', 'packets 999 bytes 99999').replace('203.0.113.9', '203.0.113.99');
    assert.equal(hashLines(normalizeNft(busier)), hashLines(lines));
  });

  it('a real rule change is one alert per distinct ruleset, and a return to the snapshot resets it', () => {
    const snapshot = snapshotFrom('linux', normalizeNft(RULESET), 1);
    const tracker = new FirewallDriftTracker();
    assert.equal(tracker.check(snapshot, normalizeNft(RULESET)), undefined);
    const opened = normalizeNft(RULESET.replace('tcp dport 22', 'tcp dport { 22, 3306 }'));
    const diff = tracker.check(snapshot, opened);
    assert.ok(diff !== undefined);
    assert.deepEqual(diff.added, ['tcp dport { 22, 3306 } counter accept']);
    assert.deepEqual(diff.removed, ['tcp dport 22 counter accept']);
    assert.equal(tracker.check(snapshot, opened), undefined);
    assert.equal(tracker.check(snapshot, normalizeNft(RULESET)), undefined);
    assert.ok(tracker.check(snapshot, opened) !== undefined);
  });

  it('pf and Windows snapshots, and multiset diffs', () => {
    assert.deepEqual(normalizePf('No ALTQ support in kernel' + NL + 'block drop in   all' + NL + 'pass in proto tcp to port 22' + NL), ['block drop in all', 'pass in proto tcp to port 22']);
    const csv = ['"Name","DisplayName","Enabled","Direction","Action","Profile"', '"RDP","Remote Desktop","True","Inbound","Allow","Any"', '"vigyl-ban-203-0-113-9","x","True","Inbound","Block","Any"'].join(NL);
    assert.deepEqual(normalizeWindowsRules(csv), ['RDP | Remote Desktop | True | Inbound | Allow | Any']);
    assert.deepEqual(diffRules(['a', 'a', 'b'], ['a', 'b', 'c']), { added: ['c'], removed: ['a'] });
  });

  it('reads with fixed commands', () => {
    assert.deepEqual(firewallCommand('linux'), { file: 'nft', args: ['list', 'ruleset'] });
    assert.deepEqual(firewallCommand('darwin'), { file: 'pfctl', args: ['-sr'] });
    assert.equal(firewallCommand('win32')?.file, 'powershell.exe');
    assert.equal(firewallCommand('aix'), undefined);
  });
});

describe('config drift: the diff', () => {
  it('shows what differs, with context, capped', () => {
    const git = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].join(NL) + NL;
    const live = ['a', 'b', 'c', 'D', 'e', 'f', 'g', 'h'].join(NL) + NL;
    const diff = diffText(git, live);
    assert.equal(diff.inSync, false);
    assert.equal(diff.removed, 1);
    assert.equal(diff.added, 2);
    assert.ok(diff.lines.includes('- d'));
    assert.ok(diff.lines.includes('+ D'));
    assert.ok(diff.lines.includes('+ h'));
    assert.ok(diff.lines.includes('  c'));
    assert.equal(diffText(git, git).inSync, true);
    const huge = diffText(Array.from({ length: 3000 }, (_, i) => 'x' + i).join(NL), Array.from({ length: 3000 }, (_, i) => 'y' + i).join(NL));
    assert.equal(huge.truncated, true);
    assert.ok(huge.lines.length <= 120);
  });

  it('redacts secrets in the lines it shows', () => {
    assert.equal(redactLine('db_password = hunter2'), 'db_password = [redacted]');
    assert.equal(redactLine('  "apiKey": "abc123",'), '  "apiKey": [redacted]');
    assert.equal(redactLine('SECRET_TOKEN=xyz'), 'SECRET_TOKEN=[redacted]');
    assert.equal(redactLine('port = 5432'), 'port = 5432');
    const diff = diffText('password: old-value' + NL, 'password: new-value' + NL);
    assert.ok(!diff.lines.join(NL).includes('old-value'));
    assert.ok(!diff.lines.join(NL).includes('new-value'));
  });

  it('validates refs and repository paths', () => {
    for (const good of ['main', 'release/1.2', 'v1.0.0', 'a1b2c3d']) assert.equal(validRef(good), true, good);
    for (const bad of ['-x', '--output=/tmp/x', 'a..b', '/main', 'main/', 'x.lock', 'a b', 'a:b', '']) assert.equal(validRef(bad), false, bad);
    for (const good of ['nginx/nginx.conf', 'etc/app.yaml', '.env.example']) assert.equal(validRepoFile(good), true, good);
    for (const bad of ['../etc/passwd', '/etc/passwd', 'a/../b', 'a//b', '-rf', 'a:b', 'dir/', '']) assert.equal(validRepoFile(bad), false, bad);
  });
});

describe('config drift: add, check and restore', () => {
  let root: string;
  let clone: string;
  let state: string;
  let hasGit = true;

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-drift-')));
    clone = path.join(root, 'repo');
    state = path.join(root, '.vigyl');
    fs.mkdirSync(path.join(clone, 'etc'), { recursive: true });
    fs.writeFileSync(path.join(clone, 'etc', 'app.conf'), 'port = 80' + NL + 'password = from-git' + NL);
    try {
      const git = (...args: string[]): void => {
        execFileSync('git', ['-C', clone, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { stdio: 'ignore' });
      };
      git('init', '-q', '-b', 'main');
      git('add', '.');
      git('commit', '-q', '-m', 'init');
      git('remote', 'add', 'origin', 'https://git.example.com/ops/config.git');
    } catch {
      hasGit = false;
    }
    fs.writeFileSync(path.join(root, 'app.conf'), 'port = 8080' + NL + 'password = live-secret' + NL);
    fs.chmodSync(path.join(root, 'app.conf'), 0o640);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function drift(runner?: CommandRunner): ConfigDrift {
    return new ConfigDrift({ stateDir: state, paths: { workspaceRoot: root, analyzePaths: [] }, ...(runner === undefined ? {} : { runner }), now: () => Date.parse('2026-12-25T10:00:00Z') });
  }

  it('the live file must be inside the workspace or analyze.paths; a URL needs a local clone with that remote', async (t) => {
    if (!hasGit) return t.skip('git is not installed');
    const service = drift();
    const outside = await service.add({ live: '/etc/hosts', repo: clone, ref: 'main', file: 'etc/app.conf' });
    assert.ok(!outside.ok && outside.reason.includes('inside the workspace'));
    const url = await service.add({ live: 'app.conf', repo: 'https://git.example.com/ops/config.git', ref: 'main', file: 'etc/app.conf' });
    assert.ok(!url.ok && url.reason.includes('never clones'));
    const wrongRemote = await service.add({ live: 'app.conf', repo: 'https://git.example.com/other.git', clone, ref: 'main', file: 'etc/app.conf' });
    assert.ok(!wrongRemote.ok && wrongRemote.reason.includes('No remote'));
    const badRef = await service.add({ live: 'app.conf', repo: clone, ref: '--output=/tmp/x', file: 'etc/app.conf' });
    assert.ok(!badRef.ok);
    const added = await service.add({ live: 'app.conf', repo: 'https://git.example.com/ops/config.git', clone, ref: 'main', file: 'etc/app.conf' });
    assert.ok(added.ok, JSON.stringify(added));
    assert.equal(added.entry.id, 'd1');
    assert.equal((await service.add({ live: 'app.conf', repo: clone, ref: 'main', file: 'etc/app.conf' })).ok, false);
  });

  it('git runs with an argument array, cat-file, and fsmonitor off', async () => {
    const seen: string[][] = [];
    const runner: CommandRunner = async (file, args) => {
      seen.push([file, ...args]);
      return { kind: 'ok', stdout: args.includes('cat-file') ? 'port = 80' + NL : '.git' };
    };
    const service = drift(runner);
    const added = await service.add({ live: 'app.conf', repo: clone, ref: 'main', file: 'etc/app.conf' });
    assert.ok(added.ok);
    const cat = seen.find((argv) => argv.includes('cat-file'));
    assert.deepEqual(cat, ['git', '-C', clone, '-c', 'core.fsmonitor=false', 'cat-file', 'blob', 'main:etc/app.conf']);
  });

  it('checks once per distinct drift, redacted; restore keeps a backup, needs the hash that was shown', async (t) => {
    if (!hasGit) return t.skip('git is not installed');
    const service = drift();
    const added = await service.add({ live: 'app.conf', repo: clone, ref: 'main', file: 'etc/app.conf' });
    assert.ok(added.ok);
    const first = await service.checkAll();
    assert.equal(first.length, 1);
    const result = first[0]!;
    assert.ok(result.ok);
    const shown = result.diff.lines.join(NL);
    assert.ok(shown.includes('- port = 80'));
    assert.ok(shown.includes('+ port = 8080'));
    assert.ok(!shown.includes('live-secret') && !shown.includes('from-git'));
    assert.equal((await service.checkAll()).length, 0);

    // A stale approval (the git version moved on) is refused and nothing is written.
    const stale = await service.restore('d1', sha256('something else'));
    assert.ok(!stale.ok && stale.reason.includes('changed'));
    assert.ok(fs.readFileSync(path.join(root, 'app.conf'), 'utf8').includes('8080'));

    const restored = await service.restore('d1', result.gitSha256);
    assert.ok(restored.ok, JSON.stringify(restored));
    assert.equal(fs.readFileSync(path.join(root, 'app.conf'), 'utf8'), 'port = 80' + NL + 'password = from-git' + NL);
    assert.equal(fs.readFileSync(restored.backup, 'utf8'), 'port = 8080' + NL + 'password = live-secret' + NL);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(restored.backup).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(root, 'app.conf')).mode & 0o777, 0o640);
    }
    const after = await service.check(service.list()[0]!);
    assert.ok(after.ok && after.diff.inSync);
  });

  it('a restore takes its checkpoint before it writes, and /undo can put the drifted file back', async (t) => {
    if (!hasGit) return t.skip('git is not installed');
    const store = new CheckpointStore(root);
    const seen: Array<DriftCheckpointInput & { liveAtCheckpoint: string }> = [];
    const service = new ConfigDrift({
      stateDir: state,
      paths: { workspaceRoot: root, analyzePaths: [] },
      checkpoint: (input) => {
        seen.push({ ...input, liveAtCheckpoint: fs.readFileSync(input.live, 'utf8') });
        return store.record({ ...(input.actor === undefined ? {} : { actor: input.actor }), action: 'drift restore', restore: [{ kind: 'files', files: [{ path: input.relative!, backup: input.copy! }] }] }).id;
      },
    });
    const added = await service.add({ live: 'app.conf', repo: clone, ref: 'main', file: 'etc/app.conf' });
    assert.ok(added.ok);
    const check = await service.check(added.entry);
    assert.ok(check.ok);
    const restored = await service.restore('d1', check.gitSha256, undefined, 'phone');
    assert.ok(restored.ok, JSON.stringify(restored));
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.liveAtCheckpoint.includes('8080'), 'the checkpoint came before the write');
    assert.equal(seen[0]!.inWorkspace, true);
    assert.equal(seen[0]!.relative, 'app.conf');
    assert.equal(seen[0]!.actor, 'phone');
    assert.equal(restored.checkpoint, store.list()[0]!.id);
    assert.ok(fs.readFileSync(path.join(root, 'app.conf'), 'utf8').includes('port = 80' + NL));

    // The undo path checkpoints.ts already has puts the drifted file back.
    const point = store.get(restored.checkpoint!)!.restore[0]!;
    assert.equal(point.kind, 'files');
    const undone = store.restoreFiles(point as Extract<typeof point, { kind: 'files' }>);
    assert.ok(typeof undone !== 'string', String(undone));
    assert.ok(fs.readFileSync(path.join(root, 'app.conf'), 'utf8').includes('8080'));
  });

  it('no checkpoint, no restore: a failing checkpoint leaves the file as it was', async (t) => {
    if (!hasGit) return t.skip('git is not installed');
    const service = new ConfigDrift({
      stateDir: state,
      paths: { workspaceRoot: root, analyzePaths: [] },
      checkpoint: () => {
        throw new Error('disk full');
      },
    });
    const added = await service.add({ live: 'app.conf', repo: clone, ref: 'main', file: 'etc/app.conf' });
    assert.ok(added.ok);
    const check = await service.check(added.entry);
    assert.ok(check.ok);
    const restored = await service.restore('d1', check.gitSha256);
    assert.ok(!restored.ok && restored.reason.includes('checkpoint'));
    assert.ok(fs.readFileSync(path.join(root, 'app.conf'), 'utf8').includes('8080'));
  });

  it('a file outside the workspace (analyze.paths) gets a checkpoint that says undo cannot write there', async (t) => {
    if (!hasGit) return t.skip('git is not installed');
    const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-drift-etc-')));
    try {
      fs.writeFileSync(path.join(outside, 'app.conf'), 'port = 9090' + NL);
      const seen: DriftCheckpointInput[] = [];
      const service = new ConfigDrift({
        stateDir: state,
        paths: { workspaceRoot: root, analyzePaths: [outside] },
        checkpoint: (input) => {
          seen.push(input);
          return 'cp-000000000000';
        },
      });
      const added = await service.add({ live: path.join(outside, 'app.conf'), repo: clone, ref: 'main', file: 'etc/app.conf' });
      assert.ok(added.ok, JSON.stringify(added));
      const check = await service.check(added.entry);
      assert.ok(check.ok);
      const restored = await service.restore(added.entry.id, check.gitSha256);
      assert.ok(restored.ok, JSON.stringify(restored));
      assert.equal(seen[0]!.inWorkspace, false);
      assert.equal(seen[0]!.copy, undefined, 'no copy is written for an undo that cannot happen');
      assert.ok(fs.readFileSync(seen[0]!.backup, 'utf8').includes('9090'), 'the drift backup still has it');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('a live file swapped for a symlink out of the workspace is refused at restore', async (t) => {
    if (!hasGit || process.platform === 'win32') return t.skip('needs git and symlinks');
    const service = drift();
    const added = await service.add({ live: 'app.conf', repo: clone, ref: 'main', file: 'etc/app.conf' });
    assert.ok(added.ok);
    const check = await service.check(added.entry);
    assert.ok(check.ok);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'target'), 'keep me');
      fs.rmSync(path.join(root, 'app.conf'));
      fs.symlinkSync(path.join(outside, 'target'), path.join(root, 'app.conf'));
      const restored = await service.restore('d1', check.gitSha256);
      assert.equal(restored.ok, false);
      assert.equal(fs.readFileSync(path.join(outside, 'target'), 'utf8'), 'keep me');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
