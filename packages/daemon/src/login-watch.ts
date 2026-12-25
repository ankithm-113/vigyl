/**
 * The SSH and login watcher (part 2, feature 97).
 *
 * Where the events come from, each a fixed command or a plain file read:
 *
 *   Linux    /var/log/auth.log or /var/log/secure (read from the last offset),
 *            else `journalctl -u ssh` / `-u sshd` built by read-only.ts
 *   macOS    log show --style syslog --predicate 'process == "sshd"' --last <n>m
 *   Windows  Get-WinEvent, Security log, events 4625 (failed) and 4624 (logged on)
 *
 * Every command is an argument array run with execFile (no shell); the only
 * variable in any of them is a whole number of minutes.
 *
 * What it finds:
 *
 *   brute force  N failures from one address within M minutes (config
 *                login_watch.brute_force). Alerted once per address per window,
 *                with a proposed ban (auto-ban.ts), which a person approves in
 *                the app unless auto_ban.enabled and the count is above its
 *                (higher) threshold.
 *   odd login    a successful login from a network (/24 or /64) the user has
 *                never logged in from, and, once the user has 14 days of
 *                history, at an hour (UTC) outside the hours they usually log
 *                in. No GeoIP database: the network stands in for "country".
 *
 * History lives in .vigyl/login-history.json (0600): per user, the addresses
 * and networks seen and a count per hour. A user's first login only records.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { COMMAND_MAX_BYTES, COMMAND_TIMEOUT_MS, parseCsv, powershellArgs, splitLines } from './host-stats';
import { writeFileAtomic } from './incidents';
import { networkKey, parseIp } from './ip-address';
import { defaultRunner, type CommandRunner } from './log-analyzer';
import { buildCheckCommand, ReadOnlyRefusal } from './read-only';
import type { LoginWatchConfig } from './security-trust-config';

const TAB = String.fromCharCode(9);
const BS = String.fromCharCode(92);
const WS = '[ ' + TAB + ']+';
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const LOGIN_HISTORY_FILENAME = 'login-history.json';
/** At most this much of a log file is read in one tick. */
export const MAX_READ_BYTES = 1024 * 1024;
const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
const MAX_USERS = 500;
const MAX_ADDRESSES_PER_USER = 50;
const MAX_TRACKED_IPS = 10_000;
const MAX_SEEN_KEYS = 20_000;
const MAX_USER_CHARS = 64;

export interface LoginEvent {
  at: number;
  kind: 'failure' | 'success';
  user: string;
  /** Canonical address text. */
  ip: string;
  /** password, publickey, ... or the Windows logon type. */
  method?: string;
  /** Deduplication key for sources read by time window. */
  key: string;
}

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SYSLOG_TIME = new RegExp('^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)' + WS + '([0-9]{1,2})' + WS + '([0-9]{2}):([0-9]{2}):([0-9]{2})' + WS);
const ISO_TIME = new RegExp('^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:[.][0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})?');
// A JavaScript class cannot hold a bare ] ("[]]" is an empty class then "]"): escaped from a char code.
const SSHD_PID = new RegExp('sshd(?:-session)?' + BS + '[([0-9]{1,10})' + BS + ']');
const ADDRESS = '([0-9A-Fa-f:.]{2,45})';
const USER = '([^ ' + TAB + ']{1,64})';
const FAILED = new RegExp('Failed ([a-z/-]{1,40}) for (invalid user )?' + USER + ' from ' + ADDRESS + ' port [0-9]{1,5}');
const INVALID = new RegExp('Invalid user ' + USER + ' from ' + ADDRESS + '(?: port [0-9]{1,5})?');
const ACCEPTED = new RegExp('Accepted ([a-z/-]{1,40}) for ' + USER + ' from ' + ADDRESS + ' port [0-9]{1,5}');

/** A syslog "Dec 25 10:00:01" has no year: the one that puts it nearest to (and not a day after) now. */
function syslogTime(match: RegExpExecArray, now: number): number | undefined {
  const month = MONTHS.indexOf(match[1]!);
  const day = Number(match[2]);
  const reference = new Date(now);
  let year = reference.getFullYear();
  let at = new Date(year, month, day, Number(match[3]), Number(match[4]), Number(match[5])).getTime();
  if (at > now + DAY_MS) {
    year -= 1;
    at = new Date(year, month, day, Number(match[3]), Number(match[4]), Number(match[5])).getTime();
  }
  return Number.isFinite(at) ? at : undefined;
}

function isoTime(match: RegExpExecArray): number | undefined {
  const [, y, mo, d, h, mi, s, zone] = match;
  let text = y + '-' + mo + '-' + d + 'T' + h + ':' + mi + ':' + s;
  if (zone === undefined) {
    const at = new Date(text).getTime();
    return Number.isFinite(at) ? at : undefined;
  }
  text += zone === 'Z' ? 'Z' : zone.length === 5 ? zone.slice(0, 3) + ':' + zone.slice(3) : zone;
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : undefined;
}

function lineTime(line: string, now: number): number | undefined {
  const iso = ISO_TIME.exec(line);
  if (iso !== null) return isoTime(iso);
  const syslog = SYSLOG_TIME.exec(line);
  if (syslog !== null) return syslogTime(syslog, now);
  return undefined;
}

function cleanUser(user: string): string {
  let out = '';
  for (const char of user) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 ? '?' : char;
  }
  return out.slice(0, MAX_USER_CHARS);
}

/**
 * sshd lines from auth.log, /var/log/secure, journalctl or macOS `log show`.
 * An invalid user's password attempt logs "Invalid user x from ip" and then
 * "Failed password for invalid user x": counted once, not twice.
 */
export function parseSshdLines(text: string, now: number = Date.now()): LoginEvent[] {
  const events: LoginEvent[] = [];
  const pendingInvalid = new Set<string>();
  for (const line of splitLines(text)) {
    if (!line.includes('sshd')) continue;
    const at = lineTime(line, now);
    if (at === undefined) continue;
    const pid = SSHD_PID.exec(line)?.[1] ?? '';
    const key = line.slice(0, 400);
    const accepted = ACCEPTED.exec(line);
    if (accepted !== null) {
      const ip = parseIp(accepted[3]!);
      if (ip !== undefined) events.push({ at, kind: 'success', user: cleanUser(accepted[2]!), ip: ip.text, method: accepted[1]!, key });
      continue;
    }
    const failed = FAILED.exec(line);
    if (failed !== null) {
      const ip = parseIp(failed[4]!);
      if (ip === undefined) continue;
      if (failed[2] !== undefined && pid !== '' && pendingInvalid.delete(pid + ' ' + ip.text)) continue;
      events.push({ at, kind: 'failure', user: cleanUser(failed[3]!), ip: ip.text, method: failed[1]!, key });
      continue;
    }
    const invalid = INVALID.exec(line);
    if (invalid !== null) {
      const ip = parseIp(invalid[2]!);
      if (ip === undefined) continue;
      if (pid !== '') pendingInvalid.add(pid + ' ' + ip.text);
      events.push({ at, kind: 'failure', user: cleanUser(invalid[1]!), ip: ip.text, method: 'invalid-user', key });
    }
  }
  return events;
}

/** Remote logon types only: 3 network, 8 network cleartext, 10 remote desktop. */
const WINDOWS_REMOTE_TYPES = new Set(['3', '8', '10']);

/** The Windows script's CSV: Time (ISO, UTC), Id, User, Ip, LogonType. */
export function parseWindowsLogons(stdout: string): LoginEvent[] {
  const events: LoginEvent[] = [];
  for (const row of parseCsv(stdout)) {
    const id = row.Id;
    if (id !== '4624' && id !== '4625') continue;
    const at = Date.parse(row.Time ?? '');
    if (!Number.isFinite(at)) continue;
    const ip = parseIp(row.Ip ?? '');
    if (ip === undefined) continue;
    const type = row.LogonType ?? '';
    if (id === '4624' && !WINDOWS_REMOTE_TYPES.has(type)) continue;
    const user = cleanUser(row.User ?? '');
    if (user === '' || user === '-') continue;
    events.push({
      at,
      kind: id === '4625' ? 'failure' : 'success',
      user,
      ip: ip.text,
      method: 'logon-type-' + type.slice(0, 4),
      key: [row.Time, id, user, ip.text, row.RecordId ?? ''].join(' '),
    });
  }
  return events;
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

export interface FixedCommand {
  file: string;
  args: string[];
}

function minutesArg(minutes: number): number {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new RangeError('minutes must be a whole number from 1 to 1440');
  return minutes;
}

export function windowsLogonScript(minutes: number): string {
  const since = minutesArg(minutes);
  return (
    "Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4624, 4625; StartTime = (Get-Date).AddMinutes(-" + since + ') } -MaxEvents 5000 -ErrorAction SilentlyContinue | ' +
    'ForEach-Object { $x = [xml]$_.ToXml(); $d = @{}; foreach ($n in $x.Event.EventData.Data) { $d[$n.Name] = $n.' + "'#text'" + ' }; ' +
    "[pscustomobject]@{ Time = $_.TimeCreated.ToUniversalTime().ToString('o'); Id = $_.Id; RecordId = $_.RecordId; User = $d['TargetUserName']; Ip = $d['IpAddress']; LogonType = $d['LogonType'] } } | " +
    'ConvertTo-Csv -NoTypeInformation'
  );
}

/** The fixed read commands, by platform. */
export function loginCommand(platform: NodeJS.Platform, minutes: number, unit = 'ssh'): FixedCommand | undefined {
  const since = minutesArg(minutes);
  if (platform === 'darwin') return { file: 'log', args: ['show', '--style', 'syslog', '--predicate', 'process == "sshd"', '--last', since + 'm'] };
  if (platform === 'win32') return { file: 'powershell.exe', args: powershellArgs(windowsLogonScript(since)) };
  if (platform === 'linux') {
    // The same builder investigations use, so the unit is validated the same way.
    const built = buildCheckCommand('journal', { unit, lines: 500, since_minutes: since }, { allowedPaths: [], workspaceRoot: '/', platform: 'linux' });
    return { file: built.argv[0]!, args: built.argv.slice(1) };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export interface UserHistory {
  firstSeen: number;
  lastSeen: number;
  ips: string[];
  networks: string[];
  /** Successful logins per UTC hour, 24 entries. */
  hours: number[];
}

export interface LoginHistory {
  version: 1;
  users: Record<string, UserHistory>;
}

export function loginHistoryPath(stateDir: string): string {
  return path.join(stateDir, LOGIN_HISTORY_FILENAME);
}

function validHistory(value: unknown): value is UserHistory {
  if (typeof value !== 'object' || value === null) return false;
  const h = value as Partial<UserHistory>;
  return (
    typeof h.firstSeen === 'number' &&
    typeof h.lastSeen === 'number' &&
    Array.isArray(h.ips) &&
    h.ips.every((ip) => typeof ip === 'string') &&
    Array.isArray(h.networks) &&
    h.networks.every((n) => typeof n === 'string') &&
    Array.isArray(h.hours) &&
    h.hours.length === 24 &&
    h.hours.every((n) => typeof n === 'number' && n >= 0)
  );
}

export function readLoginHistory(stateDir: string): LoginHistory {
  const empty: LoginHistory = { version: 1, users: {} };
  try {
    const file = loginHistoryPath(stateDir);
    const stats = fs.statSync(file);
    if (!stats.isFile() || stats.size > MAX_HISTORY_BYTES) return empty;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LoginHistory>;
    if (raw.version !== 1 || typeof raw.users !== 'object' || raw.users === null) return empty;
    const users: Record<string, UserHistory> = Object.create(null) as Record<string, UserHistory>;
    for (const [user, history] of Object.entries(raw.users)) {
      if (validHistory(history)) users[user] = history;
    }
    return { version: 1, users };
  } catch {
    return empty;
  }
}

export function writeLoginHistory(stateDir: string, history: LoginHistory): void {
  writeFileAtomic(loginHistoryPath(stateDir), JSON.stringify(history));
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

export interface BruteForceFinding {
  kind: 'brute_force';
  ip: string;
  failures: number;
  windowMinutes: number;
  users: string[];
  at: number;
}

export interface OddLoginFinding {
  kind: 'odd_login';
  ip: string;
  user: string;
  reasons: string[];
  at: number;
}

export type LoginFinding = BruteForceFinding | OddLoginFinding;

export interface LoginDetectorOptions {
  config: Pick<LoginWatchConfig, 'brute_force' | 'odd_login'>;
  /** Kept long enough for auto_ban's window too, which may be longer. */
  extraWindowMinutes?: number;
  history?: LoginHistory;
}

/**
 * Pure state over events: feed() returns what is new. No I/O, so every OS's
 * fixtures go through the same code.
 */
export class LoginDetector {
  private readonly failures = new Map<string, Array<{ at: number; user: string }>>();
  /** When each address was last alerted for brute force. */
  private readonly alerted = new Map<string, number>();
  readonly history: LoginHistory;
  private readonly options: LoginDetectorOptions;
  private dirty = false;

  constructor(options: LoginDetectorOptions) {
    this.options = options;
    this.history = options.history ?? { version: 1, users: Object.create(null) as Record<string, UserHistory> };
  }

  /** True after feed() changed the history, until takeDirty(). */
  takeDirty(): boolean {
    const was = this.dirty;
    this.dirty = false;
    return was;
  }

  /** Failures from one address since `minutes` before `at` (a log clock slightly ahead still counts). */
  failuresWithin(ip: string, minutes: number, at: number): number {
    const list = this.failures.get(ip) ?? [];
    return list.filter((entry) => entry.at > at - minutes * MINUTE_MS).length;
  }

  feed(events: readonly LoginEvent[]): LoginFinding[] {
    const out: LoginFinding[] = [];
    const sorted = [...events].sort((a, b) => a.at - b.at);
    for (const event of sorted) {
      if (event.kind === 'failure') {
        const finding = this.failure(event);
        if (finding !== undefined) out.push(finding);
      } else {
        const finding = this.success(event);
        if (finding !== undefined) out.push(finding);
      }
    }
    return out;
  }

  private failure(event: LoginEvent): BruteForceFinding | undefined {
    const brute = this.options.config.brute_force;
    const keepMs = Math.max(brute.window_minutes, this.options.extraWindowMinutes ?? 0) * MINUTE_MS;
    let list = this.failures.get(event.ip);
    if (list === undefined) {
      if (this.failures.size >= MAX_TRACKED_IPS) this.evictOldest();
      list = [];
      this.failures.set(event.ip, list);
    }
    list.push({ at: event.at, user: event.user });
    while (list.length > 0 && list[0]!.at <= event.at - keepMs) list.shift();
    if (list.length > 5000) list.splice(0, list.length - 5000);
    const windowMs = brute.window_minutes * MINUTE_MS;
    const inWindow = list.filter((entry) => entry.at > event.at - windowMs);
    if (inWindow.length < brute.failures) return undefined;
    const last = this.alerted.get(event.ip);
    // Once per address per window: a long attack is one alert per window, not one per line.
    if (last !== undefined && event.at - last < windowMs) return undefined;
    this.alerted.set(event.ip, event.at);
    return {
      kind: 'brute_force',
      ip: event.ip,
      failures: inWindow.length,
      windowMinutes: brute.window_minutes,
      users: [...new Set(inWindow.map((entry) => entry.user))].slice(0, 10),
      at: event.at,
    };
  }

  private evictOldest(): void {
    let oldestIp: string | undefined;
    let oldestAt = Infinity;
    for (const [ip, list] of this.failures) {
      const at = list[list.length - 1]?.at ?? 0;
      if (at < oldestAt) {
        oldestAt = at;
        oldestIp = ip;
      }
    }
    if (oldestIp !== undefined) {
      this.failures.delete(oldestIp);
      this.alerted.delete(oldestIp);
    }
  }

  private success(event: LoginEvent): OddLoginFinding | undefined {
    const ip = parseIp(event.ip);
    if (ip === undefined) return undefined;
    const network = networkKey(ip);
    const hour = new Date(event.at).getUTCHours();
    const users = this.history.users;
    const known = Object.prototype.hasOwnProperty.call(users, event.user) ? users[event.user] : undefined;
    this.dirty = true;
    if (known === undefined) {
      if (Object.keys(users).length >= MAX_USERS) return undefined;
      const hours = new Array<number>(24).fill(0);
      hours[hour] = 1;
      users[event.user] = { firstSeen: event.at, lastSeen: event.at, ips: [ip.text], networks: [network], hours };
      return undefined;
    }
    const reasons: string[] = [];
    const odd = this.options.config.odd_login;
    if (odd.new_network && !known.networks.includes(network)) reasons.push('first login from the network ' + network);
    const days = (event.at - known.firstSeen) / DAY_MS;
    if (days >= odd.history_days) {
      const around = [(hour + 23) % 24, hour, (hour + 1) % 24].reduce((sum, h) => sum + (known.hours[h] ?? 0), 0);
      if (around === 0) reasons.push('at ' + String(hour).padStart(2, '0') + ':00 UTC, outside the hours this user logs in');
    }
    if (!known.ips.includes(ip.text)) known.ips = [...known.ips, ip.text].slice(-MAX_ADDRESSES_PER_USER);
    if (!known.networks.includes(network)) known.networks = [...known.networks, network].slice(-MAX_ADDRESSES_PER_USER);
    known.hours[hour] = (known.hours[hour] ?? 0) + 1;
    known.lastSeen = Math.max(known.lastSeen, event.at);
    if (reasons.length === 0) return undefined;
    return { kind: 'odd_login', ip: ip.text, user: event.user, reasons, at: event.at };
  }
}

// ---------------------------------------------------------------------------
// Reading the sources
// ---------------------------------------------------------------------------

interface FileCursor {
  ino: number;
  dev: number;
  offset: number;
}

export interface LoginWatcherDeps {
  stateDir: string;
  config: LoginWatchConfig;
  extraWindowMinutes?: number;
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
  now?: () => number;
  /** Tests point this at fixtures; production reads the real files. */
  readFile?: (file: string, from: number, max: number) => FileChunk | undefined;
}

export interface FileChunk {
  text: string;
  /** The whole file's size. */
  size: number;
  ino: number;
  dev: number;
}

export type LoginTick =
  | { ok: true; findings: LoginFinding[]; source: string; /** Addresses with a failed login in this tick. */ failedFrom: string[] }
  | { ok: false; reason: string };

/** Up to `max` bytes from `from`; size is the whole file's. */
function defaultReadFile(file: string, from: number, max: number): FileChunk | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) return undefined;
    const start = Math.min(Math.max(0, from), stats.size);
    const length = Math.max(0, Math.min(max, stats.size - start));
    const buffer = Buffer.alloc(length);
    if (length > 0) fs.readSync(fd, buffer, 0, length, start);
    return { text: buffer.toString('utf8'), size: stats.size, ino: stats.ino, dev: stats.dev };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * One tick reads what is new and returns findings. A file is read from where
 * the last tick stopped (from its end on the first tick, so a restart does not
 * re-alert old attacks); a rotated file starts again at 0. Sources read by
 * time window are deduplicated by line, and events from before the watcher
 * started are ignored.
 */
export class LoginWatcher {
  readonly detector: LoginDetector;
  private readonly deps: LoginWatcherDeps;
  private readonly cursors = new Map<string, FileCursor>();
  private readonly seen = new Set<string>();
  private readonly startedAt: number;

  constructor(deps: LoginWatcherDeps) {
    this.deps = deps;
    this.startedAt = (deps.now ?? Date.now)();
    this.detector = new LoginDetector({
      config: deps.config,
      ...(deps.extraWindowMinutes === undefined ? {} : { extraWindowMinutes: deps.extraWindowMinutes }),
      history: readLoginHistory(deps.stateDir),
    });
  }

  private files(): string[] {
    if (this.deps.config.files.length > 0) return this.deps.config.files;
    return ['/var/log/auth.log', '/var/log/secure'];
  }

  private readFiles(now: number): { events: LoginEvent[]; source: string } | undefined {
    const read = this.deps.readFile ?? defaultReadFile;
    const events: LoginEvent[] = [];
    let any: string | undefined;
    for (const file of this.files()) {
      const head = read(file, 0, 0);
      if (head === undefined) continue;
      any ??= file;
      const cursor = this.cursors.get(file);
      if (cursor === undefined) {
        // First sight: start at the end, so a restart does not re-alert old lines.
        this.cursors.set(file, { ino: head.ino, dev: head.dev, offset: head.size });
        continue;
      }
      const rotated = head.ino !== cursor.ino || head.dev !== cursor.dev || head.size < cursor.offset;
      const base = rotated ? 0 : cursor.offset;
      const chunk = read(file, base, MAX_READ_BYTES);
      if (chunk === undefined) continue;
      // Only whole lines: a half-written last line is read next time. One line
      // longer than the read cap is skipped rather than read forever.
      const lastNl = chunk.text.lastIndexOf(String.fromCharCode(10));
      const whole = lastNl === -1 ? '' : chunk.text.slice(0, lastNl + 1);
      const chunkBytes = Buffer.byteLength(chunk.text, 'utf8');
      const consumed = whole === '' && chunkBytes >= MAX_READ_BYTES ? chunkBytes : Buffer.byteLength(whole, 'utf8');
      this.cursors.set(file, { ino: chunk.ino, dev: chunk.dev, offset: base + consumed });
      events.push(...parseSshdLines(whole, now));
    }
    return any === undefined ? undefined : { events, source: any };
  }

  private fresh(events: LoginEvent[]): LoginEvent[] {
    const out: LoginEvent[] = [];
    for (const event of events) {
      if (event.at < this.startedAt - MINUTE_MS) continue;
      if (this.seen.has(event.key)) continue;
      this.seen.add(event.key);
      out.push(event);
    }
    if (this.seen.size > MAX_SEEN_KEYS) {
      const drop = this.seen.size - MAX_SEEN_KEYS;
      let i = 0;
      for (const key of this.seen) {
        if (i++ >= drop) break;
        this.seen.delete(key);
      }
    }
    return out;
  }

  async tick(): Promise<LoginTick> {
    const now = (this.deps.now ?? Date.now)();
    const platform = this.deps.platform ?? process.platform;
    const minutes = Math.min(1440, Math.max(2, Math.ceil((this.deps.config.interval_seconds * 2) / 60)));
    let events: LoginEvent[] = [];
    let source = '';
    if (platform === 'linux') {
      const fromFiles = this.readFiles(now);
      if (fromFiles !== undefined) {
        events = fromFiles.events;
        source = fromFiles.source;
      } else {
        const runner = this.deps.runner ?? defaultRunner;
        let got = false;
        for (const unit of this.deps.config.journal_units) {
          let command: FixedCommand | undefined;
          try {
            command = loginCommand('linux', minutes, unit);
          } catch (err) {
            if (err instanceof ReadOnlyRefusal) continue;
            throw err;
          }
          if (command === undefined) continue;
          const outcome = await runner(command.file, command.args, { timeoutMs: COMMAND_TIMEOUT_MS, maxBytes: COMMAND_MAX_BYTES });
          if (outcome.kind === 'missing') return { ok: false, reason: 'no readable auth log and journalctl is not installed' };
          if (outcome.stdout.trim() === '') continue;
          got = true;
          events.push(...this.fresh(parseSshdLines(outcome.stdout, now)));
        }
        if (!got) return { ok: true, findings: [], source: 'journal', failedFrom: [] };
        source = 'journal';
      }
    } else {
      const command = loginCommand(platform, minutes);
      if (command === undefined) return { ok: false, reason: 'not available on this OS' };
      const outcome = await (this.deps.runner ?? defaultRunner)(command.file, command.args, { timeoutMs: COMMAND_TIMEOUT_MS, maxBytes: COMMAND_MAX_BYTES });
      if (outcome.kind === 'missing') return { ok: false, reason: command.file + ' is not installed' };
      const parsed = platform === 'win32' ? parseWindowsLogons(outcome.stdout) : parseSshdLines(outcome.stdout, now);
      events = this.fresh(parsed);
      source = platform === 'win32' ? 'Security event log' : 'unified log';
    }
    const findings = this.detector.feed(events);
    if (this.detector.takeDirty()) {
      try {
        writeLoginHistory(this.deps.stateDir, this.detector.history);
      } catch {
        // History is a convenience: a full disk must not stop the watcher.
      }
    }
    const failedFrom = [...new Set(events.filter((event) => event.kind === 'failure').map((event) => event.ip))];
    return { ok: true, findings, source, failedFrom };
  }
}

/** One alert line for a finding. */
export function formatLoginFinding(finding: LoginFinding): { title: string; text: string } {
  if (finding.kind === 'brute_force') {
    return {
      title: 'SSH brute force from ' + finding.ip,
      text:
        finding.failures + ' failed logins from ' + finding.ip + ' in ' + finding.windowMinutes + ' min' +
        (finding.users.length === 0 ? '' : ' (users: ' + finding.users.join(', ') + ')') + '.',
    };
  }
  return {
    title: 'Unusual login: ' + finding.user + ' from ' + finding.ip,
    text: finding.user + ' logged in from ' + finding.ip + ': ' + finding.reasons.join('; ') + '.',
  };
}
