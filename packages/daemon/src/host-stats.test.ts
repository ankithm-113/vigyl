import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  NOT_AVAILABLE,
  WINDOWS_DISK_SCRIPT,
  WINDOWS_PROCESS_SCRIPT,
  collectSnapshot,
  formatBytes,
  formatSnapshot,
  networkRate,
  parseCsv,
  parseDf,
  parseNetstatIb,
  parsePs,
  parseProcNetDev,
  parseWindowsDisks,
  parseWindowsNetwork,
  parseWindowsProcesses,
  topBy,
} from './host-stats';
import type { CommandRunner } from './log-analyzer';

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const lines = (...rows: string[]): string => rows.join(NL);

const LINUX_DF = lines(
  'Filesystem     1024-blocks     Used Available Capacity Mounted on',
  'udev               4011484        0   4011484       0% /dev',
  'tmpfs               808084     1240    806844       1% /run',
  '/dev/sda1         61255492 45201220  12912012      78% /',
  'tmpfs              4040420        0   4040420       0% /dev/shm',
  '/dev/sdb1        103081248  5242880  92579928       6% /mnt/data disk',
  '/dev/loop0           56832    56832         0     100% /snap/core18/2812',
);

const MAC_DF = lines(
  'Filesystem     1024-blocks      Used Available Capacity  Mounted on',
  '/dev/disk3s1s1   482797652  12107076 300161512     4%    /',
  'devfs                  207       207         0   100%    /dev',
  '/dev/disk3s6     482797652   1048596 300161512     1%    /System/Volumes/VM',
  '/dev/disk3s5     482797652 168123544 300161512    36%    /System/Volumes/Data',
  'map auto_home            0         0         0   100%    /System/Volumes/Data/home',
);

describe('df parsing', () => {
  it('reads Linux df -kP, skipping memory and kernel filesystems, keeping a mount with a space', () => {
    const disks = parseDf(LINUX_DF);
    assert.deepEqual(disks.map((d) => d.mount), ['/', '/mnt/data disk']);
    const root = disks[0]!;
    assert.equal(root.filesystem, '/dev/sda1');
    assert.equal(root.sizeBytes, 61255492 * 1024);
    assert.equal(root.percent, 77.8);
  });

  it('reads macOS df -kP, keeping / and the Data volume only', () => {
    assert.deepEqual(parseDf(MAC_DF).map((d) => d.mount), ['/', '/System/Volumes/Data']);
  });

  it('reads Win32_LogicalDisk CSV with CRLF line ends', () => {
    const csv = ['"DeviceID","Size","FreeSpace"', '"C:","256000000000","64000000000"', '"D:","",""'].join(CR + NL);
    const disks = parseWindowsDisks(csv);
    assert.equal(disks.length, 1);
    assert.equal(disks[0]!.mount, 'C:');
    assert.equal(disks[0]!.percent, 75);
  });

  it('parses quoted CSV fields with commas and doubled quotes', () => {
    const q = String.fromCharCode(34);
    const rows = parseCsv(lines(q + 'Name' + q + ',' + q + 'Note' + q, q + 'a,b' + q + ',' + q + 'say ' + q + q + 'hi' + q + q + q));
    assert.deepEqual(rows, [{ Name: 'a,b', Note: 'say ' + q + 'hi' + q }]);
  });
});

describe('network parsing', () => {
  it('reads /proc/net/dev, leaving out loopback', () => {
    const text = lines(
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '    lo: 9000000   1000    0    0    0     0          0         0  9000000    1000    0    0    0     0       0          0',
      '  eth0: 1500000   2000    0    0    0     0          0         0   300000    1500    0    0    0     0       0          0',
      '  eth1:  500000    100    0    0    0     0          0         0   100000     100    0    0    0     0       0          0',
    );
    assert.deepEqual(parseProcNetDev(text), { interfaces: 2, rxBytes: 2_000_000, txBytes: 400_000 });
  });

  it('reads macOS netstat -ib, counting each interface once, even with an empty address column', () => {
    const text = lines(
      'Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll',
      'lo0        16384 <Link#1>                        81234     0   12345678    81234     0   12345678     0',
      'lo0        16384 127           127.0.0.1         81234     -   12345678    81234     -   12345678     -',
      'en0        1500  <Link#11>   a4:83:e7:00:00:01  900000     0 1000000000   500000     0  200000000     0',
      'en0        1500  192.168.1     192.168.1.20     900000     -  999999999   500000     -  199999999     -',
      'utun0      1380  <Link#15>                           10     0       5000       12     0       6000     0',
    );
    assert.deepEqual(parseNetstatIb(text), { interfaces: 2, rxBytes: 1_000_005_000, txBytes: 200_006_000 });
  });

  it('reads Get-NetAdapterStatistics CSV', () => {
    const csv = lines('"Name","ReceivedBytes","SentBytes"', '"Ethernet","1000","200"', '"Wi-Fi","3000","400"');
    assert.deepEqual(parseWindowsNetwork(csv), { interfaces: 2, rxBytes: 4000, txBytes: 600 });
  });

  it('turns two readings into a rate, and a counter that went back (reset) into 0', () => {
    assert.deepEqual(networkRate({ interfaces: 1, rxBytes: 1000, txBytes: 500 }, { interfaces: 1, rxBytes: 3000, txBytes: 400 }, 2000), {
      interfaces: 1,
      rxBytesPerSecond: 1000,
      txBytesPerSecond: 0,
    });
  });
});

describe('process parsing', () => {
  it('reads ps -A -o pid=,pcpu=,pmem=,rss=,comm=, with a macOS path holding spaces', () => {
    const rows = parsePs(lines('    1   0.0  0.1  12000 /sbin/launchd', '  812  45.5  3.2 512000 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ' 4242   2.0 10.5 900000 postgres', 'garbage line'));
    assert.equal(rows.length, 3);
    assert.equal(rows[1]!.name, 'Google Chrome');
    assert.equal(rows[1]!.cpuPercent, 45.5);
    assert.equal(rows[2]!.memoryBytes, 900000 * 1024);
    assert.deepEqual(topBy(rows, 'cpu', 1).map((r) => r.pid), [812]);
    assert.deepEqual(topBy(rows, 'memory', 1).map((r) => r.pid), [4242]);
  });

  it('reads Get-Process CSV, where CPU is seconds and may be empty', () => {
    const rows = parseWindowsProcesses(lines('"Id","ProcessName","CPU","WorkingSet64"', '"4","System","","1048576"', '"5120","node","12.5","104857600"'), 1048576000);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.cpuSeconds, undefined);
    assert.equal(rows[1]!.cpuSeconds, 12.5);
    assert.equal(rows[1]!.cpuPercent, undefined);
    assert.equal(rows[1]!.memoryPercent, 10);
  });
});

function recordingRunner(outputs: Record<string, string>): { runner: CommandRunner; calls: Array<{ file: string; args: readonly string[] }> } {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const runner: CommandRunner = async (file, args) => {
    calls.push({ file, args });
    const out = outputs[file];
    return out === undefined ? { kind: 'missing' } : { kind: 'ok', stdout: out };
  };
  return { runner, calls };
}

describe('collecting a snapshot', () => {
  const fast = { sleep: async () => undefined, cpuPercent: async () => 12.5, networkSampleMs: 0 };

  it('on Linux runs df and ps as argument arrays and reads /proc/net/dev as a file', async () => {
    const { runner, calls } = recordingRunner({ df: LINUX_DF, ps: '  10 50.0 1.0 1000 nginx' });
    let reads = 0;
    const snapshot = await collectSnapshot({
      ...fast,
      platform: 'linux',
      runner,
      readFile: async () => {
        reads += 1;
        return lines('h1', 'h2', '  eth0: ' + String(reads * 1000) + ' 0 0 0 0 0 0 0 ' + String(reads * 100) + ' 0 0 0 0 0 0 0');
      },
    });
    assert.equal(reads, 2);
    for (const call of calls) {
      assert.ok(Array.isArray(call.args));
      assert.ok(!call.file.includes(' '), 'a program name, not a shell line');
    }
    assert.deepEqual(calls.map((c) => c.file).sort(), ['df', 'ps']);
    assert.equal(snapshot.cpuPercent, 12.5);
    assert.equal(snapshot.disks.ok && snapshot.disks.value.length, 2);
    assert.equal(snapshot.topCpu.ok && snapshot.topCpu.value[0]!.name, 'nginx');
    assert.equal(snapshot.load.ok, true);
  });

  it('on Windows asks PowerShell with fixed scripts and says load is not available', async () => {
    const { runner, calls } = recordingRunner({ 'powershell.exe': lines('"DeviceID","Size","FreeSpace"', '"C:","100","25"') });
    const snapshot = await collectSnapshot({ ...fast, platform: 'win32', runner });
    const scripts = calls.map((c) => c.args[c.args.length - 1]);
    assert.ok(scripts.includes(WINDOWS_DISK_SCRIPT));
    assert.ok(scripts.includes(WINDOWS_PROCESS_SCRIPT));
    for (const call of calls) assert.deepEqual(call.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.deepEqual(snapshot.load, { ok: false, reason: NOT_AVAILABLE });
    assert.match(formatSnapshot(snapshot), new RegExp('Load +' + NOT_AVAILABLE));
  });

  it('says network is not available on an OS it has no reader for, instead of showing zero', async () => {
    const { runner } = recordingRunner({ df: LINUX_DF, ps: '' });
    const snapshot = await collectSnapshot({ ...fast, platform: 'aix' as NodeJS.Platform, runner });
    assert.deepEqual(snapshot.network, { ok: false, reason: NOT_AVAILABLE });
  });

  it('reports a missing program as a reason, not a crash', async () => {
    const { runner } = recordingRunner({});
    const snapshot = await collectSnapshot({ ...fast, platform: 'darwin', runner });
    assert.equal(snapshot.disks.ok, false);
    assert.equal(snapshot.topMemory.ok, false);
    assert.match(formatSnapshot(snapshot), new RegExp('ps did not answer'));
  });

  it('formats bytes', () => {
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(20 * 1024 * 1024 * 1024), '20 GB');
  });
});
