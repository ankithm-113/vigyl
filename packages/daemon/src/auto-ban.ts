/**
 * Bans for abusive addresses (part 2, feature 98).
 *
 * A ban is DESTRUCTIVE: it can lock a person out of their own server. So:
 *
 *   - It is proposed, and a person approves it in the app (a chat may only
 *     deny it, docs/APPROVALS.md). The approval runs exactly the command shown.
 *   - The address must parse as one IPv4 or IPv6 address (ip-address.ts): no
 *     hostname, no CIDR range, no zone id. Only the canonical text reaches a
 *     command, and every command is an argument array run with execFile.
 *   - The allow-list can never be banned, checked when the ban is proposed
 *     AND again when it is applied: auto_ban.allow, the SSH client this
 *     daemon was started from (SSH_CONNECTION), the address each paired
 *     device last connected from, and private/loopback/link-local ranges
 *     unless auto_ban.ban_private is true.
 *   - Every ban expires (auto_ban.duration_hours, 24 by default) and is
 *     listed in .vigyl/bans.json for `vigyl bans list|remove`.
 *   - auto_ban.enabled (off by default) bans WITHOUT asking only brute force
 *     at or above auto_ban.threshold, still expiring, still allow-listed, and
 *     audited like every other ban.
 *
 * Backends:
 *   nftables  table inet vigyl, sets banned / banned6 with timeouts, one drop chain
 *   ufw       ufw insert 1 deny from <ip> comment vigyl-ban (removed by the sweep)
 *   pf        anchor "vigyl", table <banned> (the anchor must be in pf.conf)
 *   windows   New-NetFirewallRule -Name vigyl-ban-<ip>, removed by the sweep
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { audit } from './audit-log';
import { COMMAND_MAX_BYTES, COMMAND_TIMEOUT_MS, powershellArgs } from './host-stats';
import { writeFileAtomic } from './incidents';
import { cidrContains, isPrivateIp, isSpecialIp, mappedV4, parseCidr, parseIp, type Cidr, type ParsedIp } from './ip-address';
import { defaultRunner, type CommandRunner } from './log-analyzer';
import type { AutoBanConfig, BanBackendName } from './security-trust-config';

export const BANS_FILENAME = 'bans.json';
export const PF_ANCHOR = 'vigyl';
export const NFT_TABLE = 'vigyl';
export const WINDOWS_RULE_PREFIX = 'vigyl-ban-';
export const UFW_COMMENT = 'vigyl-ban';
const HOUR_MS = 60 * 60 * 1000;
const MAX_BANS = 5000;
const MAX_BANS_BYTES = 2 * 1024 * 1024;
/** Canonical address text has only these characters; checked again before any command is built. */
const SAFE_IP_TEXT = new RegExp('^[0-9a-f.:]{2,45}$');

export type BanBackend = Exclude<BanBackendName, 'auto'>;

export interface BanRecord {
  ip: string;
  backend: BanBackend;
  bannedAt: number;
  expiresAt: number;
  reason: string;
  /** 'approval' (a person in the app), 'auto' (auto_ban.enabled) or 'cli'. */
  by: 'approval' | 'auto' | 'cli';
}

export interface BanCommand {
  file: string;
  args: string[];
}

// ---------------------------------------------------------------------------
// The allow-list
// ---------------------------------------------------------------------------

export interface AllowListSources {
  config: Pick<AutoBanConfig, 'allow' | 'ban_private'>;
  /** process.env by default: SSH_CONNECTION is "<client ip> <client port> <server ip> <server port>". */
  env?: NodeJS.ProcessEnv;
  /** The address each paired device last connected from (the WebSocket server). */
  deviceAddresses?: () => readonly string[];
}

/** The SSH client address from SSH_CONNECTION, when the daemon was started over SSH. */
export function sshClientAddress(env: NodeJS.ProcessEnv = process.env): ParsedIp | undefined {
  const value = env.SSH_CONNECTION ?? env.SSH_CLIENT;
  if (typeof value !== 'string') return undefined;
  const first = value.trim().split(' ')[0] ?? '';
  return parseIp(first);
}

export class BanAllowList {
  private readonly configured: Cidr[] = [];
  readonly invalidEntries: string[] = [];
  private readonly sources: AllowListSources;

  constructor(sources: AllowListSources) {
    this.sources = sources;
    for (const entry of sources.config.allow) {
      const cidr = parseCidr(entry.trim());
      if (cidr === undefined) this.invalidEntries.push(entry);
      else this.configured.push(cidr);
    }
  }

  /** Why this address can never be banned, or undefined. Read fresh every call. */
  protects(ip: ParsedIp): string | undefined {
    for (const cidr of this.configured) if (cidrContains(cidr, ip)) return 'it is on the auto_ban.allow list (' + cidr.text + ')';
    const ssh = sshClientAddress(this.sources.env ?? process.env);
    if (ssh !== undefined && sameHost(ssh, ip)) return 'it is the SSH client this daemon was started from';
    let devices: readonly string[] = [];
    try {
      devices = this.sources.deviceAddresses?.() ?? [];
    } catch {
      devices = [];
    }
    for (const text of devices) {
      const device = parseIp(text);
      if (device !== undefined && sameHost(device, ip)) return 'a paired device last connected from it';
    }
    if (!this.sources.config.ban_private && isPrivateIp(ip)) return 'it is a private, loopback or link-local address (set auto_ban.ban_private to allow it)';
    return undefined;
  }
}

/** One host, whichever way it is written: ::ffff:192.0.2.1 is 192.0.2.1. */
function sameHost(a: ParsedIp, b: ParsedIp): boolean {
  return (mappedV4(a) ?? a).text === (mappedV4(b) ?? b).text;
}

export type BanTarget = { ok: true; ip: ParsedIp } | { ok: false; reason: string };

/** The one gate every ban goes through, at proposal and again at apply time. */
export function checkBanTarget(text: string, allow: BanAllowList): BanTarget {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, reason: 'Give one IP address to ban.' };
  const trimmed = text.trim();
  if (trimmed.includes('/')) return { ok: false, reason: 'A ban is for one address: CIDR ranges are not accepted.' };
  const ip = parseIp(trimmed);
  if (ip === undefined) return { ok: false, reason: '"' + trimmed.slice(0, 64) + '" is not an IPv4 or IPv6 address (hostnames are not accepted).' };
  if (isSpecialIp(ip)) return { ok: false, reason: ip.text + ' is an unspecified, broadcast or multicast address.' };
  const protectedBy = allow.protects(ip);
  if (protectedBy !== undefined) return { ok: false, reason: ip.text + ' can never be banned: ' + protectedBy + '.' };
  return { ok: true, ip };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function safeText(ip: ParsedIp): string {
  if (!SAFE_IP_TEXT.test(ip.text)) throw new Error('refusing an address that is not canonical');
  return ip.text;
}

function nftSet(ip: ParsedIp): string {
  return ip.family === 4 ? 'banned' : 'banned6';
}

export function windowsRuleName(ip: ParsedIp): string {
  return WINDOWS_RULE_PREFIX + safeText(ip).split(':').join('-').split('.').join('-');
}

/** Run once before the first ban: creates what the ban commands add to. Idempotent. */
export function setupCommands(backend: BanBackend, pfRulesFile?: string): BanCommand[] {
  if (backend === 'nftables') {
    const t = ['inet', NFT_TABLE];
    return [
      { file: 'nft', args: ['add', 'table', ...t] },
      { file: 'nft', args: ['add', 'set', ...t, 'banned', '{', 'type', 'ipv4_addr', ';', 'flags', 'timeout', ';', '}'] },
      { file: 'nft', args: ['add', 'set', ...t, 'banned6', '{', 'type', 'ipv6_addr', ';', 'flags', 'timeout', ';', '}'] },
      { file: 'nft', args: ['add', 'chain', ...t, 'input', '{', 'type', 'filter', 'hook', 'input', 'priority', '0', ';', 'policy', 'accept', ';', '}'] },
      { file: 'nft', args: ['flush', 'chain', ...t, 'input'] },
      { file: 'nft', args: ['add', 'rule', ...t, 'input', 'ip', 'saddr', '@banned', 'drop'] },
      { file: 'nft', args: ['add', 'rule', ...t, 'input', 'ip6', 'saddr', '@banned6', 'drop'] },
    ];
  }
  if (backend === 'pf' && pfRulesFile !== undefined) return [{ file: 'pfctl', args: ['-a', PF_ANCHOR, '-f', pfRulesFile] }];
  return [];
}

export const PF_ANCHOR_RULES = ['table <banned> persist', 'block drop in quick from <banned> to any', ''].join(String.fromCharCode(10));

export function banCommand(backend: BanBackend, ip: ParsedIp, hours: number): BanCommand {
  const text = safeText(ip);
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw new RangeError('hours must be 1-720');
  switch (backend) {
    case 'nftables':
      return { file: 'nft', args: ['add', 'element', 'inet', NFT_TABLE, nftSet(ip), '{', text, 'timeout', hours + 'h', '}'] };
    case 'ufw':
      return { file: 'ufw', args: ['insert', '1', 'deny', 'from', text, 'comment', UFW_COMMENT] };
    case 'pf':
      return { file: 'pfctl', args: ['-a', PF_ANCHOR, '-t', 'banned', '-T', 'add', text] };
    case 'windows':
      return {
        file: 'powershell.exe',
        args: powershellArgs(
          "New-NetFirewallRule -Name '" + windowsRuleName(ip) + "' -DisplayName '" + windowsRuleName(ip) + "' -Direction Inbound -Action Block -RemoteAddress '" + text + "' | Out-Null",
        ),
      };
  }
}

export function unbanCommand(backend: BanBackend, ip: ParsedIp): BanCommand {
  const text = safeText(ip);
  switch (backend) {
    case 'nftables':
      return { file: 'nft', args: ['delete', 'element', 'inet', NFT_TABLE, nftSet(ip), '{', text, '}'] };
    case 'ufw':
      return { file: 'ufw', args: ['delete', 'deny', 'from', text, 'comment', UFW_COMMENT] };
    case 'pf':
      return { file: 'pfctl', args: ['-a', PF_ANCHOR, '-t', 'banned', '-T', 'delete', text] };
    case 'windows':
      return { file: 'powershell.exe', args: powershellArgs("Remove-NetFirewallRule -Name '" + windowsRuleName(ip) + "'") };
  }
}

/** A command as one line, for the approval card and the audit log. */
export function displayCommand(command: BanCommand): string {
  if (command.file === 'powershell.exe') return 'powershell: ' + (command.args[command.args.length - 1] ?? '');
  return [command.file, ...command.args].join(' ');
}

// ---------------------------------------------------------------------------
// The ban list
// ---------------------------------------------------------------------------

export function bansPath(stateDir: string): string {
  return path.join(stateDir, BANS_FILENAME);
}

const BACKENDS: readonly BanBackend[] = ['nftables', 'ufw', 'pf', 'windows'];

export function readBans(stateDir: string): BanRecord[] {
  try {
    const file = bansPath(stateDir);
    const stats = fs.statSync(file);
    if (!stats.isFile() || stats.size > MAX_BANS_BYTES) return [];
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: number; bans?: unknown };
    if (raw.version !== 1 || !Array.isArray(raw.bans)) return [];
    return raw.bans.filter((entry): entry is BanRecord => {
      if (typeof entry !== 'object' || entry === null) return false;
      const b = entry as Partial<BanRecord>;
      return (
        typeof b.ip === 'string' &&
        parseIp(b.ip)?.text === b.ip &&
        BACKENDS.includes(b.backend as BanBackend) &&
        typeof b.bannedAt === 'number' &&
        typeof b.expiresAt === 'number' &&
        typeof b.reason === 'string' &&
        (b.by === 'approval' || b.by === 'auto' || b.by === 'cli')
      );
    });
  } catch {
    return [];
  }
}

export function writeBans(stateDir: string, bans: readonly BanRecord[]): void {
  writeFileAtomic(bansPath(stateDir), JSON.stringify({ version: 1, bans: bans.slice(-MAX_BANS) }, null, 2));
}

// ---------------------------------------------------------------------------
// The manager
// ---------------------------------------------------------------------------

export interface BanManagerDeps {
  stateDir: string;
  /** Where the audit log lives (the workspace's .vigyl). */
  auditDir: string;
  config: AutoBanConfig;
  allow: BanAllowList;
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
  now?: () => number;
}

export type BanOutcome = { ok: true; record: BanRecord; command: string } | { ok: false; reason: string };

export interface BanProposal {
  ip: string;
  backend: BanBackend;
  hours: number;
  command: string;
  description: string;
}

export class BanManager {
  private readonly deps: BanManagerDeps;
  private backend: BanBackend | undefined;
  private setUp = false;

  constructor(deps: BanManagerDeps) {
    this.deps = deps;
  }

  private get runner(): CommandRunner {
    return this.deps.runner ?? defaultRunner;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  get hours(): number {
    return this.deps.config.duration_hours;
  }

  /** The backend: configured, else by platform (ufw on Linux only when it is active). */
  async resolveBackend(): Promise<BanBackend | undefined> {
    if (this.backend !== undefined) return this.backend;
    const configured = this.deps.config.backend;
    const platform = this.deps.platform ?? process.platform;
    if (configured !== 'auto') this.backend = configured;
    else if (platform === 'darwin') this.backend = 'pf';
    else if (platform === 'win32') this.backend = 'windows';
    else if (platform === 'linux') {
      const ufw = await this.runner('ufw', ['status'], { timeoutMs: COMMAND_TIMEOUT_MS, maxBytes: 64 * 1024 });
      this.backend = ufw.kind === 'ok' && ufw.stdout.includes('Status: active') ? 'ufw' : 'nftables';
    }
    return this.backend;
  }

  /** What a ban of this address would run, after every check, or why not. Runs nothing. */
  async propose(text: string, reason: string): Promise<{ ok: true; proposal: BanProposal } | { ok: false; reason: string }> {
    const target = checkBanTarget(text, this.deps.allow);
    if (!target.ok) {
      this.audit(text.slice(0, 64), 'denied', { step: 'refused', reason: target.reason.slice(0, 200) });
      return target;
    }
    const backend = await this.resolveBackend();
    if (backend === undefined) return { ok: false, reason: 'Bans are not available on this OS.' };
    const command = displayCommand(banCommand(backend, target.ip, this.hours));
    return {
      ok: true,
      proposal: {
        ip: target.ip.text,
        backend,
        hours: this.hours,
        command,
        description: 'Block ' + target.ip.text + ' for ' + this.hours + 'h (' + reason.slice(0, 200) + ').',
      },
    };
  }

  private async run(command: BanCommand): Promise<boolean> {
    const outcome = await this.runner(command.file, command.args, { timeoutMs: COMMAND_TIMEOUT_MS, maxBytes: COMMAND_MAX_BYTES });
    return outcome.kind === 'ok';
  }

  private async ensureSetUp(backend: BanBackend): Promise<boolean> {
    if (this.setUp) return true;
    let pfFile: string | undefined;
    if (backend === 'pf') {
      pfFile = path.join(this.deps.stateDir, 'pf-vigyl.conf');
      writeFileAtomic(pfFile, PF_ANCHOR_RULES);
    }
    for (const command of setupCommands(backend, pfFile)) {
      if (!(await this.run(command))) return false;
    }
    this.setUp = true;
    return true;
  }

  /**
   * Ban one address now. The allow-list is checked AGAIN here: the proposal
   * may be an hour old, and the owner's phone may have connected from that
   * address since.
   */
  async apply(text: string, reason: string, by: BanRecord['by']): Promise<BanOutcome> {
    const target = checkBanTarget(text, this.deps.allow);
    if (!target.ok) {
      this.audit(text.slice(0, 64), 'denied', { step: 'refused', by, reason: target.reason.slice(0, 200) });
      return target;
    }
    const backend = await this.resolveBackend();
    if (backend === undefined) return { ok: false, reason: 'Bans are not available on this OS.' };
    const bans = readBans(this.deps.stateDir);
    const now = this.now();
    const existing = bans.find((ban) => ban.ip === target.ip.text && ban.expiresAt > now);
    if (existing !== undefined) return { ok: true, record: existing, command: displayCommand(banCommand(existing.backend, target.ip, this.hours)) };
    if (!(await this.ensureSetUp(backend))) {
      this.audit(target.ip.text, 'failure', { step: 'applied', by, backend, error: 'firewall setup failed' });
      return { ok: false, reason: 'The ' + backend + ' setup failed (is the daemon running as root?).' };
    }
    const command = banCommand(backend, target.ip, this.hours);
    if (!(await this.run(command))) {
      this.audit(target.ip.text, 'failure', { step: 'applied', by, backend });
      return { ok: false, reason: displayCommand(command) + ' failed (is the daemon running as root?).' };
    }
    const record: BanRecord = { ip: target.ip.text, backend, bannedAt: now, expiresAt: now + this.hours * HOUR_MS, reason: reason.slice(0, 300), by };
    writeBans(this.deps.stateDir, [...bans.filter((ban) => ban.ip !== record.ip), record]);
    this.audit(record.ip, 'success', { step: 'applied', by, backend, hours: this.hours, expiresAt: new Date(record.expiresAt).toISOString() });
    return { ok: true, record, command: displayCommand(command) };
  }

  /** Lift a ban (the CLI, on this machine). */
  async remove(text: string, by: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const ip = parseIp(text.trim());
    if (ip === undefined) return { ok: false, reason: 'Give the banned IP address.' };
    const bans = readBans(this.deps.stateDir);
    const record = bans.find((ban) => ban.ip === ip.text);
    if (record === undefined) return { ok: false, reason: ip.text + ' is not on the ban list.' };
    if (!(await this.run(unbanCommand(record.backend, ip)))) {
      this.audit(ip.text, 'failure', { step: 'removed', by, backend: record.backend });
      return { ok: false, reason: displayCommand(unbanCommand(record.backend, ip)) + ' failed (is it running as root?).' };
    }
    writeBans(this.deps.stateDir, bans.filter((ban) => ban.ip !== ip.text));
    this.audit(ip.text, 'success', { step: 'removed', by, backend: record.backend });
    return { ok: true };
  }

  list(): BanRecord[] {
    return readBans(this.deps.stateDir).sort((a, b) => a.expiresAt - b.expiresAt);
  }

  /**
   * Expire bans whose time is up. nftables drops the element itself (its
   * timeout); ufw, pf and Windows rules are deleted here. A failed delete is
   * kept and tried again on the next sweep.
   */
  async sweep(): Promise<string[]> {
    const now = this.now();
    const bans = readBans(this.deps.stateDir);
    const expired = bans.filter((ban) => ban.expiresAt <= now);
    if (expired.length === 0) return [];
    const lifted = new Set<string>();
    for (const ban of expired) {
      const ip = parseIp(ban.ip);
      if (ip === undefined) continue;
      if (ban.backend !== 'nftables' && !(await this.run(unbanCommand(ban.backend, ip)))) continue;
      lifted.add(ban.ip);
      this.audit(ban.ip, 'success', { step: 'expired', backend: ban.backend });
    }
    if (lifted.size > 0) writeBans(this.deps.stateDir, bans.filter((ban) => !lifted.has(ban.ip)));
    return [...lifted];
  }

  /**
   * auto_ban.enabled: ban without asking ONLY when the failures in the
   * auto-ban window reach its threshold. Returns undefined when it does not
   * apply (off, or below the threshold), so the caller proposes instead.
   */
  async maybeAutoBan(ip: string, failuresInAutoWindow: number, reason: string): Promise<BanOutcome | undefined> {
    const config = this.deps.config;
    if (!config.enabled) return undefined;
    if (failuresInAutoWindow < config.threshold.failures) return undefined;
    return this.apply(ip, reason + ' (automatic: ' + failuresInAutoWindow + ' failures in ' + config.threshold.window_minutes + ' min)', 'auto');
  }

  private audit(target: string, outcome: 'success' | 'failure' | 'denied', detail: Record<string, unknown>): void {
    audit(this.deps.auditDir, { type: 'ip_ban', actor: String(detail.by ?? 'system'), target, outcome, detail });
  }
}
