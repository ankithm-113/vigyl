/**
 * The daemon's side of safe execution (part 3 features 155-160): the
 * "/runs", "/undo" and "/clonetest" chat commands, their approval stores,
 * the restore points recorded around risky actions, resumption after a
 * restart, and the per-task limits with their notification.
 *
 * Its approval stores are its own (an undo token can never be claimed as a
 * shell command or a tool call), claimed through the daemon's approve() and
 * deny() like every other store.
 */
import * as path from 'node:path';
import { audit, type AuditInput } from './audit-log';
import { loadCatalog } from './catalog';
import { CheckpointStore, UNDO_USAGE, formatCheckpoints, irreversibleEffects, parseUndoCommand, relativeTo, undoLabel, type Checkpoint, type FileRestore, type RestorePoint } from './checkpoints';
import { CloneTester, ServiceTestSchema, loadRecordedRequests } from './clone-test';
import { RunStore, formatRunDetail, formatRunList, parseRunsCommand, planResume, type DurableRun } from './durable-runs';
import { Guard } from './guard';
import { ApprovalStore, type ApprovalDelegate, type ApprovalOwner } from './hitl';
import { extractJson } from './k8s-playbooks';
import { logger } from './logger';
import type { McpTool, McpToolCall } from './mcp-guy';
import { SandboxConfigSchema, limitsFor, type TaskKind } from './safe-config';
import { createSandbox, describeSandboxRun } from './sandbox';
import type { AppliedPatch, HealResult, PendingPatch, SandboxRun, SelfHealingLoop } from './self-heal';
import type { ParsedCommand } from './supervisor';
import { runTask, type TaskBudget } from './task-limits';
import type { VigylConfig } from './config';
import type { ApprovalRequiredResult, CommandResult, ToolCallResult } from './daemon';
import type { RunbookService } from './runbook-service';
import type { WorkflowService } from './workflows';

const NL = String.fromCharCode(10);

export interface UndoSubject {
  checkpointId: string;
}

export interface CloneSubject {
  service: string;
  pending: PendingPatch[];
  command: string;
}

export interface SafeExecutionOptions {
  config: VigylConfig;
  workspaceRoot: string;
  /** Shared with the runbook and workflow services. */
  runs?: RunStore;
  runbooks: RunbookService;
  workflows: WorkflowService;
  selfHeal: () => SelfHealingLoop;
  /** daemon.runTool: the hub with its secrets gate and freeze checks. */
  runTool(call: McpToolCall): Promise<ToolCallResult>;
  findTool(name: string): McpTool | undefined;
  /** daemon.callTool straight to the hub, for the db_snapshot before an approved write. */
  callToolRaw(tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  /** The daemon's command approval, for resuming an interrupted self-heal run. */
  requestCommandApproval(parsed: ParsedCommand, reasons: string[], owner: ApprovalOwner | undefined): ApprovalRequiredResult;
  /** The guard's patch check, through the daemon's one enforcement point. */
  checkPatch(contents: string, original: string, file: string): string | undefined;
  alert(level: 'info' | 'warning' | 'error', title: string, text: string): void;
  /** Kill the running command (a command or heal task ran out of time). */
  killRunning(): void;
  charge(): void;
  timeoutSeconds: number;
}

export interface SafeHandleContext {
  owner?: ApprovalOwner;
  delegates?: readonly ApprovalDelegate[];
  onProgress: (line: string) => void;
}

export class SafeExecution {
  readonly guard: Guard;
  readonly runs: RunStore;
  readonly checkpoints: CheckpointStore;
  readonly undoApprovals: ApprovalStore<UndoSubject>;
  readonly cloneApprovals: ApprovalStore<CloneSubject>;
  private readonly stateDir: string;

  constructor(private readonly options: SafeExecutionOptions) {
    this.stateDir = path.join(options.workspaceRoot, '.vigyl');
    this.guard = new Guard({ workspaceRoot: options.workspaceRoot, config: options.config.guard });
    this.runs = options.runs ?? new RunStore(this.stateDir);
    this.checkpoints = new CheckpointStore(options.workspaceRoot);
    this.undoApprovals = new ApprovalStore<UndoSubject>(options.timeoutSeconds, (subject) => 'undo ' + subject.checkpointId);
    this.cloneApprovals = new ApprovalStore<CloneSubject>(options.timeoutSeconds, (subject) => 'apply the tested fix for ' + subject.service);
  }

  private audit(input: AuditInput): void {
    audit(this.stateDir, input);
  }

  // -------------------------------------------------------------------------
  // Limits (feature 160)
  // -------------------------------------------------------------------------

  /** Run `fn` as a task with the configured caps; hitting one alerts and audits once. */
  task<T>(kind: TaskKind, name: string, fn: (task: TaskBudget) => Promise<T>): Promise<T> {
    return runTask(kind, name.slice(0, 120), limitsFor(this.options.config.limits, kind), fn, {
      notify: (task, hit) => {
        logger.warn('Task stopped at a limit', { kind: task.kind, limit: hit.limit });
        this.options.alert('warning', 'Stopped at a limit: ' + task.kind, hit.message);
        this.audit({ type: 'task_limit', actor: 'system', target: task.kind + ' ' + task.name.slice(0, 80), outcome: 'denied', detail: { limit: hit.limit, usage: { ...task.usage } } });
      },
      onTimeUp: (task) => {
        if (task.kind === 'command' || task.kind === 'heal') this.options.killRunning();
      },
    });
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  isCommand(text: string): boolean {
    const first = text.trim().split(' ')[0];
    return first === '/runs' || first === '/undo' || first === '/clonetest';
  }

  async handle(text: string, context: SafeHandleContext): Promise<CommandResult> {
    const runs = parseRunsCommand(text);
    if (runs !== undefined) {
      if (runs.action === 'usage') return { status: 'rejected', reason: runs.message };
      if (runs.action === 'list') {
        const mine = this.runs.list().filter((run) => this.mayAct(run.owner, context.owner));
        return text_('Durable runs', formatRunList(mine));
      }
      const run = this.runs.get(runs.id);
      if (run === undefined || !this.mayAct(run.owner, context.owner)) return { status: 'rejected', reason: 'No run ' + runs.id + ' of yours.' };
      if (runs.action === 'show') return text_('Run ' + run.id, formatRunDetail(run));
      if (runs.action === 'cancel') return this.cancel(run, context.owner);
      return this.resume(run, context);
    }
    const undo = parseUndoCommand(text);
    if (undo !== undefined) {
      if (undo.action === 'usage') return { status: 'rejected', reason: undo.message };
      if (undo.action === 'list') return text_('Actions you can undo', formatCheckpoints(this.checkpoints.list().filter((entry) => this.mayAct(entry.actor, context.owner))));
      const checkpoint = undo.action === 'last' ? this.checkpoints.latest(context.owner === undefined ? undefined : String(context.owner)) : this.checkpoints.get(undo.id);
      if (checkpoint === undefined || !this.mayAct(checkpoint.actor, context.owner)) {
        return { status: 'rejected', reason: undo.action === 'last' ? 'Nothing to undo: no recorded action of yours.' : 'No checkpoint ' + (undo.action === 'id' ? undo.id : '') + ' of yours. ' + UNDO_USAGE };
      }
      return this.requestUndo(checkpoint, context);
    }
    return this.cloneTest(text, context);
  }

  /** The person who started something, or the local operator, may act on it. */
  private mayAct(recorded: string | number | undefined, caller: ApprovalOwner | undefined): boolean {
    return caller === undefined || recorded === undefined || String(recorded) === String(caller);
  }

  // -------------------------------------------------------------------------
  // Durable runs (feature 157)
  // -------------------------------------------------------------------------

  private cancel(run: DurableRun, owner: ApprovalOwner | undefined): CommandResult {
    if (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'stopped') {
      return { status: 'rejected', reason: 'Run ' + run.id + ' already finished (' + run.status + ').' };
    }
    this.runs.update(run.id, (record) => {
      record.status = 'cancelled';
      record.reason = 'cancelled by ' + (owner === undefined ? 'local' : String(owner));
    });
    this.audit({ type: 'durable_run', actor: owner === undefined ? 'local' : String(owner), target: run.id, outcome: 'success', detail: { event: 'cancelled', kind: run.kind, name: run.name } });
    return text_('Run ' + run.id + ' cancelled', 'Nothing more of it runs. A pending approval for it is refused when answered.');
  }

  /** Is this durable run cancelled? Approval paths ask before they continue one. */
  isCancelled(id: string | undefined): boolean {
    return id !== undefined && this.runs.get(id)?.status === 'cancelled';
  }

  private async resume(run: DurableRun, context: SafeHandleContext): Promise<CommandResult> {
    if (run.status !== 'interrupted') {
      return { status: 'rejected', reason: 'Run ' + run.id + ' is ' + run.status + '; only an interrupted run is resumed.' + (run.status === 'waiting' ? ' It is waiting for its approval.' : '') };
    }
    // Claim it first, so two resumes cannot both start it.
    this.runs.update(run.id, (record) => {
      record.status = 'running';
      delete record.reason;
    });
    const owner = context.owner ?? (run.owner as ApprovalOwner | undefined);
    this.audit({ type: 'durable_run', actor: context.owner === undefined ? 'local' : String(context.owner), target: run.id, outcome: 'pending', detail: { event: 'resumed', kind: run.kind, name: run.name, startAt: planResume(run).startAt } });
    if (run.kind === 'runbook') return this.task('runbook', run.name, () => this.options.runbooks.resumeDurable(run, owner, context.delegates ?? [], context.onProgress));
    if (run.kind === 'workflow') return this.options.workflows.resumeDurable(run, owner);
    return this.resumeHeal(run, owner);
  }

  /** A self-heal run writes files: resuming it always asks again. */
  private resumeHeal(run: DurableRun, owner: ApprovalOwner | undefined): CommandResult {
    const definition = run.definition as { parsed?: ParsedCommand } | null;
    const parsed = definition?.parsed;
    if (parsed === undefined || typeof parsed.command !== 'string') return { status: 'rejected', reason: 'Run ' + run.id + ' has no command to resume.' };
    this.runs.update(run.id, (record) => {
      record.status = 'cancelled';
      record.reason = 'resumed as a new approval';
    });
    return this.options.requestCommandApproval(parsed, ['resuming interrupted run ' + run.id + ': a self-heal run writes files, so it asks again', ...planResume(run).summary.split(NL)], owner);
  }

  /**
   * On start: mark what a previous process left behind as interrupted. A run
   * whose next step is a read continues by itself; anything else waits for
   * "/runs resume <id>" and the person is told.
   */
  async recover(): Promise<{ resumed: string[]; waiting: string[] }> {
    const resumed: string[] = [];
    const waiting: string[] = [];
    let interrupted: DurableRun[];
    try {
      interrupted = this.runs.markInterrupted();
    } catch (err) {
      logger.warn('Could not read durable runs', { reason: err instanceof Error ? err.message : String(err) });
      return { resumed, waiting };
    }
    for (const run of interrupted) {
      const plan = planResume(run);
      if (plan.startAt >= run.steps.length) {
        this.runs.update(run.id, (record) => {
          record.status = 'done';
        });
        continue;
      }
      if (!plan.needsPerson && run.kind !== 'heal') {
        resumed.push(run.id);
        void this.resume(run, { ...(run.owner === undefined ? {} : { owner: run.owner as ApprovalOwner }), onProgress: () => undefined }).catch((err: unknown) => {
          logger.warn('Resuming a run failed', { run: run.id, reason: err instanceof Error ? err.message : String(err) });
        });
        continue;
      }
      waiting.push(run.id);
      this.options.alert('warning', 'Interrupted: ' + run.kind + ' ' + run.name.slice(0, 40), 'Run ' + run.id + ' stopped when the daemon did. ' + plan.summary + ' Send /runs resume ' + run.id + ' to continue (it asks first), or /runs cancel ' + run.id + '.');
    }
    return { resumed, waiting };
  }

  /** A durable record for a self-heal run that may write files. */
  startHeal(parsed: ParsedCommand, owner: ApprovalOwner | undefined): string | undefined {
    try {
      return this.runs.create({ kind: 'heal', name: parsed.command.slice(0, 200), owner: owner as string | number | undefined, steps: [{ name: 'run and heal: ' + parsed.command, risk: 'write' }], definition: { parsed } }).id;
    } catch {
      return undefined;
    }
  }

  endHeal(id: string | undefined, heal: HealResult | undefined): void {
    if (id === undefined) return;
    try {
      this.runs.step(id, 0, heal?.success === true ? 'done' : 'failed', heal === undefined ? 'error' : heal.stoppedBecause);
      this.runs.update(id, (run) => {
        run.status = heal?.success === true ? 'done' : 'failed';
      });
    } catch {
      // the result stands either way
    }
  }

  markHealStarted(id: string | undefined): void {
    if (id === undefined) return;
    try {
      this.runs.step(id, 0, 'running');
    } catch {
      // best effort
    }
  }

  // -------------------------------------------------------------------------
  // Checkpoints and undo (feature 158)
  // -------------------------------------------------------------------------

  /** The restore point for a self-heal's patches: the earliest backup of each file. */
  recordPatches(patches: readonly AppliedPatch[], actor: ApprovalOwner | undefined, what: string): Checkpoint | undefined {
    if (patches.length === 0) return undefined;
    const files = new Map<string, FileRestore>();
    for (const patch of patches) {
      const rel = relativeTo(this.checkpoints.root, patch.resolvedPath);
      if (!files.has(rel)) files.set(rel, { path: rel, backup: patch.backupPath });
    }
    return this.safeRecord({ actor, action: what, restore: [{ kind: 'files', files: [...files.values()] }] });
  }

  /** A risky action with no restore point: recorded so "undo last action" says so honestly. */
  recordNone(actor: ApprovalOwner | undefined, what: string, why: string, tools: readonly string[] = []): Checkpoint | undefined {
    return this.safeRecord({ actor, action: what, restore: [{ kind: 'none', why }], irreversible: irreversibleEffects(tools) });
  }

  recordPoint(actor: ApprovalOwner | undefined, what: string, point: RestorePoint, tools: readonly string[] = []): Checkpoint | undefined {
    return this.safeRecord({ actor, action: what, restore: [point], irreversible: irreversibleEffects(tools) });
  }

  private safeRecord(input: { actor: ApprovalOwner | undefined; action: string; restore: RestorePoint[]; irreversible?: string[] }): Checkpoint | undefined {
    try {
      return this.checkpoints.record({ actor: input.actor === undefined ? undefined : String(input.actor), action: input.action, restore: input.restore, ...(input.irreversible === undefined ? {} : { irreversible: input.irreversible }) });
    } catch (err) {
      logger.warn('Could not record a checkpoint', { reason: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  }

  /**
   * Before an approved sql_write: a db_snapshot through the same server,
   * when it offers one. The snapshot is part of the approved action (it only
   * reads the database and writes one file in .vigyl/backups).
   */
  async snapshotBeforeSqlWrite(call: McpToolCall): Promise<RestorePoint> {
    const snapshot = this.options.findTool('db_snapshot');
    if (snapshot === undefined || snapshot.serverId !== call.serverId) {
      return { kind: 'none', why: 'the database server offers no db_snapshot, so no restore point was taken' };
    }
    try {
      const result = await this.options.callToolRaw('db_snapshot', {});
      const json = extractJson(result.text) as { file?: unknown; database?: unknown; verified?: unknown } | undefined;
      if (result.isError || json === undefined || typeof json.file !== 'string' || typeof json.database !== 'string') {
        return { kind: 'none', why: 'the db_snapshot before it failed, so no restore point was taken' };
      }
      return { kind: 'db_snapshot', file: json.file, database: json.database, verified: json.verified === true, serverId: call.serverId };
    } catch {
      return { kind: 'none', why: 'the db_snapshot before it failed, so no restore point was taken' };
    }
  }

  private requestUndo(checkpoint: Checkpoint, context: SafeHandleContext): CommandResult {
    const label = undoLabel(checkpoint);
    if (label.level === 'none') return { status: 'rejected', reason: checkpoint.action + ': ' + label.text + '.' };
    const reasons = ['undo is itself an action (' + label.risk + '): ' + label.text];
    const approval = this.undoApprovals.create({ checkpointId: checkpoint.id }, reasons, context.owner, context.delegates ?? []);
    this.audit({ type: 'undo', actor: context.owner === undefined ? 'local' : String(context.owner), target: checkpoint.id, outcome: 'pending', detail: { level: label.level } });
    return {
      status: 'approval_required',
      approvalId: approval.id,
      command: 'undo ' + checkpoint.id,
      description: 'Undo: ' + checkpoint.action + ' (' + label.text + ')',
      isDestructive: label.risk === 'destructive',
      expiresAt: approval.expiresAt,
      reasons,
    };
  }

  /** Claim from this module's stores; undefined when the id is not ours. */
  async approve(id: string, owner: ApprovalOwner | undefined, onProgress: (line: string) => void): Promise<CommandResult | undefined> {
    const undo = this.undoApprovals.claim(id, owner);
    if (undo.ok) return this.performUndo(undo.approval.subject.checkpointId, owner, onProgress);
    const clone = this.cloneApprovals.claim(id, owner);
    if (clone.ok) return this.applyClone(clone.approval.subject, owner);
    return undefined;
  }

  deny(id: string, owner: ApprovalOwner | undefined): boolean {
    return this.undoApprovals.deny(id, owner) || this.cloneApprovals.deny(id, owner);
  }

  private async performUndo(id: string, owner: ApprovalOwner | undefined, onProgress: (line: string) => void): Promise<CommandResult> {
    const checkpoint = this.checkpoints.get(id);
    if (checkpoint === undefined || checkpoint.undone !== undefined) return { status: 'rejected', reason: 'That action was already undone, or its checkpoint is gone.' };
    const lines: string[] = [];
    let failed = false;
    for (const point of checkpoint.restore) {
      if (point.kind === 'files') {
        const restored = this.checkpoints.restoreFiles(point);
        if (typeof restored === 'string') {
          failed = true;
          lines.push(restored);
        } else {
          lines.push('Restored ' + restored.restored.length + ' file(s): ' + restored.restored.join(', '));
          if (restored.backups.length > 0) this.recordPoint(owner, 'Undo of ' + checkpoint.id, { kind: 'files', files: restored.backups });
        }
      } else if (point.kind === 'deploy') {
        if (point.rollback === undefined) {
          lines.push('Not rolled back: ' + point.hint);
          continue;
        }
        onProgress('Rolling back: ' + point.rollback.description);
        const result = await this.options.runTool(point.rollback);
        failed = failed || result.isError;
        lines.push((result.isError ? 'Rollback failed: ' : 'Rolled back: ') + result.text.slice(0, 500));
      } else if (point.kind === 'db_snapshot') {
        const restore = this.options.findTool('db_restore');
        if (restore === undefined) {
          failed = true;
          lines.push('Not restored: no db_restore tool is connected. Restore ' + point.file + ' by hand (docs/UNDO.md).');
          continue;
        }
        onProgress('Restoring ' + point.file + ' into ' + point.database);
        const result = await this.options.runTool({ tool: 'db_restore', serverId: restore.serverId, args: { file: point.file, target_database: point.database }, description: 'Undo: restore ' + point.file + ' into ' + point.database });
        failed = failed || result.isError;
        lines.push((result.isError ? 'Database restore failed: ' : 'Database restored: ') + result.text.slice(0, 500));
      }
    }
    for (const gap of checkpoint.irreversible) lines.push('Not undone: ' + gap + '.');
    const outcome = failed ? 'partly failed' : 'done';
    this.checkpoints.markUndone(checkpoint.id, owner === undefined ? 'local' : String(owner), outcome);
    this.audit({ type: 'undo', actor: owner === undefined ? 'local' : String(owner), target: checkpoint.id, outcome: failed ? 'failure' : 'success', detail: { action: checkpoint.action.slice(0, 200) } });
    return { status: 'tool_result', tool: 'undo', description: 'Undo ' + checkpoint.id + ': ' + outcome, text: lines.join(NL), isError: failed };
  }

  // -------------------------------------------------------------------------
  // Clone-and-test (feature 156)
  // -------------------------------------------------------------------------

  private async cloneTest(text: string, context: SafeHandleContext): Promise<CommandResult> {
    const words = text.trim().split(' ').filter((word) => word !== '');
    if (words.length !== 2) return { status: 'rejected', reason: 'Usage: /clonetest <service> (a catalog service with a "test" block, docs/CLONE-TEST.md)' };
    const name = words[1] ?? '';
    const catalog = loadCatalog(this.options.workspaceRoot);
    if (!catalog.ok) return { status: 'rejected', reason: catalog.reason };
    const service = catalog.catalog.services.get(name);
    if (service === undefined) return { status: 'rejected', reason: 'No service "' + name.slice(0, 64) + '" in the catalog.' };
    const parsedTest = ServiceTestSchema.safeParse((service as { test?: unknown }).test);
    if (!parsedTest.success) return { status: 'rejected', reason: 'Service ' + name + ' has no valid "test" block in the catalog (docs/CLONE-TEST.md).' };
    const test = parsedTest.data;
    const configured = this.options.config.self_heal.sandbox ?? SandboxConfigSchema.parse({});
    const sandbox = configured.mode === 'off' ? { ...configured, mode: 'copy' as const } : configured;
    let requests;
    if (test.requests !== undefined) {
      const loaded = loadRecordedRequests(this.options.workspaceRoot, test.requests);
      if (typeof loaded === 'string') return { status: 'rejected', reason: 'Recorded requests for ' + name + ': ' + loaded };
      requests = loaded;
    }
    this.options.charge();
    const verifier = new CloneTester({ workspaceRoot: this.options.workspaceRoot, test, sandbox, ...(requests === undefined ? {} : { requests }) });
    const heal = await this.task('heal', 'clone-test ' + name, () =>
      this.options.selfHeal().runWithHealing(test.command, context.onProgress, {
        verifier,
        firstRun: 'verifier',
        commit: 'defer',
        verifyCommand: test.command,
        checkPatch: (contents, original, file) => this.options.checkPatch(contents, original, file),
      }),
    );
    const runs = (heal.sandbox ?? []).map(describeCloneRun).join(NL);
    this.audit({ type: 'clone_test', actor: context.owner === undefined ? 'local' : String(context.owner), target: name, outcome: heal.success ? 'success' : 'failure', detail: { runs: heal.sandbox?.length ?? 0, pending: heal.pending?.length ?? 0, stopped: heal.stoppedBecause } });
    if (!heal.success) {
      return { status: 'tool_result', tool: 'clonetest', description: 'Clone-and-test ' + name + ': no fix passed (' + heal.stoppedBecause + ')', text: runs + NL + 'Nothing was written to the real workspace.', isError: true };
    }
    const pending = heal.pending ?? [];
    if (pending.length === 0) {
      return { status: 'tool_result', tool: 'clonetest', description: 'Clone-and-test ' + name + ': passes in a clean copy', text: runs + NL + 'It already passes in a copy; there is nothing to fix.', isError: false };
    }
    const files = pending.map((patch) => patch.relativePath);
    const reasons = ['apply to the real one: the fix passed in a copy of the workspace and changes ' + files.length + ' file(s): ' + files.join(', ')];
    const approval = this.cloneApprovals.create({ service: name, pending, command: test.command }, reasons, context.owner, context.delegates ?? []);
    return {
      status: 'approval_required',
      approvalId: approval.id,
      command: 'apply the tested fix for ' + name + ' (' + files.join(', ') + ')',
      description: 'Clone-and-test ' + name + ' passed in a copy: ' + pending.map((patch) => patch.explanation).join('; ').slice(0, 300) + NL + runs,
      isDestructive: false,
      expiresAt: approval.expiresAt,
      reasons,
    };
  }

  private applyClone(subject: CloneSubject, owner: ApprovalOwner | undefined): CommandResult {
    const committed = this.options.selfHeal().commitPending(subject.pending);
    if (typeof committed === 'string') return { status: 'rejected', reason: committed };
    const checkpoint = this.recordPatches(committed, owner, 'Clone-and-test fix for ' + subject.service + ' (' + committed.length + ' file(s))');
    this.audit({ type: 'clone_test', actor: owner === undefined ? 'local' : String(owner), target: subject.service, outcome: 'success', detail: { applied: committed.length } });
    return {
      status: 'tool_result',
      tool: 'clonetest',
      description: 'Applied the tested fix for ' + subject.service,
      text: 'Wrote ' + committed.map((patch) => patch.proposedPath).join(', ') + ' (backed up first).' + (checkpoint === undefined ? '' : NL + 'Undo: /undo ' + checkpoint.id + ' (' + undoLabel(checkpoint).text + ').'),
      isError: false,
    };
  }

  /** Clear every pending approval (daemon stop). */
  clear(): number {
    return this.undoApprovals.clear() + this.cloneApprovals.clear();
  }
}

function text_(description: string, text: string): ToolCallResult {
  return { status: 'tool_result', tool: 'runs', description, text, isError: false };
}

function describeCloneRun(run: SandboxRun): string {
  const base = describeSandboxRun(run);
  return run.replay === undefined ? base : base + ' (' + run.replay.passed + '/' + run.replay.total + ' recorded requests matched' + (run.replay.failures.length === 0 ? '' : ': ' + run.replay.failures.slice(0, 3).join('; ')) + ')';
}

export { createSandbox };
