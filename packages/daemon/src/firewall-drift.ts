/**
 * Firewall rule drift (part 2, feature 99).
 *
 * The rules are read with one fixed command per OS (argument arrays, execFile,
 * no shell) and compared with the snapshot the operator approved:
 *
 *   Linux    nft list ruleset
 *   macOS    pfctl -sr
 *   Windows  Get-NetFirewallRule (name, direction, action, enabled, profile)
 *
 * Before comparing, what changes on its own is taken out: packet and byte
 * counters, rule handles, the elements of every set (fail2ban and Vigyl's own
 * bans add and remove those all day), Vigyl's own nftables table, ufw rules
 * Vigyl added (comment vigyl-ban) and Windows rules named vigyl-ban-*.
 *
 * A change gives one alert per distinct ruleset: the same drift is not
 * reported again on every check. Approving the current rules as the new
 * snapshot is an approval in the app (security-trust.ts), or `vigyl drift
 * baseline firewall` on the machine.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { COMMAND_MAX_BYTES, COMMAND_TIMEOUT_MS, parseCsv, powershellArgs, splitLines } from './host-stats';
import { writeFileAtomic } from './incidents';
import { defaultRunner, type CommandRunner } from './log-analyzer';

export const FIREWALL_BASELINE_FILENAME = 'firewall-baseline.json';
const MAX_BASELINE_BYTES = 4 * 1024 * 1024;
const MAX_LINES = 20_000;
const TAB = String.fromCharCode(9);
const WS = new RegExp('[ ' + TAB + ']+', 'g');

export const WINDOWS_FIREWALL_SCRIPT =
  "Get-NetFirewallRule | Where-Object { $_.Name -notlike 'vigyl-ban-*' } | Sort-Object Name | Select-Object Name,DisplayName,Enabled,Direction,Action,Profile | ConvertTo-Csv -NoTypeInformation";

export function firewallCommand(platform: NodeJS.Platform): { file: string; args: string[] } | undefined {
  if (platform === 'linux') return { file: 'nft', args: ['list', 'ruleset'] };
  if (platform === 'darwin') return { file: 'pfctl', args: ['-sr'] };
  if (platform === 'win32') return { file: 'powershell.exe', args: powershellArgs(WINDOWS_FIREWALL_SCRIPT) };
  return undefined;
}

const COUNTER = new RegExp('counter packets [0-9]+ bytes [0-9]+', 'g');
const HANDLE = new RegExp(' # handle [0-9]+', 'g');

/** nft list ruleset, without counters, handles, set elements, Vigyl's table and Vigyl's ufw rules. */
export function normalizeNft(stdout: string): string[] {
  const out: string[] = [];
  let skipDepth = 0;
  let inElements = false;
  for (const raw of splitLines(stdout)) {
    const line = raw.replace(WS, ' ').trim();
    const opens = (line.match(new RegExp('[{]', 'g')) ?? []).length;
    const closes = (line.match(new RegExp('[}]', 'g')) ?? []).length;
    if (skipDepth > 0) {
      skipDepth += opens - closes;
      continue;
    }
    if (line.startsWith('table inet vigyl ')) {
      skipDepth = opens - closes;
      continue;
    }
    if (inElements) {
      if (line.includes('}')) inElements = false;
      continue;
    }
    if (line.startsWith('elements = {')) {
      if (!line.includes('}')) inElements = true;
      continue;
    }
    if (line.includes('vigyl-ban')) continue;
    out.push(line.replace(COUNTER, 'counter').replace(HANDLE, ''));
  }
  return out.slice(0, MAX_LINES);
}

/** pfctl -sr: one rule per line, spacing normalised. */
export function normalizePf(stdout: string): string[] {
  return splitLines(stdout)
    .map((line) => line.replace(WS, ' ').trim())
    .filter((line) => line !== '' && !line.startsWith('No ALTQ') && !line.startsWith('ALTQ'))
    .slice(0, MAX_LINES);
}

/** The Windows CSV, one rule per line, Vigyl's own ban rules left out. */
export function normalizeWindowsRules(stdout: string): string[] {
  return parseCsv(stdout)
    .filter((row) => !(row.Name ?? '').startsWith('vigyl-ban-'))
    .map((row) => [row.Name, row.DisplayName, row.Enabled, row.Direction, row.Action, row.Profile].map((cell) => cell ?? '').join(' | '))
    .slice(0, MAX_LINES);
}

export function normalizeFirewall(platform: NodeJS.Platform, stdout: string): string[] {
  if (platform === 'linux') return normalizeNft(stdout);
  if (platform === 'darwin') return normalizePf(stdout);
  return normalizeWindowsRules(stdout);
}

export interface FirewallSnapshot {
  version: 1;
  approvedAt: number;
  platform: string;
  hash: string;
  lines: string[];
}

export function hashLines(lines: readonly string[]): string {
  return createHash('sha256').update(lines.join(String.fromCharCode(10))).digest('hex');
}

export function snapshotFrom(platform: string, lines: readonly string[], now: number = Date.now()): FirewallSnapshot {
  return { version: 1, approvedAt: now, platform, hash: hashLines(lines), lines: [...lines] };
}

export function firewallBaselinePath(stateDir: string): string {
  return path.join(stateDir, FIREWALL_BASELINE_FILENAME);
}

export function writeFirewallBaseline(stateDir: string, snapshot: FirewallSnapshot): string {
  const file = firewallBaselinePath(stateDir);
  writeFileAtomic(file, JSON.stringify(snapshot, null, 2));
  return file;
}

export function readFirewallBaseline(stateDir: string): FirewallSnapshot | undefined {
  try {
    const file = firewallBaselinePath(stateDir);
    const stats = fs.statSync(file);
    if (!stats.isFile() || stats.size > MAX_BASELINE_BYTES) return undefined;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<FirewallSnapshot>;
    if (raw.version !== 1 || !Array.isArray(raw.lines) || !raw.lines.every((line) => typeof line === 'string')) return undefined;
    // The hash is recomputed: a hand-edited file cannot claim a hash its lines do not have.
    return { version: 1, approvedAt: typeof raw.approvedAt === 'number' ? raw.approvedAt : 0, platform: String(raw.platform ?? ''), hash: hashLines(raw.lines), lines: raw.lines };
  } catch {
    return undefined;
  }
}

export interface FirewallDiff {
  added: string[];
  removed: string[];
}

/** Lines in one and not the other (as multisets: a duplicated rule counts). */
export function diffRules(baseline: readonly string[], current: readonly string[]): FirewallDiff {
  const count = new Map<string, number>();
  for (const line of baseline) count.set(line, (count.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of current) {
    const left = count.get(line) ?? 0;
    if (left > 0) count.set(line, left - 1);
    else added.push(line);
  }
  const removed: string[] = [];
  for (const [line, left] of count) for (let i = 0; i < left; i += 1) removed.push(line);
  return { added, removed };
}

export type FirewallRead = { ok: true; lines: string[] } | { ok: false; reason: string };

export async function readFirewall(platform: NodeJS.Platform, runner: CommandRunner = defaultRunner): Promise<FirewallRead> {
  const command = firewallCommand(platform);
  if (command === undefined) return { ok: false, reason: 'not available on this OS' };
  const outcome = await runner(command.file, command.args, { timeoutMs: COMMAND_TIMEOUT_MS, maxBytes: COMMAND_MAX_BYTES });
  if (outcome.kind === 'missing') return { ok: false, reason: command.file + ' is not installed' };
  if (outcome.kind === 'failed') return { ok: false, reason: command.file + ' failed (reading firewall rules usually needs root)' };
  return { ok: true, lines: normalizeFirewall(platform, outcome.stdout) };
}

/** One alert per distinct drifted ruleset; back in line with the snapshot forgets it. */
export class FirewallDriftTracker {
  private lastAlerted: string | undefined;

  check(baseline: FirewallSnapshot, current: readonly string[]): FirewallDiff | undefined {
    const hash = hashLines(current);
    if (hash === baseline.hash) {
      this.lastAlerted = undefined;
      return undefined;
    }
    if (hash === this.lastAlerted) return undefined;
    this.lastAlerted = hash;
    return diffRules(baseline.lines, current);
  }

  reset(): void {
    this.lastAlerted = undefined;
  }
}

export function formatFirewallDiff(diff: FirewallDiff, max = 10): string {
  const lines: string[] = ['Firewall rules changed since the approved snapshot.'];
  for (const line of diff.added.slice(0, max)) lines.push('+ ' + line.slice(0, 200));
  for (const line of diff.removed.slice(0, max)) lines.push('- ' + line.slice(0, 200));
  const more = Math.max(0, diff.added.length - max) + Math.max(0, diff.removed.length - max);
  if (more > 0) lines.push('... and ' + more + ' more.');
  return lines.join(String.fromCharCode(10));
}
