/**
 * The process and port explorer (part 2, feature 76): what listens on which
 * TCP port, and which process owns it.
 *
 *   macOS    lsof -iTCP -sTCP:LISTEN -nP
 *   Linux    ss -ltnp
 *   Windows  Get-NetTCPConnection -State Listen, with Get-Process for names
 *
 * Each runs through execFile with an argument array (no shell) and has a pure
 * parser tested against fixtures. Without root, lsof and ss show other users'
 * listeners without a process; that is shown as "?" rather than guessed.
 *
 * Unexpected listeners: `vigyl ports baseline` (the CLI, on this machine, by
 * the operator) writes what listens now to .vigyl/ports-baseline.json (0600).
 * After that, a listener whose port and process are not in the baseline is
 * flagged. No remote command writes the baseline: a chat that could approve
 * its own listener would make the flag mean nothing.
 *
 * Stopping: `/ports stop <pid>` only PROPOSES `kill <pid>` (taskkill on
 * Windows). The daemon files it as a destructive command through the normal
 * approval store, so a chat may only deny it and the app approves it, and it
 * is refused outright for a pid that is not a current listener, for pid 1 and
 * for the daemon itself.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { parseCsv, powershellArgs, splitLines, COMMAND_MAX_BYTES, COMMAND_TIMEOUT_MS } from './host-stats';
import { writeFileAtomic } from './incidents';
import { defaultRunner, type CommandRunner } from './log-analyzer';

const NL = String.fromCharCode(10);
const QUOTE = String.fromCharCode(34);
const WS = new RegExp('[ ' + String.fromCharCode(9) + ']+');
const SS_USER = new RegExp('[(][(]' + QUOTE + '([^' + QUOTE + ']+)' + QUOTE + ',pid=([0-9]+)');

export const PORTS_BASELINE_FILENAME = 'ports-baseline.json';
export const MAX_LISTENERS = 500;
const MAX_BASELINE_BYTES = 1024 * 1024;
const MAX_PID = 4_194_304;

export interface Listener {
  address: string;
  port: number;
  pid?: number;
  process?: string;
}

export interface BaselineEntry {
  port: number;
  /** Empty when the process could not be seen when the baseline was taken. */
  process: string;
}

export interface PortsBaseline {
  version: 1;
  approvedAt: number;
  entries: BaselineEntry[];
}

export interface FlaggedListener extends Listener {
  unexpected: boolean;
}

export const WINDOWS_PORTS_SCRIPT =
  'Get-NetTCPConnection -State Listen | ForEach-Object { [pscustomobject]@{ LocalAddress = $_.LocalAddress; LocalPort = $_.LocalPort; OwningProcess = $_.OwningProcess; ProcessName = (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName } } | ConvertTo-Csv -NoTypeInformation';

/** "127.0.0.1:8473", "*:22", "[::1]:631", "127.0.0.53%lo:53" into address and port. */
export function splitAddress(text: string): { address: string; port: number } | undefined {
  const colon = text.lastIndexOf(':');
  if (colon <= 0) return undefined;
  const portText = text.slice(colon + 1);
  if (!new RegExp('^[0-9]{1,5}$').test(portText)) return undefined;
  const port = Number(portText);
  if (port < 1 || port > 65535) return undefined;
  return { address: text.slice(0, colon), port };
}

function dedupe(listeners: Listener[]): Listener[] {
  const seen = new Set<string>();
  const out: Listener[] = [];
  for (const listener of listeners) {
    const key = listener.address + ' ' + listener.port + ' ' + String(listener.pid ?? '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(listener);
  }
  return out
    // Code-unit order, not locale order: the same list on every machine.
    .sort((a, b) => a.port - b.port || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
    .slice(0, MAX_LISTENERS);
}

function pidOf(text: string | undefined): number | undefined {
  if (text === undefined || !new RegExp('^[0-9]{1,7}$').test(text)) return undefined;
  return Number(text);
}

/** lsof's name column: COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME, NAME then "(LISTEN)". */
export function parseLsof(stdout: string): Listener[] {
  const out: Listener[] = [];
  for (const line of splitLines(stdout).slice(1)) {
    const parts = line.trim().split(WS);
    if (parts.length < 9 || parts[parts.length - 1] !== '(LISTEN)') continue;
    const where = splitAddress(parts[parts.length - 2] ?? '');
    const pid = pidOf(parts[1]);
    if (where === undefined || pid === undefined) continue;
    out.push({ ...where, pid, process: parts[0]! });
  }
  return dedupe(out);
}

/** ss -ltnp: State Recv-Q Send-Q Local:Port Peer:Port [Process users:(("name",pid=n,fd=n))]. */
export function parseSs(stdout: string): Listener[] {
  const out: Listener[] = [];
  for (const line of splitLines(stdout)) {
    const parts = line.trim().split(WS);
    if (parts[0] !== 'LISTEN' || parts.length < 5) continue;
    const where = splitAddress(parts[3] ?? '');
    if (where === undefined) continue;
    const users = SS_USER.exec(parts.slice(5).join(' '));
    out.push({
      ...where,
      ...(users === null ? {} : { process: users[1]!, pid: Number(users[2]) }),
    });
  }
  return dedupe(out);
}

/** The Windows script's CSV: LocalAddress, LocalPort, OwningProcess, ProcessName. */
export function parseWindowsListeners(stdout: string): Listener[] {
  const out: Listener[] = [];
  for (const row of parseCsv(stdout)) {
    const port = Number(row.LocalPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const pid = pidOf(row.OwningProcess);
    const name = row.ProcessName ?? '';
    out.push({
      address: row.LocalAddress ?? '',
      port,
      ...(pid === undefined ? {} : { pid }),
      ...(name === '' ? {} : { process: name }),
    });
  }
  return dedupe(out);
}

export interface ListenerDeps {
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
}

export type ListenersResult = { ok: true; listeners: Listener[] } | { ok: false; reason: string };

/** The commands this module runs, by platform: argument arrays, never a shell string. */
export function listenerCommand(platform: NodeJS.Platform): { file: string; args: string[] } | undefined {
  if (platform === 'darwin') return { file: 'lsof', args: ['-iTCP', '-sTCP:LISTEN', '-nP'] };
  if (platform === 'linux') return { file: 'ss', args: ['-ltnp'] };
  if (platform === 'win32') return { file: 'powershell.exe', args: powershellArgs(WINDOWS_PORTS_SCRIPT) };
  return undefined;
}

export async function listListeners(deps: ListenerDeps = {}): Promise<ListenersResult> {
  const platform = deps.platform ?? process.platform;
  const command = listenerCommand(platform);
  if (command === undefined) return { ok: false, reason: 'not available on this OS' };
  const outcome = await (deps.runner ?? defaultRunner)(command.file, command.args, { timeoutMs: COMMAND_TIMEOUT_MS, maxBytes: COMMAND_MAX_BYTES });
  // lsof exits 1 when nothing matched: that is "no listeners", not a failure.
  if (outcome.kind === 'missing') return { ok: false, reason: command.file + ' is not installed' };
  if (outcome.kind === 'failed' && outcome.stdout.trim() === '' && platform !== 'darwin') {
    return { ok: false, reason: command.file + ' did not answer' };
  }
  const stdout = outcome.stdout;
  const listeners = platform === 'darwin' ? parseLsof(stdout) : platform === 'linux' ? parseSs(stdout) : parseWindowsListeners(stdout);
  return { ok: true, listeners };
}

// ---------------------------------------------------------------------------
// The baseline
// ---------------------------------------------------------------------------

export function portsBaselinePath(stateDir: string): string {
  return path.join(stateDir, PORTS_BASELINE_FILENAME);
}

export function baselineFrom(listeners: readonly Listener[], now: number = Date.now()): PortsBaseline {
  const seen = new Set<string>();
  const entries: BaselineEntry[] = [];
  for (const listener of listeners) {
    const entry = { port: listener.port, process: listener.process ?? '' };
    const key = entry.port + ' ' + entry.process;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
  }
  return { version: 1, approvedAt: now, entries };
}

export function writePortsBaseline(stateDir: string, baseline: PortsBaseline): string {
  const file = portsBaselinePath(stateDir);
  writeFileAtomic(file, JSON.stringify(baseline, null, 2));
  return file;
}

export function readPortsBaseline(stateDir: string): PortsBaseline | undefined {
  const file = portsBaselinePath(stateDir);
  try {
    const stats = fs.statSync(file);
    if (!stats.isFile() || stats.size > MAX_BASELINE_BYTES) return undefined;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PortsBaseline>;
    if (raw.version !== 1 || !Array.isArray(raw.entries)) return undefined;
    const entries = raw.entries.filter(
      (e): e is BaselineEntry =>
        typeof e === 'object' && e !== null && Number.isInteger(e.port) && e.port >= 1 && e.port <= 65535 && typeof e.process === 'string',
    );
    return { version: 1, approvedAt: typeof raw.approvedAt === 'number' ? raw.approvedAt : 0, entries };
  } catch {
    return undefined;
  }
}

/**
 * A listener is expected when the baseline has its port with the same
 * process. A process the baseline could not see ("") matches any process on
 * that port. Without a baseline nothing is flagged: there is nothing to
 * compare against, and the reply says so.
 */
export function flagListeners(listeners: readonly Listener[], baseline: PortsBaseline | undefined): FlaggedListener[] {
  return listeners.map((listener) => {
    if (baseline === undefined) return { ...listener, unexpected: false };
    const name = listener.process ?? '';
    const known = baseline.entries.some((entry) => entry.port === listener.port && (entry.process === '' || entry.process === name));
    return { ...listener, unexpected: !known };
  });
}

// ---------------------------------------------------------------------------
// Stopping a process: proposed, never run here
// ---------------------------------------------------------------------------

export type StopProposal =
  | { ok: true; pid: number; process: string; command: string; description: string }
  | { ok: false; reason: string };

export function parsePid(text: string): number | undefined {
  const trimmed = text.trim();
  if (!new RegExp('^[0-9]{1,7}$').test(trimmed)) return undefined;
  const pid = Number(trimmed);
  return pid >= 1 && pid <= MAX_PID ? pid : undefined;
}

/**
 * The command to stop one listener's process, for the approval store. Fixed
 * text with a validated number in it: nothing the caller typed is passed on.
 */
export function proposeStop(
  pidText: string,
  listeners: readonly Listener[],
  options: { platform?: NodeJS.Platform; selfPid?: number } = {},
): StopProposal {
  const pid = parsePid(pidText);
  if (pid === undefined) return { ok: false, reason: 'Usage: /ports stop <pid>, where pid is a process listed by /ports.' };
  if (pid === 1) return { ok: false, reason: 'pid 1 is the init process: Vigyl will not propose stopping it.' };
  if (pid === (options.selfPid ?? process.pid)) return { ok: false, reason: 'That is the Vigyl daemon itself: stop it with vigyl stop on the server.' };
  const owned = listeners.filter((listener) => listener.pid === pid);
  if (owned.length === 0) return { ok: false, reason: 'pid ' + pid + ' is not listening on a port right now (see /ports). Only a listener can be stopped from here.' };
  const name = owned[0]!.process ?? '?';
  const ports = owned.map((listener) => listener.port).join(', ');
  const platform = options.platform ?? process.platform;
  const command = platform === 'win32' ? 'taskkill /PID ' + pid : 'kill ' + pid;
  return {
    ok: true,
    pid,
    process: name,
    command,
    description: 'Stop ' + name + ' (pid ' + pid + '), listening on port ' + ports + '.',
  };
}

// ---------------------------------------------------------------------------
// Showing it
// ---------------------------------------------------------------------------

export function formatListeners(listeners: readonly FlaggedListener[], baseline: PortsBaseline | undefined): string {
  if (listeners.length === 0) return 'Nothing is listening on a TCP port (that this user can see).';
  const lines: string[] = ['Listening TCP ports'];
  for (const listener of listeners) {
    lines.push(
      '  ' +
        String(listener.port).padStart(5) +
        '  ' +
        listener.address.slice(0, 28).padEnd(28) +
        ' ' +
        String(listener.pid ?? '?').padStart(7) +
        '  ' +
        (listener.process ?? '?').slice(0, 30) +
        (listener.unexpected ? '  UNEXPECTED' : ''),
    );
  }
  const unexpected = listeners.filter((l) => l.unexpected).length;
  lines.push('');
  if (baseline === undefined) {
    lines.push('No baseline yet, so nothing is flagged. On the server, run: vigyl ports baseline');
  } else {
    lines.push(
      unexpected === 0
        ? 'All listeners are in the baseline (' + new Date(baseline.approvedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC).'
        : unexpected + ' listener' + (unexpected === 1 ? ' is' : 's are') + ' not in the baseline. To stop one: /ports stop <pid> (it asks for approval).',
    );
  }
  return lines.join(NL);
}

// ---------------------------------------------------------------------------
// Drift (part 2, feature 99): a scheduled check against the approved baseline
// ---------------------------------------------------------------------------

export interface ListenerChange {
  kind: 'added' | 'removed';
  port: number;
  /** "" when the process could not be seen. */
  process: string;
}

function changeKey(change: ListenerChange): string {
  return change.kind + ' ' + change.port + ' ' + change.process;
}

/**
 * What differs from the baseline: a listener whose port and process the
 * baseline does not have (flagListeners' rule), and a baseline entry nothing
 * listens on any more. Sorted, so one state gives one list.
 */
export function diffListeners(listeners: readonly Listener[], baseline: PortsBaseline): ListenerChange[] {
  const out = new Map<string, ListenerChange>();
  for (const listener of flagListeners(listeners, baseline)) {
    if (!listener.unexpected) continue;
    const change: ListenerChange = { kind: 'added', port: listener.port, process: listener.process ?? '' };
    out.set(changeKey(change), change);
  }
  for (const entry of baseline.entries) {
    const still = listeners.some((listener) => listener.port === entry.port && (entry.process === '' || (listener.process ?? '') === entry.process));
    if (still) continue;
    const change: ListenerChange = { kind: 'removed', port: entry.port, process: entry.process };
    out.set(changeKey(change), change);
  }
  return [...out.values()].sort(
    (a, b) => a.port - b.port || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || (a.process < b.process ? -1 : a.process > b.process ? 1 : 0),
  );
}

/**
 * One alert per change: a change is reported the first time it is seen and
 * not again while it lasts. A change that goes away is forgotten, so if it
 * comes back it is reported again.
 */
export class PortDriftTracker {
  private readonly alerted = new Set<string>();

  /** The changes not reported before. */
  check(listeners: readonly Listener[], baseline: PortsBaseline): ListenerChange[] {
    const current = diffListeners(listeners, baseline);
    const keys = new Set(current.map(changeKey));
    for (const key of [...this.alerted]) if (!keys.has(key)) this.alerted.delete(key);
    const fresh = current.filter((change) => !this.alerted.has(changeKey(change)));
    for (const change of fresh) this.alerted.add(changeKey(change));
    return fresh;
  }

  /** After the baseline is replaced, everything is new again. */
  reset(): void {
    this.alerted.clear();
  }
}

export function formatListenerChange(change: ListenerChange): string {
  const who = change.process === '' ? 'an unseen process' : change.process;
  return change.kind === 'added'
    ? 'New listener on port ' + change.port + ' (' + who + '), not in the approved baseline.'
    : 'Port ' + change.port + ' (' + who + ') is in the approved baseline but nothing listens on it now.';
}
