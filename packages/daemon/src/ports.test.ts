import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import type { CommandRunner } from './log-analyzer';
import {
  WINDOWS_PORTS_SCRIPT,
  baselineFrom,
  flagListeners,
  formatListeners,
  listListeners,
  listenerCommand,
  parseLsof,
  parsePid,
  parseSs,
  parseWindowsListeners,
  portsBaselinePath,
  proposeStop,
  readPortsBaseline,
  splitAddress,
  writePortsBaseline,
  type Listener,
} from './ports';

const NL = String.fromCharCode(10);
const lines = (...rows: string[]): string => rows.join(NL);
const Q = String.fromCharCode(34);

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const LSOF = lines(
  'COMMAND     PID    USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
  'rapportd    646 ankith   15u  IPv4 0x7bb2e1c0ac427453      0t0  TCP *:63911 (LISTEN)',
  'rapportd    646 ankith   16u  IPv6 0xdc97cc6c0d8ff1a5      0t0  TCP *:63911 (LISTEN)',
  'node      12345 ankith   23u  IPv4 0x1111111111111111      0t0  TCP 127.0.0.1:8473 (LISTEN)',
  'cupsd       512   root    5u  IPv6 0x2222222222222222      0t0  TCP [::1]:631 (LISTEN)',
  'Python    16294 ankith    3u  IPv4 0x3333333333333333      0t0  TCP 127.0.0.1:8731 (ESTABLISHED)',
);

const SS = lines(
  'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
  'LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*     users:((' + Q + 'systemd-resolve' + Q + ',pid=612,fd=14))',
  'LISTEN 0      128          0.0.0.0:22         0.0.0.0:*     users:((' + Q + 'sshd' + Q + ',pid=900,fd=3),(' + Q + 'sshd' + Q + ',pid=901,fd=3))',
  'LISTEN 0      511                *:80               *:*',
  'LISTEN 0      4096            [::]:22            [::]:*     users:((' + Q + 'sshd' + Q + ',pid=900,fd=4))',
);

const WINDOWS = lines(
  Q + 'LocalAddress' + Q + ',' + Q + 'LocalPort' + Q + ',' + Q + 'OwningProcess' + Q + ',' + Q + 'ProcessName' + Q,
  Q + '0.0.0.0' + Q + ',' + Q + '135' + Q + ',' + Q + '1044' + Q + ',' + Q + 'svchost' + Q,
  Q + '::' + Q + ',' + Q + '3389' + Q + ',' + Q + '1200' + Q + ',' + Q + Q,
  Q + '127.0.0.1' + Q + ',' + Q + 'x' + Q + ',' + Q + '1' + Q + ',' + Q + 'bad' + Q,
);

describe('listener parsing', () => {
  it('reads lsof -iTCP -sTCP:LISTEN -nP (macOS), once per address and pid', () => {
    const found = parseLsof(LSOF);
    assert.deepEqual(found, [
      { address: '[::1]', port: 631, pid: 512, process: 'cupsd' },
      { address: '127.0.0.1', port: 8473, pid: 12345, process: 'node' },
      { address: '*', port: 63911, pid: 646, process: 'rapportd' },
    ]);
  });

  it('reads ss -ltnp (Linux), with and without the process column', () => {
    const found = parseSs(SS);
    assert.deepEqual(found, [
      { address: '0.0.0.0', port: 22, process: 'sshd', pid: 900 },
      { address: '[::]', port: 22, process: 'sshd', pid: 900 },
      { address: '127.0.0.53%lo', port: 53, process: 'systemd-resolve', pid: 612 },
      { address: '*', port: 80 },
    ]);
  });

  it('reads the Get-NetTCPConnection CSV (Windows), skipping a bad port', () => {
    assert.deepEqual(parseWindowsListeners(WINDOWS), [
      { address: '0.0.0.0', port: 135, pid: 1044, process: 'svchost' },
      { address: '::', port: 3389, pid: 1200 },
    ]);
  });

  it('splits addresses and refuses non-ports', () => {
    assert.deepEqual(splitAddress('[::1]:631'), { address: '[::1]', port: 631 });
    assert.equal(splitAddress('*:*'), undefined);
    assert.equal(splitAddress('1.2.3.4:70000'), undefined);
  });

  it('runs a fixed argv per platform, never a shell line', async () => {
    assert.deepEqual(listenerCommand('darwin'), { file: 'lsof', args: ['-iTCP', '-sTCP:LISTEN', '-nP'] });
    assert.deepEqual(listenerCommand('linux'), { file: 'ss', args: ['-ltnp'] });
    assert.deepEqual(listenerCommand('win32'), { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PORTS_SCRIPT] });
    assert.equal(listenerCommand('aix' as NodeJS.Platform), undefined);
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const runner: CommandRunner = async (file, args) => {
      calls.push({ file, args });
      return { kind: 'ok', stdout: SS };
    };
    const result = await listListeners({ platform: 'linux', runner });
    assert.equal(result.ok && result.listeners.length, 4);
    assert.deepEqual(calls, [{ file: 'ss', args: ['-ltnp'] }]);
    assert.deepEqual(await listListeners({ platform: 'aix' as NodeJS.Platform, runner }), { ok: false, reason: 'not available on this OS' });
  });

  it('treats lsof exiting 1 with no output as no listeners, and a missing program as a reason', async () => {
    const empty = await listListeners({ platform: 'darwin', runner: async () => ({ kind: 'failed', stdout: '' }) });
    assert.deepEqual(empty, { ok: true, listeners: [] });
    const missing = await listListeners({ platform: 'linux', runner: async () => ({ kind: 'missing' }) });
    assert.deepEqual(missing, { ok: false, reason: 'ss is not installed' });
  });
});

describe('the ports baseline', () => {
  const now: Listener[] = [
    { address: '0.0.0.0', port: 22, pid: 900, process: 'sshd' },
    { address: '*', port: 80 },
    { address: '127.0.0.1', port: 5432, pid: 700, process: 'postgres' },
  ];

  it('flags nothing without a baseline, and says how to take one', () => {
    const flagged = flagListeners(now, undefined);
    assert.ok(flagged.every((l) => !l.unexpected));
    assert.match(formatListeners(flagged, undefined), new RegExp('vigyl ports baseline'));
  });

  it('writes the baseline owner-only, reads it back, and flags only what is new', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-ports-'));
    roots.push(dir);
    writePortsBaseline(dir, baselineFrom(now, 1_000));
    if (process.platform !== 'win32') assert.equal(fs.statSync(portsBaselinePath(dir)).mode & 0o777, 0o600);
    const baseline = readPortsBaseline(dir);
    assert.equal(baseline?.entries.length, 3);

    const later: Listener[] = [
      ...now,
      { address: '0.0.0.0', port: 4444, pid: 31337, process: 'nc' },
      // The same port, a different process: also unexpected.
      { address: '0.0.0.0', port: 5432, pid: 801, process: 'python3' },
      // Port 80 was taken with no visible process: any process there is expected.
      { address: '0.0.0.0', port: 80, pid: 90, process: 'nginx' },
    ];
    const flagged = flagListeners(later, baseline);
    assert.deepEqual(flagged.filter((l) => l.unexpected).map((l) => l.port + ' ' + String(l.process)), ['4444 nc', '5432 python3']);
    const text = formatListeners(flagged, baseline);
    assert.match(text, new RegExp('4444 .* UNEXPECTED'));
    assert.match(text, new RegExp('2 listeners are not in the baseline'));
  });

  it('ignores a baseline file that is not one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-ports-'));
    roots.push(dir);
    fs.writeFileSync(portsBaselinePath(dir), JSON.stringify({ version: 2, entries: [] }));
    assert.equal(readPortsBaseline(dir), undefined);
  });
});

describe('stopping a listener is only ever proposed', () => {
  const listeners: Listener[] = [
    { address: '0.0.0.0', port: 4444, pid: 31337, process: 'nc' },
    { address: '0.0.0.0', port: 22, pid: 1, process: 'systemd' },
  ];

  it('proposes kill <pid> for a current listener, built from the number alone', () => {
    const proposal = proposeStop('31337', listeners, { platform: 'linux', selfPid: 99 });
    assert.deepEqual(proposal, { ok: true, pid: 31337, process: 'nc', command: 'kill 31337', description: 'Stop nc (pid 31337), listening on port 4444.' });
    const windows = proposeStop(' 31337 ', listeners, { platform: 'win32', selfPid: 99 });
    assert.equal(windows.ok && windows.command, 'taskkill /PID 31337');
  });

  it('refuses anything that is not a plain pid of a listener', () => {
    for (const text of ['', 'abc', '31337; rm -rf /', '$(reboot)', '-9 31337', '0', '99999999']) {
      assert.equal(proposeStop(text, listeners, { selfPid: 99 }).ok, false, text);
    }
    assert.match(String((proposeStop('1', listeners, { selfPid: 99 }) as { reason: string }).reason), new RegExp('init'));
    assert.match(String((proposeStop('99', [{ address: '*', port: 1, pid: 99 }], { selfPid: 99 }) as { reason: string }).reason), new RegExp('daemon itself'));
    assert.match(String((proposeStop('4242', listeners, { selfPid: 99 }) as { reason: string }).reason), new RegExp('not listening'));
    assert.equal(parsePid('007'), 7);
  });
});
