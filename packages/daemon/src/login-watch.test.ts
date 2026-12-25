/**
 * The SSH and login watcher (part 2, feature 97) on log fixtures for each OS.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { CommandRunner } from './log-analyzer';
import {
  LoginDetector,
  LoginWatcher,
  formatLoginFinding,
  loginCommand,
  parseSshdLines,
  parseWindowsLogons,
  readLoginHistory,
  type FileChunk,
  type LoginEvent,
} from './login-watch';
import { LoginWatchConfigSchema } from './security-trust-config';

const NL = String.fromCharCode(10);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = new Date(2026, 11, 25, 10, 30, 0).getTime();

const AUTH_LOG = [
  'Dec 25 10:20:01 web sshd[1001]: Invalid user admin from 203.0.113.9 port 50001',
  'Dec 25 10:20:02 web sshd[1001]: Failed password for invalid user admin from 203.0.113.9 port 50001 ssh2',
  'Dec 25 10:20:05 web sshd[1001]: Failed password for invalid user admin from 203.0.113.9 port 50001 ssh2',
  'Dec 25 10:20:10 web sshd[1002]: Failed password for root from 203.0.113.9 port 50002 ssh2',
  'Dec 25 10:20:11 web sshd[1002]: Failed password for root from 203.0.113.9 port 50002 ssh2',
  'Dec 25 10:20:12 web sshd[1002]: Failed password for root from 203.0.113.9 port 50002 ssh2',
  'Dec 25 10:21:00 web sshd[1003]: Accepted publickey for alice from 198.51.100.7 port 51234 ssh2: ED25519 SHA256:abc',
  'Dec 25 10:21:01 web CRON[77]: pam_unix(cron:session): session opened for user root',
  'Dec 25 10:21:02 web sshd[1004]: Failed password for root from not-an-ip port 1 ssh2',
].join(NL);

function config(overrides: Record<string, unknown> = {}) {
  return LoginWatchConfigSchema.parse({ enabled: true, ...overrides });
}

describe('parsing auth logs', () => {
  it('Linux auth.log: failures (an invalid user counted once per attempt), successes, nothing else', () => {
    const events = parseSshdLines(AUTH_LOG, NOW);
    const failures = events.filter((e) => e.kind === 'failure');
    assert.equal(failures.length, 5);
    assert.ok(failures.every((e) => e.ip === '203.0.113.9'));
    assert.deepEqual([...new Set(failures.map((e) => e.user))].sort(), ['admin', 'root']);
    const success = events.filter((e) => e.kind === 'success');
    assert.equal(success.length, 1);
    assert.equal(success[0]!.user, 'alice');
    assert.equal(success[0]!.method, 'publickey');
    assert.equal(success[0]!.at, new Date(2026, 11, 25, 10, 21, 0).getTime());
  });

  it('a syslog date after now belongs to last year', () => {
    const events = parseSshdLines('Dec 31 23:59:00 web sshd[1]: Failed password for root from 203.0.113.9 port 2 ssh2', new Date(2027, 0, 1, 0, 5).getTime());
    assert.equal(new Date(events[0]!.at).getFullYear(), 2026);
  });

  it('ISO timestamps (rsyslog, /var/log/secure) and IPv6 addresses', () => {
    const events = parseSshdLines('2026-12-25T10:20:01.123456+00:00 web sshd[9]: Failed password for root from 2001:DB8::9 port 22 ssh2', NOW);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.ip, '2001:db8::9');
    assert.equal(events[0]!.at, Date.parse('2026-12-25T10:20:01Z'));
  });

  it('journalctl -u ssh prints the same short format', () => {
    const journal = ['-- Logs begin at Mon 2026-12-21 --', ...AUTH_LOG.split(NL)].join(NL);
    assert.equal(parseSshdLines(journal, NOW).length, 6);
  });

  it('macOS log show --style syslog', () => {
    const mac = [
      'Timestamp                       (process)[PID]',
      '2026-12-25 10:20:01.123456+0000  localhost sshd-session[123]: Failed password for root from 203.0.113.9 port 50000 ssh2',
      '2026-12-25 10:20:03.000001+0000  localhost sshd-session[124]: Accepted keyboard-interactive/pam for bob from 198.51.100.8 port 50001 ssh2',
    ].join(NL);
    const events = parseSshdLines(mac, NOW);
    assert.deepEqual(events.map((e) => [e.kind, e.user, e.ip]), [
      ['failure', 'root', '203.0.113.9'],
      ['success', 'bob', '198.51.100.8'],
    ]);
    assert.equal(events[0]!.at, Date.parse('2026-12-25T10:20:01Z'));
  });

  it('Windows 4625 and remote 4624 events; local logons and "-" addresses ignored', () => {
    const csv = [
      '"Time","Id","RecordId","User","Ip","LogonType"',
      '"2026-12-25T10:20:01.0000000Z","4625","11","Administrator","203.0.113.9","3"',
      '"2026-12-25T10:20:02.0000000Z","4625","12","Administrator","203.0.113.9","10"',
      '"2026-12-25T10:21:00.0000000Z","4624","13","alice","198.51.100.7","10"',
      '"2026-12-25T10:21:01.0000000Z","4624","14","SYSTEM","-","5"',
      '"2026-12-25T10:21:02.0000000Z","4624","15","bob","127.0.0.1","2"',
    ].join(NL);
    const events = parseWindowsLogons(csv);
    assert.deepEqual(events.map((e) => [e.kind, e.user, e.ip]), [
      ['failure', 'Administrator', '203.0.113.9'],
      ['failure', 'Administrator', '203.0.113.9'],
      ['success', 'alice', '198.51.100.7'],
    ]);
  });
});

describe('the fixed commands', () => {
  it('are argument arrays with only a whole number of minutes in them', () => {
    const mac = loginCommand('darwin', 5);
    assert.deepEqual(mac, { file: 'log', args: ['show', '--style', 'syslog', '--predicate', 'process == "sshd"', '--last', '5m'] });
    const linux = loginCommand('linux', 5, 'sshd');
    assert.deepEqual(linux, { file: 'journalctl', args: ['-u', 'sshd', '--no-pager', '-n', '500', '--since=-5min'] });
    const windows = loginCommand('win32', 7);
    assert.equal(windows?.file, 'powershell.exe');
    assert.deepEqual(windows?.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.ok(windows?.args[3]?.includes('AddMinutes(-7)'));
    for (const bad of [0, 1.5, -1, 2000, Number.NaN]) assert.throws(() => loginCommand('darwin', bad));
    assert.throws(() => loginCommand('linux', 5, 'ssh;rm'));
    assert.equal(loginCommand('freebsd' as NodeJS.Platform, 5), undefined);
  });
});

function fail(ip: string, at: number, user = 'root'): LoginEvent {
  return { at, kind: 'failure', user, ip, key: ip + at + user };
}
function ok(user: string, ip: string, at: number): LoginEvent {
  return { at, kind: 'success', user, ip, key: user + ip + at };
}

describe('brute force', () => {
  it('N failures from one address in M minutes, alerted once per window', () => {
    const detector = new LoginDetector({ config: config({ brute_force: { failures: 5, window_minutes: 10 } }) });
    const first = detector.feed([0, 1, 2, 3].map((i) => fail('203.0.113.9', NOW + i * 1000)));
    assert.equal(first.length, 0);
    const fifth = detector.feed([fail('203.0.113.9', NOW + 5_000)]);
    assert.equal(fifth.length, 1);
    assert.equal(fifth[0]!.kind, 'brute_force');
    assert.equal(fifth[0]!.kind === 'brute_force' && fifth[0]!.failures, 5);
    // Still attacking inside the same window: no second alert.
    assert.equal(detector.feed([0, 1, 2, 3, 4, 5].map((i) => fail('203.0.113.9', NOW + 10_000 + i))).length, 0);
    // A new window, five more: one more alert.
    const later = NOW + 11 * MIN;
    assert.equal(detector.feed([0, 1, 2, 3, 4].map((i) => fail('203.0.113.9', later + i))).length, 1);
  });

  it('failures spread wider than the window are not brute force; other addresses are separate', () => {
    const detector = new LoginDetector({ config: config({ brute_force: { failures: 3, window_minutes: 1 } }), extraWindowMinutes: 10 });
    assert.equal(detector.feed([fail('203.0.113.9', NOW), fail('203.0.113.9', NOW + 2 * MIN), fail('203.0.113.9', NOW + 4 * MIN)]).length, 0);
    assert.equal(detector.feed([fail('198.51.100.1', NOW), fail('198.51.100.2', NOW), fail('198.51.100.3', NOW)]).length, 0);
    assert.equal(detector.failuresWithin('203.0.113.9', 10, NOW + 4 * MIN), 3);
  });
});

describe('odd logins', () => {
  it('a first login only records; a new /24 for that user is flagged; the same /24 is not', () => {
    const detector = new LoginDetector({ config: config() });
    assert.equal(detector.feed([ok('alice', '198.51.100.7', NOW)]).length, 0);
    assert.equal(detector.feed([ok('alice', '198.51.100.99', NOW + MIN)]).length, 0);
    const odd = detector.feed([ok('alice', '203.0.113.50', NOW + 2 * MIN)]);
    assert.equal(odd.length, 1);
    assert.ok(odd[0]!.kind === 'odd_login' && odd[0]!.reasons[0]!.includes('203.0.113.0/24'));
    assert.ok(formatLoginFinding(odd[0]!).title.includes('alice'));
  });

  it('an hour outside the usual window is flagged only after 14 days of history', () => {
    const detector = new LoginDetector({ config: config() });
    const nineUtc = (day: number): number => Date.UTC(2026, 11, 1 + day, 9, 15);
    for (let day = 0; day < 10; day += 1) detector.feed([ok('bob', '198.51.100.7', nineUtc(day))]);
    // Day 10, 03:00 UTC: too little history.
    assert.equal(detector.feed([ok('bob', '198.51.100.7', Date.UTC(2026, 11, 11, 3, 0))]).length, 0);
    for (let day = 11; day < 20; day += 1) detector.feed([ok('bob', '198.51.100.7', nineUtc(day))]);
    const late = detector.feed([ok('bob', '198.51.100.7', Date.UTC(2026, 11, 21, 15, 0))]);
    assert.equal(late.length, 1);
    assert.ok(late[0]!.kind === 'odd_login' && late[0]!.reasons.some((r) => r.includes('15:00 UTC')));
    // The usual hour, an hour off it: fine.
    assert.equal(detector.feed([ok('bob', '198.51.100.7', Date.UTC(2026, 11, 22, 10, 0))]).length, 0);
  });
});

describe('the watcher', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-login-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function fakeFile(): { set(text: string, ino?: number): void; read: (file: string, from: number, max: number) => FileChunk | undefined } {
    let content = '';
    let ino = 1;
    return {
      set(text: string, nextIno = ino) {
        content = text;
        ino = nextIno;
      },
      read(file, from, max) {
        if (file !== '/var/log/auth.log') return undefined;
        const bytes = Buffer.from(content, 'utf8');
        const start = Math.min(from, bytes.length);
        return { text: bytes.subarray(start, start + max).toString('utf8'), size: bytes.length, ino, dev: 1 };
      },
    };
  }

  it('reads an auth log from its end, then only what is new; a rotated file starts again', async () => {
    const file = fakeFile();
    file.set('Dec 25 09:00:00 web sshd[1]: Failed password for root from 203.0.113.9 port 2 ssh2' + NL);
    const watcher = new LoginWatcher({ stateDir: dir, config: config({ brute_force: { failures: 3, window_minutes: 10 } }), platform: 'linux', readFile: file.read, now: () => NOW });
    const first = await watcher.tick();
    assert.ok(first.ok && first.findings.length === 0 && first.failedFrom.length === 0);
    const old = 'Dec 25 09:00:00 web sshd[1]: Failed password for root from 203.0.113.9 port 2 ssh2' + NL;
    const fresh = [1, 2, 3].map((i) => 'Dec 25 10:2' + i + ':00 web sshd[5]: Failed password for root from 198.51.100.20 port 2 ssh2').join(NL);
    // The last line has no newline yet: it waits.
    file.set(old + fresh);
    const second = await watcher.tick();
    assert.ok(second.ok);
    assert.equal(second.ok && second.findings.length, 0);
    file.set(old + fresh + NL);
    const third = await watcher.tick();
    assert.ok(third.ok && third.findings.length === 1 && third.findings[0]!.ip === '198.51.100.20');
    // Rotated: a new inode, smaller file, read from the start.
    file.set('Dec 25 10:29:00 web sshd[9]: Accepted publickey for carol from 198.51.100.30 port 2 ssh2' + NL, 2);
    const fourth = await watcher.tick();
    assert.ok(fourth.ok);
    assert.ok(readLoginHistory(dir).users.carol !== undefined);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'login-history.json')).mode & 0o777, 0o600);
  });

  it('macOS and Windows run their fixed command and deduplicate overlapping windows', async () => {
    const seen: Array<{ file: string; args: readonly string[] }> = [];
    const out = [1, 2, 3].map((i) => '2026-12-25 10:2' + i + ':00.000000+0000  localhost sshd-session[1]: Failed password for root from 203.0.113.9 port 50000 ssh2').join(NL);
    const runner: CommandRunner = async (file, args) => {
      seen.push({ file, args });
      return { kind: 'ok', stdout: out };
    };
    const watcher = new LoginWatcher({ stateDir: dir, config: config({ brute_force: { failures: 3, window_minutes: 10 } }), platform: 'darwin', runner, now: () => Date.parse('2026-12-25T10:20:30Z') });
    const first = await watcher.tick();
    assert.ok(first.ok && first.findings.length === 1);
    const again = await watcher.tick();
    assert.ok(again.ok && again.findings.length === 0 && again.failedFrom.length === 0);
    assert.equal(seen[0]!.file, 'log');
    assert.ok(Array.isArray(seen[0]!.args));
  });

  it('events from before the watcher started are not alerted', async () => {
    const out = [1, 2, 3].map((i) => '2026-12-25 08:0' + i + ':00.000000+0000  localhost sshd[1]: Failed password for root from 203.0.113.9 port 5 ssh2').join(NL);
    const watcher = new LoginWatcher({ stateDir: dir, config: config({ brute_force: { failures: 3, window_minutes: 10 } }), platform: 'darwin', runner: async () => ({ kind: 'ok', stdout: out }), now: () => Date.parse('2026-12-25T10:25:00Z') });
    const tick = await watcher.tick();
    assert.ok(tick.ok && tick.findings.length === 0);
  });

  it('Linux without a readable file falls back to the journal units', async () => {
    const seen: string[][] = [];
    const runner: CommandRunner = async (file, args) => {
      seen.push([file, ...args]);
      return { kind: 'ok', stdout: '' };
    };
    const watcher = new LoginWatcher({ stateDir: dir, config: config(), platform: 'linux', runner, readFile: () => undefined, now: () => NOW });
    const tick = await watcher.tick();
    assert.ok(tick.ok);
    assert.deepEqual(seen.map((argv) => argv.slice(0, 3)), [['journalctl', '-u', 'ssh'], ['journalctl', '-u', 'sshd']]);
  });
});
