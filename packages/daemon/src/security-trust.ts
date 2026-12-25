/**
 * Part 2 "Security and trust" (features 97-100) wired together: the login
 * watcher, bans, port and firewall drift and config drift, their timers,
 * their chat commands and their one approval store.
 *
 * Every action here is DESTRUCTIVE as far as approvals go (a ban, a restore,
 * a new baseline that silences a security check), so approvalRisk is
 * 'destructive' for all of them: a chat can only deny, the app approves
 * (docs/APPROVALS.md). On top of that only an admin or the owner may claim
 * one (deps.isAdmin), so a junior's own app device cannot approve a ban it
 * asked for. The approval runs exactly the subject that was shown.
 *
 *   /bans                        the ban list (read-only)
 *   /ban <ip>                    propose a ban
 *   /drift                       check ports, firewall and config files now (read-only)
 *   /drift restore <id>          propose writing the git version back
 *   /drift approve ports         propose the current listeners as the baseline
 *   /drift approve firewall      propose the current firewall rules as the snapshot
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { audit } from './audit-log';
import { BanAllowList, BanManager, type BanProposal } from './auto-ban';
import { ConfigDrift, formatDriftCheck, type DriftCheck, type DriftCheckpointInput } from './config-drift';
import type { ApprovalRequiredResult, CommandResult } from './daemon';
import {
  FirewallDriftTracker,
  formatFirewallDiff,
  readFirewall,
  readFirewallBaseline,
  snapshotFrom,
  writeFirewallBaseline,
  type FirewallSnapshot,
} from './firewall-drift';
import { ApprovalStore, type ApprovalDelegate, type ApprovalOwner, type ApproverCheck, type PendingApproval } from './hitl';
import { writeFileAtomic } from './incidents';
import { parseIp } from './ip-address';
import { logger } from './logger';
import type { CommandRunner } from './log-analyzer';
import { formatLoginFinding, LoginWatcher, type BruteForceFinding, type LoginFinding } from './login-watch';
import {
  baselineFrom,
  formatListenerChange,
  listListeners,
  PortDriftTracker,
  readPortsBaseline,
  writePortsBaseline,
  type Listener,
  type PortsBaseline,
} from './ports';
import {
  AutoBanConfigSchema,
  DriftConfigSchema,
  LoginWatchConfigSchema,
  type AutoBanConfig,
  type DriftConfig,
  type LoginWatchConfig,
} from './security-trust-config';

const NL = String.fromCharCode(10);
const DEVICE_ADDRESSES_FILENAME = 'device-addresses.json';
const MAX_DEVICE_ADDRESSES = 50;
const DEVICE_ADDRESS_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_MS = 5 * 60 * 1000;

export type SecurityAction =
  | { kind: 'ban'; ip: string; reason: string; command: string }
  | { kind: 'restore'; id: string; live: string; gitSha256: string }
  | { kind: 'ports_baseline'; baseline: PortsBaseline }
  | { kind: 'firewall_baseline'; snapshot: FirewallSnapshot };

export type SecurityRequest =
  | { kind: 'bans' }
  | { kind: 'ban'; ip: string }
  | { kind: 'drift' }
  | { kind: 'drift_restore'; id: string }
  | { kind: 'drift_approve'; what: 'ports' | 'firewall' }
  | { kind: 'usage'; message: string };

const WS = new RegExp('[ ' + String.fromCharCode(9) + ']+');

/** "/bans", "/ban <ip>", "/drift ..."; undefined for anything else. */
export function parseSecurityCommand(text: string): SecurityRequest | undefined {
  const words = text.trim().split(WS);
  const head = (words[0] ?? '').toLowerCase().split('@')[0];
  if (head === '/bans') return { kind: 'bans' };
  if (head === '/ban') {
    if (words.length !== 2) return { kind: 'usage', message: 'Usage: /ban <ip address>. It asks for approval in the Vigyl app.' };
    return { kind: 'ban', ip: words[1]! };
  }
  if (head !== '/drift') return undefined;
  const sub = (words[1] ?? '').toLowerCase();
  if (sub === '') return { kind: 'drift' };
  if (sub === 'restore' && words.length === 3) return { kind: 'drift_restore', id: words[2]! };
  if (sub === 'approve' && words.length === 3 && (words[2] === 'ports' || words[2] === 'firewall')) return { kind: 'drift_approve', what: words[2] };
  return { kind: 'usage', message: 'Usage: /drift, /drift restore <id> or /drift approve ports|firewall.' };
}

export interface SecurityNotice {
  title: string;
  text: string;
  level: 'info' | 'warning' | 'error' | 'critical';
  source: 'log' | 'health';
}

export interface SecurityTrustDeps {
  /** The workspace's .vigyl: state files and the audit log. */
  stateDir: string;
  workspaceRoot: string;
  analyzePaths: readonly string[];
  config: {
    login_watch?: LoginWatchConfig | undefined;
    auto_ban?: AutoBanConfig | undefined;
    drift?: DriftConfig | undefined;
  };
  timeoutSeconds: number;
  /** Who may claim one of these approvals: an admin or the owner. */
  isAdmin: ApproverCheck;
  /** The owner's paired app devices, added as delegates. */
  appApprovers: () => readonly ApprovalDelegate[];
  /** The address each paired device last connected from. */
  deviceAddresses?: () => readonly string[];
  /** Feature 157 follow-up: a checkpoint before a config restore writes (config-drift.ts). */
  checkpoint?: (input: DriftCheckpointInput) => string;
  /** An alert for the app and the chats. */
  notify: (notice: SecurityNotice) => void;
  /** An alert with an approval (daemon.emitProposal). */
  propose: (title: string, text: string, approval: ApprovalRequiredResult) => void;
  platform?: NodeJS.Platform;
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

function text(description: string, body: string, isError = false): CommandResult {
  return { status: 'tool_result', tool: 'security', description, text: body, isError };
}

export class SecurityTrust {
  readonly approvals: ApprovalStore<SecurityAction>;
  readonly bans: BanManager;
  readonly configDrift: ConfigDrift;
  private readonly login: LoginWatcher | undefined;
  private readonly loginConfig: LoginWatchConfig;
  private readonly banConfig: AutoBanConfig;
  private readonly driftConfig: DriftConfig;
  private readonly portTracker = new PortDriftTracker();
  private readonly firewallTracker = new FirewallDriftTracker();
  /** When an address was last auto-banned or tried, so one attack is one try per window. */
  private readonly autoTried = new Map<string, number>();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly deps: SecurityTrustDeps;
  private readonly busy = new Set<string>();

  constructor(deps: SecurityTrustDeps) {
    this.deps = deps;
    this.loginConfig = deps.config.login_watch ?? LoginWatchConfigSchema.parse({});
    this.banConfig = deps.config.auto_ban ?? AutoBanConfigSchema.parse({});
    this.driftConfig = deps.config.drift ?? DriftConfigSchema.parse({});
    this.approvals = new ApprovalStore<SecurityAction>(deps.timeoutSeconds, (subject) => describeAction(subject));
    const allow = new BanAllowList({
      config: this.banConfig,
      ...(deps.env === undefined ? {} : { env: deps.env }),
      deviceAddresses: () => this.knownDeviceAddresses(),
    });
    for (const entry of allow.invalidEntries) logger.warn('auto_ban.allow entry ignored: not an address or CIDR range', { entry: entry.slice(0, 64) });
    this.bans = new BanManager({
      stateDir: deps.stateDir,
      auditDir: deps.stateDir,
      config: this.banConfig,
      allow,
      ...(deps.platform === undefined ? {} : { platform: deps.platform }),
      ...(deps.runner === undefined ? {} : { runner: deps.runner }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
    });
    this.configDrift = new ConfigDrift({
      stateDir: deps.stateDir,
      paths: { workspaceRoot: deps.workspaceRoot, analyzePaths: deps.analyzePaths },
      ...(deps.runner === undefined ? {} : { runner: deps.runner }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.checkpoint === undefined ? {} : { checkpoint: deps.checkpoint }),
    });
    if (this.loginConfig.enabled) {
      this.login = new LoginWatcher({
        stateDir: deps.stateDir,
        config: this.loginConfig,
        extraWindowMinutes: this.banConfig.threshold.window_minutes,
        ...(deps.platform === undefined ? {} : { platform: deps.platform }),
        ...(deps.runner === undefined ? {} : { runner: deps.runner }),
        ...(deps.now === undefined ? {} : { now: deps.now }),
      });
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  // -------------------------------------------------------------------------
  // Timers
  // -------------------------------------------------------------------------

  start(): void {
    if (this.timers.length > 0) return;
    const every = (ms: number, job: string, run: () => Promise<unknown>): void => {
      const timer = setInterval(() => {
        // One run of a job at a time: a slow firewall read does not pile up.
        if (this.busy.has(job)) return;
        this.busy.add(job);
        void run()
          .catch((err: unknown) => logger.warn('Security check failed', { job, reason: err instanceof Error ? err.message : String(err) }))
          .finally(() => this.busy.delete(job));
      }, ms);
      // Background checks: nothing waits on them, so they must not keep the process alive.
      timer.unref?.();
      this.timers.push(timer);
    };
    if (this.login !== undefined) every(this.loginConfig.interval_seconds * 1000, 'login', () => this.checkLogins());
    if (this.driftConfig.ports.enabled) every(this.driftConfig.ports.interval_seconds * 1000, 'ports', () => this.checkPorts());
    if (this.driftConfig.firewall.enabled) every(this.driftConfig.firewall.interval_seconds * 1000, 'firewall', () => this.checkFirewall());
    if (this.driftConfig.config.enabled) every(this.driftConfig.config.interval_seconds * 1000, 'config', () => this.checkConfigFiles());
    every(SWEEP_MS, 'sweep', () => this.sweepBans());
  }

  stop(): void {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
  }

  // -------------------------------------------------------------------------
  // Device addresses (the allow-list's "paired devices' last connections")
  // -------------------------------------------------------------------------

  private deviceFile(): string {
    return path.join(this.deps.stateDir, DEVICE_ADDRESSES_FILENAME);
  }

  /**
   * What the WebSocket server reports now, merged into a small file so a
   * restart does not forget the phone's address before it reconnects.
   */
  knownDeviceAddresses(): string[] {
    let live: readonly string[] = [];
    try {
      live = this.deps.deviceAddresses?.() ?? [];
    } catch {
      live = [];
    }
    const now = this.now();
    let stored: Array<{ ip: string; at: number }> = [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.deviceFile(), 'utf8')) as { addresses?: unknown };
      if (Array.isArray(raw.addresses)) {
        stored = raw.addresses.filter(
          (entry): entry is { ip: string; at: number } =>
            typeof entry === 'object' && entry !== null && typeof (entry as { ip?: unknown }).ip === 'string' && typeof (entry as { at?: unknown }).at === 'number',
        );
      }
    } catch {
      stored = [];
    }
    const merged = new Map<string, number>();
    for (const entry of stored) if (now - entry.at < DEVICE_ADDRESS_DAYS * DAY_MS && parseIp(entry.ip) !== undefined) merged.set(entry.ip, entry.at);
    let changed = false;
    for (const address of live) {
      const ip = parseIp(address);
      if (ip === undefined) continue;
      if (!merged.has(ip.text) || now - (merged.get(ip.text) ?? 0) > 60 * 60 * 1000) changed = true;
      merged.set(ip.text, now);
    }
    const list = [...merged.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_DEVICE_ADDRESSES);
    if (changed) {
      try {
        writeFileAtomic(this.deviceFile(), JSON.stringify({ version: 1, addresses: list.map(([ip, at]) => ({ ip, at })) }));
      } catch {
        // The live list still protects them for this run.
      }
    }
    return list.map(([ip]) => ip);
  }

  // -------------------------------------------------------------------------
  // Approvals
  // -------------------------------------------------------------------------

  private requestApproval(
    subject: SecurityAction,
    command: string,
    description: string,
    reasons: string[],
    owner: ApprovalOwner | undefined,
    delegates: readonly ApprovalDelegate[] = [],
  ): ApprovalRequiredResult {
    const approvers = [...delegates, ...this.deps.appApprovers()];
    const approval = this.approvals.create(subject, reasons, owner, approvers, this.deps.isAdmin);
    audit(this.deps.stateDir, {
      type: 'approval_requested',
      actor: owner === undefined ? 'system' : String(owner),
      target: command.slice(0, 200),
      outcome: 'pending',
      detail: { kind: subject.kind, reasons: reasons.slice(0, 4) },
    });
    return {
      status: 'approval_required',
      approvalId: approval.id,
      command,
      description,
      isDestructive: true,
      expiresAt: approval.expiresAt,
      reasons,
    };
  }

  /** Every one of these is approved in the app only. */
  peek(id: string): PendingApproval<SecurityAction> | undefined {
    return this.approvals.peek(id);
  }

  deny(id: string, owner: ApprovalOwner | undefined): boolean {
    return this.approvals.deny(id, owner);
  }

  /**
   * Run an approved action. Undefined when the id is not one of ours, so the
   * daemon tries its other stores; a refused claim is reported.
   */
  async approve(id: string, owner: ApprovalOwner | undefined): Promise<CommandResult | undefined> {
    if (this.approvals.peek(id) === undefined) return undefined;
    const claim = this.approvals.claim(id, owner);
    if (!claim.ok) {
      return {
        status: 'rejected',
        reason: claim.failure === 'expired' ? 'That approval expired.' : 'Only an admin or the owner may approve this, in the Vigyl app.',
      };
    }
    const by = owner === undefined ? 'system' : String(owner);
    const subject = claim.approval.subject;
    audit(this.deps.stateDir, { type: 'approval_granted', actor: by, target: describeAction(subject).slice(0, 200), outcome: 'success', detail: { kind: subject.kind } });
    switch (subject.kind) {
      case 'ban': {
        const outcome = await this.bans.apply(subject.ip, subject.reason, 'approval');
        if (!outcome.ok) return text('Ban', 'Not banned: ' + outcome.reason, true);
        return text('Ban', 'Banned ' + outcome.record.ip + ' until ' + iso(outcome.record.expiresAt) + ' (' + outcome.command + '). Lift it early with: vigyl bans remove ' + outcome.record.ip);
      }
      case 'restore': {
        const outcome = await this.configDrift.restore(subject.id, subject.gitSha256, subject.live, by);
        audit(this.deps.stateDir, { type: 'drift', actor: by, target: subject.live.slice(0, 200), outcome: outcome.ok ? 'success' : 'failure', detail: { kind: 'config', step: 'restored', id: subject.id } });
        if (!outcome.ok) return text('Config restore', 'Not restored: ' + outcome.reason, true);
        return text('Config restore', 'Restored ' + outcome.file + ' from git. The previous file is backed up at ' + outcome.backup + '.' +
          (outcome.checkpoint === undefined ? '' : ' Checkpoint ' + outcome.checkpoint + ' was taken first (/undo ' + outcome.checkpoint + ').'));
      }
      case 'ports_baseline': {
        writePortsBaseline(this.deps.stateDir, subject.baseline);
        this.portTracker.reset();
        audit(this.deps.stateDir, { type: 'drift', actor: by, target: 'ports baseline', outcome: 'success', detail: { kind: 'ports', step: 'baseline_approved', entries: subject.baseline.entries.length } });
        return text('Ports baseline', 'The ports baseline now has ' + subject.baseline.entries.length + ' listeners.');
      }
      case 'firewall_baseline': {
        writeFirewallBaseline(this.deps.stateDir, subject.snapshot);
        this.firewallTracker.reset();
        audit(this.deps.stateDir, { type: 'drift', actor: by, target: 'firewall snapshot', outcome: 'success', detail: { kind: 'firewall', step: 'baseline_approved', rules: subject.snapshot.lines.length } });
        return text('Firewall snapshot', 'The approved firewall snapshot now has ' + subject.snapshot.lines.length + ' lines.');
      }
    }
  }

  // -------------------------------------------------------------------------
  // Chat commands
  // -------------------------------------------------------------------------

  async handle(request: SecurityRequest, owner: ApprovalOwner | undefined, delegates: readonly ApprovalDelegate[] = []): Promise<CommandResult> {
    switch (request.kind) {
      case 'usage':
        return { status: 'rejected', reason: request.message };
      case 'bans':
        return text('Bans', formatBans(this.bans.list(), this.now()));
      case 'ban': {
        const proposal = await this.bans.propose(request.ip, 'asked for in a chat');
        if (!proposal.ok) return { status: 'rejected', reason: proposal.reason };
        return this.banApproval(proposal.proposal, 'asked for by ' + (owner === undefined ? 'the owner' : String(owner)), owner, delegates);
      }
      case 'drift':
        return text('Drift', await this.driftReport());
      case 'drift_restore': {
        const entry = this.configDrift.find(request.id);
        if (entry === undefined) return { status: 'rejected', reason: 'No watched file has the id ' + request.id.slice(0, 20) + ' (vigyl drift list).' };
        const check = await this.configDrift.check(entry);
        if (!check.ok) return { status: 'rejected', reason: 'Could not check ' + entry.live + ': ' + check.reason };
        if (check.diff.inSync) return text('Drift', entry.live + ' already matches git.');
        return this.requestApproval(
          { kind: 'restore', id: entry.id, live: entry.live, gitSha256: check.gitSha256 },
          'restore ' + entry.live + ' from ' + entry.ref + ':' + entry.file,
          'Write the git version of ' + entry.live + ' back (a backup is kept). ' + check.diff.removed + ' lines differ from git, ' + check.diff.added + ' are only live.',
          ['restoring overwrites a live config file: Vigyl never does that without approval', ...check.diff.lines.slice(0, 12)],
          owner,
          delegates,
        );
      }
      case 'drift_approve':
        return request.what === 'ports' ? this.proposePortsBaseline(owner, delegates) : this.proposeFirewallBaseline(owner, delegates);
    }
  }

  private banApproval(proposal: BanProposal, why: string, owner: ApprovalOwner | undefined, delegates: readonly ApprovalDelegate[] = []): ApprovalRequiredResult {
    return this.requestApproval(
      { kind: 'ban', ip: proposal.ip, reason: why, command: proposal.command },
      proposal.command,
      proposal.description,
      ['a ban can lock people out: Vigyl never bans without approval unless auto_ban.enabled', 'it expires after ' + proposal.hours + 'h; vigyl bans list shows it'],
      owner,
      delegates,
    );
  }

  private async proposePortsBaseline(owner: ApprovalOwner | undefined, delegates: readonly ApprovalDelegate[]): Promise<CommandResult> {
    const listed = await listListeners({ ...(this.deps.platform === undefined ? {} : { platform: this.deps.platform }), ...(this.deps.runner === undefined ? {} : { runner: this.deps.runner }) });
    if (!listed.ok) return { status: 'rejected', reason: 'Could not read the listeners: ' + listed.reason };
    const baseline = baselineFrom(listed.listeners, this.now());
    const current = readPortsBaseline(this.deps.stateDir);
    const summary = baselineChangeSummary(current, listed.listeners);
    return this.requestApproval(
      { kind: 'ports_baseline', baseline },
      'approve ' + baseline.entries.length + ' listeners as the ports baseline',
      'Make what listens now the approved ports baseline.',
      ['a new baseline stops alerts for these listeners', ...summary],
      owner,
      delegates,
    );
  }

  private async proposeFirewallBaseline(owner: ApprovalOwner | undefined, delegates: readonly ApprovalDelegate[]): Promise<CommandResult> {
    const read = await readFirewall(this.platform, this.deps.runner);
    if (!read.ok) return { status: 'rejected', reason: 'Could not read the firewall rules: ' + read.reason };
    const snapshot = snapshotFrom(this.platform, read.lines, this.now());
    return this.requestApproval(
      { kind: 'firewall_baseline', snapshot },
      'approve the current firewall rules (' + snapshot.lines.length + ' lines) as the snapshot',
      'Make the current firewall rules the approved snapshot.',
      ['a new snapshot stops alerts for the current rules'],
      owner,
      delegates,
    );
  }

  // -------------------------------------------------------------------------
  // The checks
  // -------------------------------------------------------------------------

  /** One login-watch tick: alerts, proposed bans, automatic bans above the threshold. */
  async checkLogins(): Promise<LoginFinding[]> {
    if (this.login === undefined) return [];
    const tick = await this.login.tick();
    if (!tick.ok) {
      logger.warn('Login watch could not read the auth log', { reason: tick.reason });
      return [];
    }
    for (const finding of tick.findings) {
      audit(this.deps.stateDir, {
        type: 'login_alert',
        actor: 'system',
        target: finding.ip,
        outcome: 'success',
        detail: finding.kind === 'brute_force' ? { kind: 'brute_force', failures: finding.failures, users: finding.users.slice(0, 5) } : { kind: 'odd_login', user: finding.user, reasons: finding.reasons },
      });
      if (finding.kind === 'odd_login') {
        const shown = formatLoginFinding(finding);
        this.deps.notify({ ...shown, level: 'warning', source: 'log' });
      }
    }
    const handled = new Set<string>();
    if (this.banConfig.enabled) {
      for (const ip of tick.failedFrom) {
        const outcome = await this.autoBan(ip);
        if (outcome) handled.add(ip);
      }
    }
    for (const finding of tick.findings) {
      if (finding.kind !== 'brute_force' || handled.has(finding.ip)) continue;
      await this.bruteForce(finding);
    }
    return tick.findings;
  }

  /** auto_ban.enabled and at or above its threshold: ban, notify, audit. True when it acted or refused. */
  private async autoBan(ip: string): Promise<boolean> {
    if (this.login === undefined) return false;
    const window = this.banConfig.threshold.window_minutes;
    const now = this.now();
    const last = this.autoTried.get(ip);
    if (last !== undefined && now - last < window * 60_000) return true;
    const count = this.login.detector.failuresWithin(ip, window, now);
    const outcome = await this.bans.maybeAutoBan(ip, count, 'SSH brute force');
    if (outcome === undefined) return false;
    this.autoTried.set(ip, now);
    if (this.autoTried.size > 10_000) this.autoTried.delete(this.autoTried.keys().next().value as string);
    if (outcome.ok) {
      this.deps.notify({
        title: 'Banned ' + ip + ' automatically',
        text: count + ' failed logins from ' + ip + ' in ' + window + ' min (auto_ban.enabled). It expires ' + iso(outcome.record.expiresAt) + '. Lift it with: vigyl bans remove ' + ip,
        level: 'critical',
        source: 'log',
      });
    } else {
      this.deps.notify({ title: 'SSH brute force from ' + ip, text: count + ' failed logins in ' + window + ' min. Not banned: ' + outcome.reason, level: 'error', source: 'log' });
    }
    return true;
  }

  private async bruteForce(finding: BruteForceFinding): Promise<void> {
    const shown = formatLoginFinding(finding);
    if (!this.loginConfig.propose_ban) {
      this.deps.notify({ ...shown, level: 'error', source: 'log' });
      return;
    }
    const proposal = await this.bans.propose(finding.ip, 'SSH brute force: ' + finding.failures + ' failures in ' + finding.windowMinutes + ' min');
    if (!proposal.ok) {
      this.deps.notify({ title: shown.title, text: shown.text + ' No ban proposed: ' + proposal.reason, level: 'error', source: 'log' });
      return;
    }
    const approval = this.banApproval(proposal.proposal, 'SSH brute force: ' + finding.failures + ' failures in ' + finding.windowMinutes + ' min', undefined);
    this.deps.propose(shown.title, shown.text + ' Block it for ' + proposal.proposal.hours + 'h? Approve in the Vigyl app.', approval);
  }

  async checkPorts(): Promise<number> {
    const baseline = readPortsBaseline(this.deps.stateDir);
    if (baseline === undefined) return 0;
    const listed = await listListeners({ ...(this.deps.platform === undefined ? {} : { platform: this.deps.platform }), ...(this.deps.runner === undefined ? {} : { runner: this.deps.runner }) });
    if (!listed.ok) return 0;
    const changes = this.portTracker.check(listed.listeners, baseline);
    for (const change of changes) {
      audit(this.deps.stateDir, { type: 'drift', actor: 'system', target: 'port ' + change.port, outcome: 'success', detail: { kind: 'ports', change: change.kind, process: change.process.slice(0, 60) } });
      this.deps.notify({
        title: change.kind === 'added' ? 'New listening port ' + change.port : 'Port ' + change.port + ' stopped listening',
        text: formatListenerChange(change) + ' To accept it: /drift approve ports (approve in the app).',
        level: 'warning',
        source: 'health',
      });
    }
    return changes.length;
  }

  async checkFirewall(): Promise<boolean> {
    const baseline = readFirewallBaseline(this.deps.stateDir);
    if (baseline === undefined) return false;
    const read = await readFirewall(this.platform, this.deps.runner);
    if (!read.ok) return false;
    const diff = this.firewallTracker.check(baseline, read.lines);
    if (diff === undefined) return false;
    audit(this.deps.stateDir, { type: 'drift', actor: 'system', target: 'firewall', outcome: 'success', detail: { kind: 'firewall', added: diff.added.length, removed: diff.removed.length } });
    this.deps.notify({ title: 'Firewall rules changed', text: formatFirewallDiff(diff, 5) + NL + 'To accept them: /drift approve firewall.', level: 'warning', source: 'health' });
    return true;
  }

  async checkConfigFiles(): Promise<DriftCheck[]> {
    const drifted = await this.configDrift.checkAll();
    for (const result of drifted) {
      audit(this.deps.stateDir, { type: 'drift', actor: 'system', target: result.entry.live.slice(0, 200), outcome: 'success', detail: { kind: 'config', id: result.entry.id } });
      if (!result.ok) continue;
      this.deps.notify({
        title: 'Config drift: ' + path.basename(result.entry.live),
        text: formatDriftCheck(result).slice(0, 400) + NL + 'To restore the git version: /drift restore ' + result.entry.id,
        level: 'warning',
        source: 'health',
      });
    }
    return drifted;
  }

  async sweepBans(): Promise<string[]> {
    this.knownDeviceAddresses();
    return this.bans.sweep();
  }

  /** /drift: the state of all three, checked now. Changes nothing. */
  async driftReport(): Promise<string> {
    const lines: string[] = [];
    const ports = readPortsBaseline(this.deps.stateDir);
    if (ports === undefined) lines.push('Ports: no baseline (vigyl ports baseline, or /drift approve ports).');
    else {
      const listed = await listListeners({ ...(this.deps.platform === undefined ? {} : { platform: this.deps.platform }), ...(this.deps.runner === undefined ? {} : { runner: this.deps.runner }) });
      if (!listed.ok) lines.push('Ports: ' + listed.reason + '.');
      else {
        const changes = new PortDriftTracker().check(listed.listeners, ports);
        lines.push(changes.length === 0 ? 'Ports: match the baseline.' : 'Ports: ' + changes.length + ' change(s).');
        for (const change of changes.slice(0, 10)) lines.push('  ' + formatListenerChange(change));
      }
    }
    const firewall = readFirewallBaseline(this.deps.stateDir);
    if (firewall === undefined) lines.push('Firewall: no snapshot (vigyl drift baseline firewall, or /drift approve firewall).');
    else {
      const read = await readFirewall(this.platform, this.deps.runner);
      if (!read.ok) lines.push('Firewall: ' + read.reason + '.');
      else {
        const diff = new FirewallDriftTracker().check(firewall, read.lines);
        lines.push(diff === undefined ? 'Firewall: matches the snapshot.' : formatFirewallDiff(diff, 5));
      }
    }
    const entries = this.configDrift.list();
    if (entries.length === 0) lines.push('Config files: none watched (vigyl drift add).');
    for (const entry of entries) lines.push(formatDriftCheck(await this.configDrift.check(entry)).split(NL).slice(0, 8).join(NL));
    return lines.join(NL);
  }
}

function iso(at: number): string {
  return new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

export function describeAction(subject: SecurityAction): string {
  switch (subject.kind) {
    case 'ban':
      return subject.command;
    case 'restore':
      return 'restore ' + subject.live + ' from git';
    case 'ports_baseline':
      return 'ports baseline (' + subject.baseline.entries.length + ' listeners)';
    case 'firewall_baseline':
      return 'firewall snapshot (' + subject.snapshot.lines.length + ' lines)';
  }
}

export function formatBans(bans: ReturnType<BanManager['list']>, now: number): string {
  if (bans.length === 0) return 'No addresses are banned.';
  const lines = ['Banned addresses'];
  for (const ban of bans) {
    const left = Math.max(0, Math.round((ban.expiresAt - now) / 60_000));
    lines.push('  ' + ban.ip.padEnd(40) + ' ' + ban.backend.padEnd(9) + ' expires ' + iso(ban.expiresAt) + ' (' + left + ' min), by ' + ban.by + ': ' + ban.reason.slice(0, 80));
  }
  return lines.join(NL);
}

function baselineChangeSummary(current: PortsBaseline | undefined, listeners: readonly Listener[]): string[] {
  if (current === undefined) return ['there is no baseline yet'];
  const proposed = baselineFrom(listeners);
  const has = (b: PortsBaseline, port: number, process: string): boolean => b.entries.some((e) => e.port === port && e.process === process);
  const out: string[] = [];
  for (const entry of proposed.entries) if (!has(current, entry.port, entry.process)) out.push('+ port ' + entry.port + ' ' + (entry.process || '?'));
  for (const entry of current.entries) if (!has(proposed, entry.port, entry.process)) out.push('- port ' + entry.port + ' ' + (entry.process || '?'));
  return out.slice(0, 12);
}
