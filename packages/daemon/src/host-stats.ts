/**
 * The health snapshot (part 2, feature 73): one view of CPU, memory, disk per
 * mount, load average, network rate and the top processes, collected by the
 * daemon itself with what every OS already has. No new dependency, no agent.
 *
 * Every outside program runs through execFile with an argument array (the
 * log analyzer's runner: no shell, a timeout, an output cap), and every one
 * of its outputs has a pure parser here, tested against fixtures from Linux,
 * macOS and Windows. A section that cannot be read on this OS says so ("not
 * available on this OS") instead of showing a zero that looks like a reading.
 *
 *   disk       df -kP (POSIX), Win32_LogicalDisk through PowerShell
 *   load       os.loadavg() (POSIX); Windows has none, and says so
 *   network    /proc/net/dev (Linux), netstat -ib (macOS),
 *              Get-NetAdapterStatistics (Windows); two samples, one second apart
 *   processes  ps -A -o pid=,pcpu=,pmem=,rss=,comm= (POSIX), Get-Process (Windows)
 */
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { memoryUsagePercent, sampleCpuPercent } from './health';
import { defaultRunner, type CommandRunner } from './log-analyzer';

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const QUOTE = String.fromCharCode(34);
const WS = new RegExp('[ ' + String.fromCharCode(9) + ']+');

export const COMMAND_TIMEOUT_MS = 10_000;
export const COMMAND_MAX_BYTES = 4 * 1024 * 1024;
export const TOP_PROCESSES = 5;
export const MAX_MOUNTS = 16;
export const NETWORK_SAMPLE_MS = 1_000;
export const NOT_AVAILABLE = 'not available on this OS';

/** A section either read, or the honest reason it was not. */
export type Section<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface MountUsage {
  mount: string;
  filesystem: string;
  sizeBytes: number;
  usedBytes: number;
  availableBytes: number;
  percent: number;
}

export interface NetworkCounters {
  /** Interfaces counted (loopback is left out). */
  interfaces: number;
  rxBytes: number;
  txBytes: number;
}

export interface NetworkRate {
  interfaces: number;
  rxBytesPerSecond: number;
  txBytesPerSecond: number;
}

export interface ProcessRow {
  pid: number;
  name: string;
  /** POSIX: ps's %CPU. Windows has no instant percentage here, so it is absent. */
  cpuPercent?: number;
  /** Windows: total CPU seconds, which is what Get-Process gives. */
  cpuSeconds?: number;
  memoryBytes: number;
  memoryPercent: number;
}

export interface HealthSnapshot {
  at: number;
  platform: NodeJS.Platform;
  hostname: string;
  uptimeSeconds: number;
  cores: number;
  cpuPercent: number;
  memory: { totalBytes: number; usedBytes: number; percent: number };
  disks: Section<MountUsage[]>;
  load: Section<[number, number, number]>;
  network: Section<NetworkRate>;
  topCpu: Section<ProcessRow[]>;
  topMemory: Section<ProcessRow[]>;
}

// ---------------------------------------------------------------------------
// Small parsing helpers
// ---------------------------------------------------------------------------

export function splitLines(text: string): string[] {
  return text
    .split(NL)
    .map((line) => (line.endsWith(CR) ? line.slice(0, -1) : line))
    .filter((line) => line.trim() !== '');
}

function toNumber(text: string | undefined): number | undefined {
  if (text === undefined || text === '') return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * ConvertTo-Csv output: a header row, then rows of quoted fields. Fields hold
 * no newlines here (names and numbers), so a line is a row.
 */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows = splitLines(text).map(parseCsvLine);
  const header = rows.shift();
  if (header === undefined) return [];
  return rows.map((cells) => {
    const record: Record<string, string> = {};
    header.forEach((name, index) => {
      record[name] = cells[index] ?? '';
    });
    return record;
  });
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quoted) {
      if (char === QUOTE) {
        if (line[i + 1] === QUOTE) {
          current += QUOTE;
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
    } else if (char === QUOTE) {
      quoted = true;
    } else if (char === ',') {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

// ---------------------------------------------------------------------------
// Disks
// ---------------------------------------------------------------------------

/** Filesystems that are memory or kernel views, not disks that fill up. */
const PSEUDO_FILESYSTEMS = new Set(['tmpfs', 'devtmpfs', 'devfs', 'udev', 'none', 'proc', 'sysfs', 'cgroup', 'cgroup2', 'overlay', 'shm', 'efivarfs']);

function skipMount(filesystem: string, mount: string): boolean {
  if (PSEUDO_FILESYSTEMS.has(filesystem)) return true;
  if (filesystem.startsWith('map ')) return true;
  // macOS splits one disk into system volumes; Data is the one that fills.
  if (mount.startsWith('/System/Volumes/') && mount !== '/System/Volumes/Data') return true;
  if (mount.startsWith('/snap/') || mount === '/dev' || mount.startsWith('/run') || mount.startsWith('/sys') || mount.startsWith('/proc')) return true;
  return false;
}

/** `df -kP`: Filesystem, 1024-blocks, Used, Available, Capacity, Mounted on (which may hold spaces). */
export function parseDf(stdout: string): MountUsage[] {
  const out: MountUsage[] = [];
  for (const line of splitLines(stdout).slice(1)) {
    const parts = line.trim().split(WS);
    if (parts.length < 6) continue;
    // A filesystem name with a space ("map auto_home") shifts the columns: find the capacity column.
    const capacityIndex = parts.findIndex((part, index) => index >= 4 && part.endsWith('%'));
    if (capacityIndex < 4) continue;
    const filesystem = parts.slice(0, capacityIndex - 3).join(' ');
    const size = toNumber(parts[capacityIndex - 3]);
    const used = toNumber(parts[capacityIndex - 2]);
    const available = toNumber(parts[capacityIndex - 1]);
    const mount = parts.slice(capacityIndex + 1).join(' ');
    if (size === undefined || used === undefined || available === undefined || mount === '') continue;
    if (size <= 0 || skipMount(filesystem, mount)) continue;
    const denominator = used + available;
    out.push({
      mount,
      filesystem,
      sizeBytes: size * 1024,
      usedBytes: used * 1024,
      availableBytes: available * 1024,
      percent: denominator <= 0 ? 0 : round1((used / denominator) * 100),
    });
  }
  return out.slice(0, MAX_MOUNTS);
}

/** Win32_LogicalDisk as CSV: DeviceID, Size, FreeSpace. */
export function parseWindowsDisks(stdout: string): MountUsage[] {
  const out: MountUsage[] = [];
  for (const row of parseCsv(stdout)) {
    const size = toNumber(row.Size);
    const free = toNumber(row.FreeSpace);
    const mount = row.DeviceID ?? '';
    if (size === undefined || free === undefined || size <= 0 || mount === '') continue;
    out.push({
      mount,
      filesystem: mount,
      sizeBytes: size,
      usedBytes: size - free,
      availableBytes: free,
      percent: round1(((size - free) / size) * 100),
    });
  }
  return out.slice(0, MAX_MOUNTS);
}

export const WINDOWS_DISK_SCRIPT =
  'Get-CimInstance -ClassName Win32_LogicalDisk | Where-Object DriveType -eq 3 | Select-Object DeviceID,Size,FreeSpace | ConvertTo-Csv -NoTypeInformation';
export const WINDOWS_NETWORK_SCRIPT = 'Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes | ConvertTo-Csv -NoTypeInformation';
export const WINDOWS_PROCESS_SCRIPT = 'Get-Process | Select-Object Id,ProcessName,CPU,WorkingSet64 | ConvertTo-Csv -NoTypeInformation';

/** PowerShell with a fixed script: no profile, no prompt, the script one argument. */
export function powershellArgs(script: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-Command', script];
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

/** /proc/net/dev: "iface: rx_bytes rx_packets ... (8 rx fields) tx_bytes ...". */
export function parseProcNetDev(text: string): NetworkCounters {
  const totals: NetworkCounters = { interfaces: 0, rxBytes: 0, txBytes: 0 };
  for (const line of splitLines(text)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    if (name === '' || name === 'lo' || name.includes('|')) continue;
    const fields = line.slice(colon + 1).trim().split(WS);
    const rx = toNumber(fields[0]);
    const tx = toNumber(fields[8]);
    if (rx === undefined || tx === undefined) continue;
    totals.interfaces += 1;
    totals.rxBytes += rx;
    totals.txBytes += tx;
  }
  return totals;
}

/**
 * macOS `netstat -ib`. An interface has a <Link#n> row and one row per
 * address; only the link row is counted, so nothing is counted twice. The
 * Address column can be empty, so the byte columns are read from the right:
 * ... Ibytes Opkts Oerrs Obytes Coll.
 */
export function parseNetstatIb(stdout: string): NetworkCounters {
  const totals: NetworkCounters = { interfaces: 0, rxBytes: 0, txBytes: 0 };
  for (const line of splitLines(stdout).slice(1)) {
    const parts = line.trim().split(WS);
    const name = parts[0] ?? '';
    if (name.startsWith('lo')) continue;
    if (!(parts[2] ?? '').startsWith('<Link#')) continue;
    if (parts.length < 8) continue;
    const rx = toNumber(parts[parts.length - 5]);
    const tx = toNumber(parts[parts.length - 2]);
    if (rx === undefined || tx === undefined) continue;
    totals.interfaces += 1;
    totals.rxBytes += rx;
    totals.txBytes += tx;
  }
  return totals;
}

/** Get-NetAdapterStatistics as CSV: Name, ReceivedBytes, SentBytes. */
export function parseWindowsNetwork(stdout: string): NetworkCounters {
  const totals: NetworkCounters = { interfaces: 0, rxBytes: 0, txBytes: 0 };
  for (const row of parseCsv(stdout)) {
    const rx = toNumber(row.ReceivedBytes);
    const tx = toNumber(row.SentBytes);
    if (rx === undefined || tx === undefined) continue;
    totals.interfaces += 1;
    totals.rxBytes += rx;
    totals.txBytes += tx;
  }
  return totals;
}

/** Bytes per second between two readings. A counter that went backwards (reset) reads as 0. */
export function networkRate(first: NetworkCounters, second: NetworkCounters, elapsedMs: number): NetworkRate {
  const seconds = Math.max(0.001, elapsedMs / 1000);
  return {
    interfaces: second.interfaces,
    rxBytesPerSecond: Math.max(0, Math.round((second.rxBytes - first.rxBytes) / seconds)),
    txBytesPerSecond: Math.max(0, Math.round((second.txBytes - first.txBytes) / seconds)),
  };
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

/** `ps -A -o pid=,pcpu=,pmem=,rss=,comm=`: no header; comm is last and may hold spaces (a macOS path). */
export function parsePs(stdout: string): ProcessRow[] {
  const out: ProcessRow[] = [];
  for (const line of splitLines(stdout)) {
    const parts = line.trim().split(WS);
    if (parts.length < 5) continue;
    const pid = toNumber(parts[0]);
    const cpu = toNumber(parts[1]);
    const mem = toNumber(parts[2]);
    const rss = toNumber(parts[3]);
    const command = parts.slice(4).join(' ');
    if (pid === undefined || cpu === undefined || mem === undefined || rss === undefined || !Number.isInteger(pid)) continue;
    out.push({
      pid,
      name: path.posix.basename(command) || command,
      cpuPercent: cpu,
      memoryBytes: rss * 1024,
      memoryPercent: mem,
    });
  }
  return out;
}

/** Get-Process as CSV: Id, ProcessName, CPU (seconds, may be empty), WorkingSet64. */
export function parseWindowsProcesses(stdout: string, totalMemoryBytes: number): ProcessRow[] {
  const out: ProcessRow[] = [];
  for (const row of parseCsv(stdout)) {
    const pid = toNumber(row.Id);
    const ws = toNumber(row.WorkingSet64) ?? 0;
    if (pid === undefined || !Number.isInteger(pid)) continue;
    const seconds = toNumber(row.CPU);
    out.push({
      pid,
      name: row.ProcessName ?? '',
      ...(seconds === undefined ? {} : { cpuSeconds: round1(seconds) }),
      memoryBytes: ws,
      memoryPercent: totalMemoryBytes > 0 ? round1((ws / totalMemoryBytes) * 100) : 0,
    });
  }
  return out;
}

export function topBy(rows: readonly ProcessRow[], key: 'cpu' | 'memory', limit = TOP_PROCESSES): ProcessRow[] {
  const value = (row: ProcessRow): number => (key === 'memory' ? row.memoryBytes : (row.cpuPercent ?? row.cpuSeconds ?? 0));
  return [...rows].sort((a, b) => value(b) - value(a) || a.pid - b.pid).slice(0, limit);
}

// ---------------------------------------------------------------------------
// Collecting
// ---------------------------------------------------------------------------

export interface SnapshotDeps {
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
  readFile?: (file: string) => Promise<string>;
  /** Waits between the two network readings; tests pass one that returns at once. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  cpuPercent?: () => Promise<number>;
  networkSampleMs?: number;
}

const LIMITS = { timeoutMs: COMMAND_TIMEOUT_MS, maxBytes: COMMAND_MAX_BYTES };

function failure(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

async function run(runner: CommandRunner, file: string, args: readonly string[]): Promise<string | undefined> {
  const outcome = await runner(file, args, LIMITS);
  return outcome.kind === 'ok' ? outcome.stdout : undefined;
}

export async function collectDisks(deps: SnapshotDeps = {}): Promise<Section<MountUsage[]>> {
  const platform = deps.platform ?? process.platform;
  const runner = deps.runner ?? defaultRunner;
  if (platform === 'win32') {
    const out = await run(runner, 'powershell.exe', powershellArgs(WINDOWS_DISK_SCRIPT));
    if (out === undefined) return failure('PowerShell did not answer');
    return { ok: true, value: parseWindowsDisks(out) };
  }
  const out = await run(runner, 'df', ['-kP']);
  if (out === undefined) return failure('df did not answer');
  return { ok: true, value: parseDf(out) };
}

async function readCounters(deps: SnapshotDeps): Promise<NetworkCounters | string> {
  const platform = deps.platform ?? process.platform;
  const runner = deps.runner ?? defaultRunner;
  if (platform === 'linux') {
    try {
      return parseProcNetDev(await (deps.readFile ?? ((file) => fsp.readFile(file, 'utf8')))('/proc/net/dev'));
    } catch {
      return '/proc/net/dev could not be read';
    }
  }
  if (platform === 'darwin') {
    const out = await run(runner, 'netstat', ['-ib']);
    return out === undefined ? 'netstat did not answer' : parseNetstatIb(out);
  }
  if (platform === 'win32') {
    const out = await run(runner, 'powershell.exe', powershellArgs(WINDOWS_NETWORK_SCRIPT));
    return out === undefined ? 'PowerShell did not answer' : parseWindowsNetwork(out);
  }
  return NOT_AVAILABLE;
}

export async function collectNetwork(deps: SnapshotDeps = {}): Promise<Section<NetworkRate>> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const started = now();
  const first = await readCounters(deps);
  if (typeof first === 'string') return failure(first);
  await sleep(deps.networkSampleMs ?? NETWORK_SAMPLE_MS);
  const second = await readCounters(deps);
  if (typeof second === 'string') return failure(second);
  if (second.interfaces === 0) return failure('no network interfaces found');
  return { ok: true, value: networkRate(first, second, Math.max(1, now() - started)) };
}

export async function collectProcesses(deps: SnapshotDeps = {}): Promise<Section<ProcessRow[]>> {
  const platform = deps.platform ?? process.platform;
  const runner = deps.runner ?? defaultRunner;
  if (platform === 'win32') {
    const out = await run(runner, 'powershell.exe', powershellArgs(WINDOWS_PROCESS_SCRIPT));
    if (out === undefined) return failure('PowerShell did not answer');
    return { ok: true, value: parseWindowsProcesses(out, os.totalmem()) };
  }
  const out = await run(runner, 'ps', ['-A', '-o', 'pid=,pcpu=,pmem=,rss=,comm=']);
  if (out === undefined) return failure('ps did not answer');
  return { ok: true, value: parsePs(out) };
}

export function loadAverage(platform: NodeJS.Platform = process.platform): Section<[number, number, number]> {
  // os.loadavg() is [0,0,0] on Windows: that would read as an idle machine.
  if (platform === 'win32') return failure(NOT_AVAILABLE);
  const [one, five, fifteen] = os.loadavg();
  return { ok: true, value: [round1(one ?? 0), round1(five ?? 0), round1(fifteen ?? 0)] };
}

export async function collectSnapshot(deps: SnapshotDeps = {}): Promise<HealthSnapshot> {
  const platform = deps.platform ?? process.platform;
  const at = (deps.now ?? Date.now)();
  const [cpuPercent, disks, network, processes] = await Promise.all([
    (deps.cpuPercent ?? (() => sampleCpuPercent()))(),
    collectDisks(deps),
    collectNetwork(deps),
    collectProcesses(deps),
  ]);
  const total = os.totalmem();
  const percent = memoryUsagePercent();
  return {
    at,
    platform,
    hostname: os.hostname(),
    uptimeSeconds: Math.round(os.uptime()),
    cores: os.cpus().length,
    cpuPercent,
    memory: { totalBytes: total, usedBytes: Math.round(total - os.freemem()), percent },
    disks,
    load: loadAverage(platform),
    network,
    topCpu: processes.ok ? { ok: true, value: topBy(processes.value, 'cpu') } : processes,
    topMemory: processes.ok ? { ok: true, value: topBy(processes.value, 'memory') } : processes,
  };
}

// ---------------------------------------------------------------------------
// Showing it
// ---------------------------------------------------------------------------

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return (unit === 0 ? String(Math.round(value)) : value.toFixed(value >= 10 ? 0 : 1)) + ' ' + units[unit]!;
}

function duration(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return days + 'd ' + hours + 'h';
  if (hours > 0) return hours + 'h ' + minutes + 'm';
  return minutes + 'm';
}

function processLine(row: ProcessRow): string {
  const cpu = row.cpuPercent !== undefined ? row.cpuPercent.toFixed(1) + '% cpu' : row.cpuSeconds !== undefined ? row.cpuSeconds + ' cpu-s' : '- cpu';
  return '  ' + String(row.pid).padStart(7) + '  ' + cpu.padEnd(11) + ' ' + formatBytes(row.memoryBytes).padStart(7) + ' (' + row.memoryPercent.toFixed(1) + '%)  ' + row.name.slice(0, 40);
}

/** Plain text for the CLI and the chats. */
export function formatSnapshot(snapshot: HealthSnapshot): string {
  const lines: string[] = [];
  lines.push('Health of ' + snapshot.hostname + ' (' + snapshot.platform + ', up ' + duration(snapshot.uptimeSeconds) + ')');
  lines.push('CPU     ' + snapshot.cpuPercent.toFixed(1) + '% of ' + snapshot.cores + ' cores');
  lines.push('Memory  ' + snapshot.memory.percent.toFixed(1) + '% (' + formatBytes(snapshot.memory.usedBytes) + ' of ' + formatBytes(snapshot.memory.totalBytes) + ')');
  lines.push('Load    ' + (snapshot.load.ok ? snapshot.load.value.join(' / ') + ' (1, 5, 15 min)' : snapshot.load.reason));
  lines.push(
    'Network ' +
      (snapshot.network.ok
        ? 'in ' + formatBytes(snapshot.network.value.rxBytesPerSecond) + '/s, out ' + formatBytes(snapshot.network.value.txBytesPerSecond) + '/s (' + snapshot.network.value.interfaces + ' interfaces)'
        : snapshot.network.reason),
  );
  lines.push('');
  lines.push('Disk');
  if (!snapshot.disks.ok) lines.push('  ' + snapshot.disks.reason);
  else if (snapshot.disks.value.length === 0) lines.push('  no disks found');
  else
    for (const disk of snapshot.disks.value) {
      lines.push('  ' + disk.mount.slice(0, 30).padEnd(30) + ' ' + (disk.percent.toFixed(1) + '%').padStart(6) + '  ' + formatBytes(disk.usedBytes) + ' of ' + formatBytes(disk.sizeBytes));
    }
  for (const [title, section] of [['Top by CPU', snapshot.topCpu], ['Top by memory', snapshot.topMemory]] as const) {
    lines.push('');
    lines.push(title);
    if (!section.ok) lines.push('  ' + section.reason);
    else for (const row of section.value) lines.push(processLine(row));
  }
  return lines.join(NL);
}
