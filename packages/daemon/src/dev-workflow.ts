/**
 * Developer workflow (part 2, features 85-90): the chat commands and the one
 * approval store behind them.
 *
 *   /previews ...  previews.ts   list (reads) and teardown (destructive)
 *   /freeze ...    freeze.ts     the calendar, and an admin-approved override
 *   /canary ...    canary.ts     one step per tap; the final promote is destructive
 *   /deps ...      deps.ts       outdated list; an upgrade PR only if tests pass
 *   /rollout ...   model-rollout.ts  model or prompt rollouts (part 3 feature 187); /llmapps
 *
 * Feature flags (87) are MCP servers; this file only records their changes
 * on an open incident's timeline. Release notes (86) are a CLI command.
 *
 * Every approval made here lives in this store, so the daemon claims, denies
 * and reads the risk of all of them in one place. The risk is read from the
 * subject, never from the chat: a tool call by its tool (preview teardown is
 * destructive), a canary step by whether it is the final one.
 */
import type { ApprovalRequiredResult, CommandResult } from './daemon';
import type { HealthSource } from './deploy-watch';
import { CanaryRunner, parseCanaryCommand, type AskResult, type CanaryRun, type CanarySubject } from './canary';
import { ModelRolloutConfigSchema, type ModelRolloutConfig } from './ai-ops-config';
import type { LlmStats, LlmStatsFilter } from './llm-app-monitor';
import { ModelRolloutRunner, parseRolloutCommand, type RolloutRun, type RolloutSubject } from './model-rollout';
import type { DevWorkflowConfig } from './dev-workflow-config';
import { checkOutdated, formatCheck, parseDepsCommand, planUpgrade, runUpgrade, type UpgradePlan } from './deps';
import {
  FreezeOverrides,
  activeFreeze,
  describeFreeze,
  loadFreezes,
  parseFreezeCommand,
  type FreezeOverrideRequest,
} from './freeze';
import { ApprovalStore, isApiOwner, type ApprovalDelegate, type ApprovalOwner, type ApproverCheck, type PendingApproval } from './hitl';
import { extractJson } from './k8s-playbooks';
import { logger } from './logger';
import type { McpTool, McpToolCall } from './mcp-guy';
import { forgottenAlert, forgottenPreviews, formatPreviews, listPreviews, parsePreviewCommand, teardownCall } from './previews';

const NL = String.fromCharCode(10);
const DAY_MS = 24 * 60 * 60 * 1000;

export type DevSubject =
  | { kind: 'tool'; call: McpToolCall }
  | { kind: 'freeze_override'; request: FreezeOverrideRequest }
  | { kind: 'deps_upgrade'; plan: UpgradePlan }
  | CanarySubject
  | RolloutSubject;

export type DevRisk = 'write' | 'destructive';

export interface DevAuditInput {
  type: 'dev_workflow';
  actor: string;
  target?: string;
  outcome: 'success' | 'failure' | 'denied' | 'pending';
  detail?: Record<string, unknown>;
}

export interface DevWorkflowOptions {
  workspaceRoot: string;
  config: () => DevWorkflowConfig;
  timeoutSeconds: number;
  findTool(name: string): McpTool | undefined;
  /** The daemon's runTool: what an approved call runs through (freeze and secrets gates included). */
  callTool(call: McpToolCall): Promise<{ text: string; isError: boolean }>;
  triggers: () => readonly string[];
  /** An admin (or the machine owner) under the current policy and team. */
  isAdmin(owner: ApprovalOwner | undefined): boolean;
  /** A person: not an API key, a webhook or the system. */
  isPerson(owner: ApprovalOwner | undefined): boolean;
  sources: readonly HealthSource[];
  propose(title: string, text: string, approval?: ApprovalRequiredResult): void;
  publish(level: 'warning' | 'error', title: string, text: string): void;
  /** Put a line on every open incident's timeline; the ids it went to. */
  recordTimeline(text: string, by: string): string[];
  audit(input: DevAuditInput): void;
  env?: NodeJS.ProcessEnv;
  /** Part 3 feature 187: rollout settings (defaults when absent). */
  rolloutConfig?: () => ModelRolloutConfig;
  /** Part 3 feature 184: the LLM app monitor, when llm_apps is on. */
  llmApps?: { stats(filter: LlmStatsFilter): LlmStats; summary(): string };
  /** Tests: no timers (the canary watch and the daily check are called directly). */
  timers?: boolean;
  now?: () => number;
}

export interface DevRequest {
  owner?: ApprovalOwner;
  delegates?: readonly ApprovalDelegate[];
  onProgress?: (line: string) => void;
}

function actorOf(owner: ApprovalOwner | undefined): string {
  return owner === undefined ? 'system' : String(owner);
}

function text(tool: string, description: string, body: string, isError = false): CommandResult {
  return { status: 'tool_result', tool, description, text: body, isError };
}

/** The tools that change a feature flag (shared/flag-tools.ts flagChangeTools for each server). */
export const FLAG_CHANGE_TOOLS: ReadonlySet<string> = new Set(
  ['ld', 'unleash', 'gb', 'flagsmith'].flatMap((p) => [p + '_toggle_flag', p + '_toggle_flag_production', p + '_rollback_flag']),
);

export class DevWorkflow {
  readonly approvals: ApprovalStore<DevSubject>;
  readonly overrides: FreezeOverrides;
  readonly canary: CanaryRunner;
  readonly rollout: ModelRolloutRunner;
  private readonly canaryOwners = new Map<string, { owner?: ApprovalOwner; delegates: readonly ApprovalDelegate[] }>();
  private dailyTimer: NodeJS.Timeout | undefined;
  private starting: { owner?: ApprovalOwner; delegates: readonly ApprovalDelegate[] } | undefined;

  constructor(private readonly options: DevWorkflowOptions) {
    this.approvals = new ApprovalStore<DevSubject>(options.timeoutSeconds, (subject) => describeSubject(subject));
    this.overrides = new FreezeOverrides(options.now);
    this.canary = new CanaryRunner({
      hub: { findTool: (name) => options.findTool(name), callTool: (call) => options.callTool(call) },
      sources: options.sources,
      config: () => options.config().canary,
      triggers: options.triggers(),
      ask: (subject, command, description, isDestructive) => this.askCanary(subject, command, description, isDestructive),
      propose: (title, body, ask) => options.propose(title, body, ask?.result as ApprovalRequiredResult | undefined),
      freezeBlock: (target) => this.freezeBlock(target),
      audit: (event, run, outcome, detail) => this.auditCanary(event, run, outcome, detail),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.timers === false ? { timers: false } : {}),
    });
    const llmApps = options.llmApps;
    this.rollout = new ModelRolloutRunner({
      hub: { findTool: (name) => options.findTool(name), callTool: (call) => options.callTool(call) },
      config: () => options.rolloutConfig?.() ?? ModelRolloutConfigSchema.parse({}),
      triggers: options.triggers(),
      ...(llmApps === undefined ? {} : { stats: (filter: LlmStatsFilter) => llmApps.stats(filter) }),
      ask: (subject, command, description, isDestructive) => this.askRollout(subject, command, description, isDestructive),
      propose: (title, body, ask) => options.propose(title, body, ask?.result as ApprovalRequiredResult | undefined),
      freezeBlock: (target) => this.freezeBlock(target),
      audit: (event, run, outcome, detail) => this.auditRollout(event, run, outcome, detail),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.timers === false ? { timers: false } : {}),
    });
  }

  start(): void {
    if (this.options.timers === false) return;
    // Nothing awaits this timer; each run is self-contained.
    this.dailyTimer = setInterval(() => void this.dailyPreviewCheck(), DAY_MS);
    this.dailyTimer.unref?.();
  }

  stop(): void {
    if (this.dailyTimer !== undefined) clearInterval(this.dailyTimer);
    this.dailyTimer = undefined;
    this.canary.stop();
    this.rollout.stop();
  }

  get pendingCount(): number {
    return this.approvals.size;
  }

  clear(): number {
    this.overrides.clear();
    return this.approvals.clear();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  /** A /previews, /freeze, /canary, /deps, /rollout or /llmapps command; undefined for anything else. */
  async handle(message: string, request: DevRequest): Promise<CommandResult | undefined> {
    const previews = parsePreviewCommand(message);
    if (previews !== undefined) return this.previews(previews, request);
    const freeze = parseFreezeCommand(message);
    if (freeze !== undefined) return this.freeze(freeze, request);
    const canary = parseCanaryCommand(message);
    if (canary !== undefined) return this.canaryCommand(canary, request);
    const deps = parseDepsCommand(message);
    if (deps !== undefined) return this.deps(deps, request);
    const rollout = parseRolloutCommand(message);
    if (rollout !== undefined) return this.rolloutCommand(rollout, request);
    return undefined;
  }

  private ask(subject: DevSubject, request: DevRequest, command: string, description: string, isDestructive: boolean, reasons: string[], approvers?: ApproverCheck): ApprovalRequiredResult {
    const approval = this.approvals.create(subject, reasons, request.owner, request.delegates ?? [], approvers);
    return {
      status: 'approval_required',
      approvalId: approval.id,
      command,
      description,
      isDestructive,
      expiresAt: approval.expiresAt,
      reasons,
    };
  }

  private hub() {
    return { findTool: (name: string) => this.options.findTool(name), callTool: (call: McpToolCall) => this.options.callTool(call) };
  }

  private async previews(command: NonNullable<ReturnType<typeof parsePreviewCommand>>, request: DevRequest): Promise<CommandResult> {
    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    if (command.action === 'list') {
      const config = this.options.config().previews;
      if (config.vercel_projects.length + config.github_repos.length + config.gitlab_projects.length === 0) {
        return { status: 'rejected', reason: 'No preview sources are set: add dev_workflow.previews.vercel_projects, github_repos or gitlab_projects (docs/PREVIEWS.md).' };
      }
      const listing = await listPreviews(this.hub(), config, this.options.triggers());
      return text('previews', 'Preview environments', formatPreviews(listing, forgottenPreviews(listing, config.forgotten_days, this.now())));
    }
    const call = teardownCall(command, (name) => this.options.findTool(name));
    if (typeof call === 'string') return { status: 'rejected', reason: call };
    this.options.audit({ type: 'dev_workflow', actor: actorOf(request.owner), target: call.tool, outcome: 'pending', detail: { feature: 'previews', step: 'teardown_requested', provider: command.provider, id: command.id } });
    return this.ask({ kind: 'tool', call }, request, call.tool + ' ' + command.id, call.description, true, ['tearing down a preview deletes it: destructive, so approve it in the Vigyl app']);
  }

  /** The once-a-day forgotten-preview alert (also callable on demand). */
  async dailyPreviewCheck(): Promise<number> {
    const config = this.options.config().previews;
    if (!config.daily_check || config.vercel_projects.length + config.github_repos.length + config.gitlab_projects.length === 0) return 0;
    try {
      const listing = await listPreviews(this.hub(), config, this.options.triggers());
      const forgotten = forgottenPreviews(listing, config.forgotten_days, this.now());
      const alert = forgottenAlert(forgotten);
      if (alert !== undefined) this.options.publish('warning', alert.title, alert.text);
      return forgotten.length;
    } catch (err) {
      logger.warn('Forgotten-preview check failed', { reason: err instanceof Error ? err.message : String(err) });
      return 0;
    }
  }

  private freeze(command: NonNullable<ReturnType<typeof parseFreezeCommand>>, request: DevRequest): CommandResult {
    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    const load = loadFreezes(this.options.workspaceRoot);
    if (command.action === 'list') {
      if (load.status === 'invalid') return { status: 'rejected', reason: '.vigyl/freezes.json is invalid, so every deploy is refused until it is fixed: ' + load.errors.join('; ') };
      const check = activeFreeze(load, new Date(this.now()));
      const lines = load.freezes.length === 0 ? ['No deploy freezes (.vigyl/freezes.json; add one with vigyl freeze add).'] : load.freezes.map((f) => '- ' + describeFreeze(f));
      lines.unshift(check.frozen && 'freeze' in check ? 'A deploy freeze is on now: ' + check.freeze.reason + ' (' + check.freeze.id + ').' : 'No freeze is on now.');
      const waiting = this.overrides.list();
      if (waiting.length > 0) lines.push('Approved overrides waiting for their one deploy: ' + waiting.map((o) => o.id + ' (' + o.freezeId + ', by ' + o.approvedBy + ')').join(', '));
      return text('freeze', 'Deploy freezes', lines.join(NL));
    }
    if (!this.options.isPerson(request.owner)) return { status: 'rejected', reason: 'A freeze override must be asked for by a person (a chat, a device or a Slack user).' };
    const check = activeFreeze(load, new Date(this.now()));
    if (!check.frozen) return { status: 'rejected', reason: 'No deploy freeze is on now, so there is nothing to override.' };
    if (!('freeze' in check)) return { status: 'rejected', reason: '.vigyl/freezes.json is invalid; fix it rather than override it.' };
    const requester = actorOf(request.owner);
    const subject: DevSubject = { kind: 'freeze_override', request: { freezeId: check.freeze.id, reason: command.reason, requestedBy: requester } };
    // Separation of duties, as for grants: an admin who is not the requester.
    const approvers: ApproverCheck = (claimer) => claimer !== undefined && !isApiOwner(claimer) && String(claimer) !== requester && this.options.isAdmin(claimer);
    this.options.audit({ type: 'dev_workflow', actor: requester, target: check.freeze.id, outcome: 'pending', detail: { feature: 'freeze', step: 'override_requested', reason: command.reason } });
    return this.ask(subject, request, 'freeze override ' + check.freeze.id,
      'Let one deploy through the freeze "' + check.freeze.reason + '": ' + command.reason,
      false, ['a deploy freeze is on (' + check.freeze.reason + '); an admin who is not the requester must approve the override'], approvers);
  }

  /**
   * Called by the daemon right before a deploy runs. Returns why it must not
   * run, or undefined. An approved override for the active freeze is used up.
   */
  freezeBlock(target: string): string | undefined {
    const load = loadFreezes(this.options.workspaceRoot);
    const check = activeFreeze(load, new Date(this.now()));
    if (!check.frozen) return undefined;
    if (!('freeze' in check)) {
      this.options.audit({ type: 'dev_workflow', actor: 'system', target, outcome: 'denied', detail: { feature: 'freeze', step: 'refused', invalid: true } });
      return 'Deploy refused: .vigyl/freezes.json is invalid, and while it is every deploy is refused. Fix it (vigyl freeze list names the problem).';
    }
    const override = this.overrides.consume(check.freeze.id);
    if (override !== undefined) {
      this.options.audit({ type: 'dev_workflow', actor: override.approvedBy, target, outcome: 'success', detail: { feature: 'freeze', step: 'override_used', freeze: check.freeze.id, override: override.id, requestedBy: override.requestedBy, reason: override.reason } });
      return undefined;
    }
    this.options.audit({ type: 'dev_workflow', actor: 'system', target, outcome: 'denied', detail: { feature: 'freeze', step: 'refused', freeze: check.freeze.id } });
    return 'Deploy refused: a deploy freeze is on (' + check.freeze.reason + ', ' + check.freeze.id + '). Ask for one deploy with /freeze override <reason>; an admin must approve it.';
  }

  private askCanary(subject: CanarySubject, command: string, description: string, isDestructive: boolean): AskResult {
    let who = this.canaryOwners.get(subject.runId);
    if (who === undefined && this.starting !== undefined) {
      who = this.starting;
      this.canaryOwners.set(subject.runId, who);
    }
    who = who ?? { delegates: [] };
    const reasons = subject.kind === 'canary_step'
      ? [subject.final ? 'the final promote sends all traffic to the new version: destructive, so approve it in the Vigyl app' : 'every canary step needs a person: Vigyl never promotes on its own']
      : ['a roll back is also a deploy, so a person approves it'];
    const result = this.ask(subject, { ...(who.owner === undefined ? {} : { owner: who.owner }), delegates: who.delegates }, command, description, isDestructive, reasons);
    return { approvalId: result.approvalId, result };
  }

  private auditCanary(event: string, run: CanaryRun, outcome: DevAuditInput['outcome'], detail: Record<string, unknown> = {}): void {
    this.options.audit({ type: 'dev_workflow', actor: typeof detail.by === 'string' ? detail.by : 'system', target: 'canary ' + run.service, outcome, detail: { feature: 'canary', step: event, run: run.id, mode: run.mode, ...detail } });
  }

  private async canaryCommand(command: NonNullable<ReturnType<typeof parseCanaryCommand>>, request: DevRequest): Promise<CommandResult> {
    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    if (command.action === 'status') return text('canary', 'Canary', this.canary.status());
    if (command.action === 'abort' || command.action === 'resume') {
      const run = this.canary.current;
      if (run !== undefined && request.owner !== undefined && !this.canaryOwners.has(run.id)) this.canaryOwners.set(run.id, { owner: request.owner, delegates: request.delegates ?? [] });
      const out = command.action === 'abort' ? this.canary.abort() : this.canary.resume();
      return out.ok ? (out.ask.result as ApprovalRequiredResult) : { status: 'rejected', reason: out.message };
    }
    if (!this.options.isPerson(request.owner)) return { status: 'rejected', reason: 'A canary must be started by a person.' };
    // The run id is made by the runner; its first ask makes the starter the owner of every later ask.
    this.starting = { ...(request.owner === undefined ? {} : { owner: request.owner }), delegates: request.delegates ?? [] };
    try {
      const started = await this.canary.start(command.start);
      if (!started.ok) return { status: 'rejected', reason: started.message };
      return started.ask.result as ApprovalRequiredResult;
    } finally {
      this.starting = undefined;
    }
  }

  private askRollout(subject: RolloutSubject, command: string, description: string, isDestructive: boolean): AskResult {
    let who = this.canaryOwners.get(subject.runId);
    if (who === undefined && this.starting !== undefined) {
      who = this.starting;
      this.canaryOwners.set(subject.runId, who);
    }
    who = who ?? { delegates: [] };
    const reasons = subject.kind === 'rollout_step'
      ? [subject.final ? 'the final promote sends all of the model group to the new model: destructive, so approve it in the Vigyl app' : 'every rollout step needs a person: Vigyl never promotes on its own']
      : ['a roll back changes live routing, so a person approves it'];
    const result = this.ask(subject, { ...(who.owner === undefined ? {} : { owner: who.owner }), delegates: who.delegates }, command, description, isDestructive, reasons);
    return { approvalId: result.approvalId, result };
  }

  private auditRollout(event: string, run: RolloutRun, outcome: DevAuditInput['outcome'], detail: Record<string, unknown> = {}): void {
    this.options.audit({ type: 'dev_workflow', actor: typeof detail.by === 'string' ? detail.by : 'system', target: 'rollout ' + run.group, outcome, detail: { feature: 'model_rollout', step: event, run: run.id, mode: run.mode, deployment: run.deployment, ...detail } });
  }

  private async rolloutCommand(command: NonNullable<ReturnType<typeof parseRolloutCommand>>, request: DevRequest): Promise<CommandResult> {
    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    if (command.action === 'apps') return text('llmapps', 'LLM apps', this.options.llmApps?.summary() ?? 'llm_apps is off. Turn it on to watch the apps that call models (docs/LLM-APP-MONITORING.md).');
    if (command.action === 'status') return text('rollout', 'Model rollout', this.rollout.status());
    if (command.action === 'abort' || command.action === 'resume') {
      const run = this.rollout.current;
      if (run !== undefined && request.owner !== undefined && !this.canaryOwners.has(run.id)) this.canaryOwners.set(run.id, { owner: request.owner, delegates: request.delegates ?? [] });
      const out = command.action === 'abort' ? this.rollout.abort() : this.rollout.resume();
      return out.ok ? (out.ask.result as ApprovalRequiredResult) : { status: 'rejected', reason: out.message };
    }
    if (!this.options.isPerson(request.owner)) return { status: 'rejected', reason: 'A rollout must be started by a person.' };
    this.starting = { ...(request.owner === undefined ? {} : { owner: request.owner }), delegates: request.delegates ?? [] };
    try {
      const started = await this.rollout.start(command.start);
      if (!started.ok) return { status: 'rejected', reason: started.message };
      return started.ask.result as ApprovalRequiredResult;
    } finally {
      this.starting = undefined;
    }
  }

  private async deps(command: NonNullable<ReturnType<typeof parseDepsCommand>>, request: DevRequest): Promise<CommandResult> {
    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    const context = this.upgradeContext(request);
    if (command.action === 'check') {
      request.onProgress?.('🔍 Checking for outdated dependencies...');
      return text('deps', 'Dependencies', formatCheck(await checkOutdated({ workspace: this.options.workspaceRoot, ...(this.options.env === undefined ? {} : { env: this.options.env }) })));
    }
    const plan = await planUpgrade(command.name, context);
    if (typeof plan === 'string') return { status: 'rejected', reason: plan };
    this.options.audit({ type: 'dev_workflow', actor: actorOf(request.owner), target: plan.name, outcome: 'pending', detail: { feature: 'deps', step: 'upgrade_requested', from: plan.from, to: plan.to, risk: plan.risk } });
    return this.ask({ kind: 'deps_upgrade', plan }, request,
      'upgrade ' + plan.name + ' ' + plan.from + ' -> ' + plan.to + ' (pull request into ' + plan.base + ' on ' + plan.repo + ')',
      'Upgrade ' + plan.name + ' from ' + plan.from + ' to ' + plan.to + ' on a scratch copy of ' + plan.base + ', run the tests, and open a pull request from ' + plan.branch + ' only if they pass. Risk: ' + plan.risk + ' (' + plan.note + ').',
      false, ['an upgrade opens a pull request on ' + plan.repo + ': a person approves it']);
  }

  private upgradeContext(request: DevRequest) {
    return {
      workspace: this.options.workspaceRoot,
      config: this.options.config().deps,
      ...(this.options.env === undefined ? {} : { env: this.options.env }),
      findTool: (name: string) => this.options.findTool(name),
      callTool: (call: McpToolCall) => this.options.callTool(call),
      ...(request.onProgress === undefined ? {} : { onProgress: request.onProgress }),
    };
  }

  // -------------------------------------------------------------------------
  // Approvals
  // -------------------------------------------------------------------------

  /** The risk of a pending approval of ours; undefined when the id is not ours. */
  peekRisk(approvalId: string, toolRisk: (tool: McpTool | undefined, call: { tool: string }) => DevRisk): DevRisk | undefined {
    const pending = this.approvals.peek(approvalId);
    if (pending === undefined) return undefined;
    return subjectRisk(pending.subject, (call) => toolRisk(this.options.findTool(call.tool), call));
  }

  /** Approve one of ours; undefined when the id is not ours. */
  async approve(approvalId: string, owner: ApprovalOwner | undefined, onProgress: (line: string) => void = () => undefined): Promise<CommandResult | undefined> {
    if (this.approvals.peek(approvalId) === undefined) return undefined;
    const claim = this.approvals.claim(approvalId, owner);
    if (!claim.ok) {
      return { status: 'rejected', reason: claim.failure === 'wrong_owner' ? 'That approval is not yours to give (a freeze override needs an admin who did not ask for it).' : claim.failure === 'expired' ? 'That approval expired. Nothing was done.' : 'That approval is no longer valid.' };
    }
    return this.finish(claim.approval, owner, onProgress);
  }

  deny(approvalId: string, owner: ApprovalOwner | undefined): boolean {
    const pending = this.approvals.peek(approvalId);
    if (pending === undefined) return false;
    const denied = this.approvals.deny(approvalId, owner);
    if (denied) this.options.audit({ type: 'dev_workflow', actor: actorOf(owner), target: describeSubject(pending.subject), outcome: 'denied', detail: { step: 'denied' } });
    return denied;
  }

  private async finish(approval: PendingApproval<DevSubject>, owner: ApprovalOwner | undefined, onProgress: (line: string) => void): Promise<CommandResult> {
    const subject = approval.subject;
    const by = actorOf(owner);
    switch (subject.kind) {
      case 'tool': {
        onProgress('📋 ' + subject.call.description);
        const result = await this.options.callTool(subject.call);
        this.options.audit({ type: 'dev_workflow', actor: by, target: subject.call.tool, outcome: result.isError ? 'failure' : 'success', detail: { feature: 'previews', step: 'teardown' } });
        return text(subject.call.tool, subject.call.description, result.text, result.isError);
      }
      case 'freeze_override': {
        const minutes = this.options.config().freeze.override_minutes;
        const override = this.overrides.add(subject.request, by, minutes);
        this.options.audit({ type: 'dev_workflow', actor: by, target: subject.request.freezeId, outcome: 'success', detail: { feature: 'freeze', step: 'override_approved', override: override.id, requestedBy: subject.request.requestedBy, reason: subject.request.reason, minutes } });
        return text('freeze', 'Freeze override', 'Override ' + override.id + ' approved by ' + by + ': the next deploy within ' + minutes + ' minutes may run inside freeze ' + subject.request.freezeId + '. It is used once.');
      }
      case 'deps_upgrade': {
        this.options.audit({ type: 'dev_workflow', actor: by, target: subject.plan.name, outcome: 'pending', detail: { feature: 'deps', step: 'upgrade_approved', to: subject.plan.to } });
        const outcome = await runUpgrade(subject.plan, { ...this.upgradeContext({ onProgress }) });
        this.options.audit({ type: 'dev_workflow', actor: by, target: subject.plan.name, outcome: outcome.status === 'pr_opened' ? 'success' : 'failure', detail: { feature: 'deps', step: outcome.status, to: subject.plan.to } });
        return text('deps', 'Dependency upgrade', outcome.message, outcome.status !== 'pr_opened');
      }
      case 'canary_step': {
        const out = await this.canary.approveStep(subject, by);
        return out.ok ? text('canary', 'Canary', out.message) : { status: 'rejected', reason: out.message };
      }
      case 'canary_rollback': {
        const out = await this.canary.approveRollback(subject, by);
        return out.ok ? text('canary', 'Canary', out.message) : { status: 'rejected', reason: out.message };
      }
      case 'rollout_step': {
        const out = await this.rollout.approveStep(subject, by);
        return out.ok ? text('rollout', 'Model rollout', out.message) : { status: 'rejected', reason: out.message };
      }
      case 'rollout_rollback': {
        const out = await this.rollout.approveRollback(subject, by);
        return out.ok ? text('rollout', 'Model rollout', out.message) : { status: 'rejected', reason: out.message };
      }
    }
  }

  // -------------------------------------------------------------------------
  // Feature flags on the incident timeline
  // -------------------------------------------------------------------------

  /** After a flag change ran: one line on every open incident's timeline. */
  recordFlagChange(call: McpToolCall, resultText: string): string[] {
    if (!FLAG_CHANGE_TOOLS.has(call.tool)) return [];
    const data = extractJson(resultText);
    const d = data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
    const s = (value: unknown, fallback: string): string => (typeof value === 'string' && value !== '' ? value.slice(0, 100) : fallback);
    const state = (value: unknown): string => (value === true ? 'on' : value === false ? 'off' : '?');
    const vendor = s(d.vendor, call.tool.split('_')[0] ?? 'flag');
    const flag = s(d.flag, s(call.args.flag, '?'));
    const environment = s(d.environment, s(call.args.environment, '?'));
    const change = (d.previous === undefined ? '' : state(d.previous) + ' -> ') + state(d.on);
    const line = 'Feature flag change (' + vendor + '): ' + flag + ' in ' + environment + (d.production === true ? ' (production)' : '') + ': ' + change + ', via ' + call.tool + '.';
    try {
      return this.options.recordTimeline(line, 'system');
    } catch (err) {
      logger.warn('Could not record a flag change on the incident timeline', { reason: err instanceof Error ? err.message : String(err) });
      return [];
    }
  }
}

export function describeSubject(subject: DevSubject): string {
  switch (subject.kind) {
    case 'tool': return subject.call.tool;
    case 'freeze_override': return 'freeze override ' + subject.request.freezeId;
    case 'deps_upgrade': return 'deps upgrade ' + subject.plan.name;
    case 'canary_step': return 'canary step ' + subject.percent + '%';
    case 'canary_rollback': return 'canary roll back';
    case 'rollout_step': return 'rollout step ' + subject.percent + '%';
    case 'rollout_rollback': return 'rollout roll back';
  }
}

/** Read from the subject: a tool by its tool, a canary step by whether it is the final one. */
export function subjectRisk(subject: DevSubject, toolRisk: (call: { tool: string }) => DevRisk): DevRisk {
  switch (subject.kind) {
    case 'tool': return toolRisk(subject.call);
    case 'canary_step': return subject.final ? 'destructive' : 'write';
    case 'canary_rollback': return 'write';
    case 'rollout_step': return subject.final ? 'destructive' : 'write';
    case 'rollout_rollback': return 'write';
    case 'freeze_override': return 'write';
    case 'deps_upgrade': return 'write';
  }
}
