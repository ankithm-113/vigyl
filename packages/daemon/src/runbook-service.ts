/**
 * The daemon's side of runbooks, the catalog and triage (Month 13).
 *
 * Approvals: a write or destructive step is put to a person through the same
 * ApprovalStore class every other approval uses (owner-scoped, single-use,
 * time-boxed, delegates checked when they act), kept in a store of its own so
 * a runbook token can never be claimed as a shell command or a tool call, and
 * answered through the daemon's ordinary approve()/deny(). The stored subject
 * is the parsed runbook itself, so later steps are exactly what was shown
 * when the run started, even if the file changes meanwhile. An approval that
 * expires simply ends the run: the step is never run.
 *
 * Alerts: each health and log alert is triaged (triage.ts) and matched
 * against runbook triggers. A match is a suggestion with a Run button; the
 * button sends "/runbook run <id>" as the person who pressed it, which takes
 * the same path as typing it. Nothing here starts a run by itself.
 */
import * as path from 'path';
import { ApprovalStore, type ApprovalDelegate, type ApprovalOwner, type PendingApproval } from './hitl';
import { audit, auditApproval } from './audit-log';
import type { McpTool, McpToolCall } from './mcp-guy';
import type { SecurityLayer } from './security';
import type { ApprovalRequiredResult, CommandResult } from './daemon';
import {
  describeAction,
  dryRun,
  formatDryRun,
  formatRunTranscript,
  loadRunbooks,
  matchRunbooks,
  runRunbook,
  runbooksDir,
  summarizeRun,
  type Runbook,
  type RunbookRequest,
  type RunbookRunDeps,
  type RunbookRunOptions,
  type StepOutcome,
} from './runbooks';
import { loadCatalog } from './catalog';
import { journalFor, planResume, type DurableRun, type RunStore } from './durable-runs';
import { DEFAULT_WORKING_HOURS, RepeatCounter, formatTriage, triage, type TriageLevel, type TriageResult, type WorkingHours } from './triage';

const NL = String.fromCharCode(10);

export interface RunbookApprovalSubject {
  runbook: Runbook;
  /** Index of the step waiting for a yes. */
  index: number;
  /** What already ran, for the transcript. */
  done: StepOutcome[];
  /** Part 3 feature 157: the run's record in .vigyl/runs. */
  durableId?: string;
}

export interface RunbookServiceOptions {
  workspaceRoot: string;
  timeoutSeconds: number;
  /** hitl.require_for, read on every run so a config reload is seen. */
  triggers: () => readonly string[];
  security: Pick<SecurityLayer, 'validateCommand' | 'requiresApproval'>;
  findTool(name: string): McpTool | undefined;
  callTool(call: McpToolCall): Promise<{ isError: boolean; text: string }>;
  /** Through the daemon's Executor: its sandbox, blocklist and timeout. */
  runShell(command: string): Promise<{ exitCode: number; output: string }>;
  /** runbooks.suggest; default true. */
  suggest?: boolean;
  hours?: WorkingHours;
  now?: () => number;
  /** Part 3 feature 157: durable per-step state; absent, runs are not resumable after a restart. */
  runStore?: RunStore;
}

export interface HandleContext {
  owner?: ApprovalOwner;
  delegates?: readonly ApprovalDelegate[];
  onProgress: (line: string) => void;
  /** Charge one command; only a real run is charged, not a list or dry run. */
  charge?: () => void;
}

export interface RunbookSuggestion {
  id: string;
  title: string;
  trigger: string;
  alertTitle: string;
}

export interface AlertAssessment {
  triage: TriageResult;
  suggestions: RunbookSuggestion[];
}

/** What triage and matching need from one alert. */
export interface AlertFacts {
  level: TriageLevel;
  title: string;
  text: string;
  service?: string;
  /** Same key, same alert, for counting repeats. */
  key: string;
}

export class RunbookService {
  readonly approvals: ApprovalStore<RunbookApprovalSubject>;
  private readonly stateDir: string;
  private readonly repeats = new RepeatCounter();
  /** One assessment per alert object: Telegram and the app see the same alert, counted once. */
  private readonly assessed = new WeakMap<object, AlertAssessment>();

  constructor(private readonly options: RunbookServiceOptions) {
    this.stateDir = path.join(options.workspaceRoot, '.vigyl');
    this.approvals = new ApprovalStore<RunbookApprovalSubject>(
      options.timeoutSeconds,
      (subject) => 'runbook ' + subject.runbook.id + ' step ' + (subject.runbook.steps[subject.index]?.n ?? subject.index + 1),
    );
  }

  /** "/runbook ..." from any channel. */
  async handle(request: RunbookRequest, context: HandleContext): Promise<CommandResult> {
    if (request.action === 'usage') return { status: 'rejected', reason: request.message };
    const loaded = loadRunbooks(this.options.workspaceRoot);
    if (request.action === 'list') {
      const lines: string[] = [];
      for (const runbook of loaded.runbooks.values()) {
        lines.push(runbook.id + ': ' + runbook.title + ' (' + runbook.steps.length + ' steps' + (runbook.owner === undefined ? '' : ', ' + runbook.owner) + ')');
      }
      for (const skipped of loaded.skipped) lines.push('skipped ' + skipped.file + ': ' + skipped.reason);
      if (lines.length === 0) lines.push('No runbooks yet. Put them in ' + runbooksDir(this.options.workspaceRoot) + ' (docs/RUNBOOKS.md).');
      return { status: 'tool_result', tool: 'runbook', description: 'Runbooks', text: lines.join(NL), isError: false };
    }

    const runbook = loaded.runbooks.get(request.id);
    if (runbook === undefined) {
      const known = [...loaded.runbooks.keys()];
      return {
        status: 'rejected',
        reason:
          'No runbook "' + request.id + '". ' +
          (known.length > 0 ? 'Runbooks: ' + known.join(', ') + '.' : 'None are loaded.') +
          (loaded.skipped.length > 0 ? ' ' + loaded.skipped.length + ' file(s) were skipped as invalid: vigyl runbook list shows why.' : ''),
      };
    }
    if (request.dryRun) {
      const text = formatDryRun(runbook, dryRun(runbook, this.riskContext()));
      return { status: 'tool_result', tool: 'runbook', description: 'Dry run: ' + runbook.title, text, isError: false };
    }
    context.charge?.();
    return this.execute(runbook, context.owner, context.delegates ?? [], context.onProgress, {}, this.durableStart(runbook, context.owner));
  }

  private durableStart(runbook: Runbook, owner: ApprovalOwner | undefined): string | undefined {
    const store = this.options.runStore;
    if (store === undefined) return undefined;
    try {
      const risk = this.riskContext();
      const plan = dryRun(runbook, risk);
      return store.create({
        kind: 'runbook',
        name: runbook.id,
        owner,
        steps: runbook.steps.map((step, index) => ({ name: step.text, risk: plan[index]?.assessment.risk ?? 'destructive' })),
        definition: runbook,
      }).id;
    } catch {
      return undefined;
    }
  }

  /**
   * Part 3 feature 157: continue an interrupted durable run where planResume
   * says. Nothing is pre-approved: a write or destructive step asks again.
   */
  async resumeDurable(run: DurableRun, owner: ApprovalOwner | undefined, delegates: readonly ApprovalDelegate[], onProgress: (line: string) => void): Promise<CommandResult> {
    const runbook = run.definition as Runbook;
    if (runbook === null || typeof runbook !== 'object' || !Array.isArray(runbook.steps)) {
      return { status: 'rejected', reason: 'Run ' + run.id + ' has no runbook definition to resume.' };
    }
    const plan = planResume(run);
    onProgress(plan.summary);
    const done = (run.results as StepOutcome[]).filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.n === 'number').slice(0, plan.startAt);
    return this.execute(runbook, owner, delegates, onProgress, { startAt: plan.startAt, done }, run.id);
  }

  /**
   * Continue after a claimed approval. Runs that one step, then carries on
   * until the next step that needs a person, which gets a new approval for
   * the same requester and delegates.
   */
  async resume(approval: PendingApproval<RunbookApprovalSubject>, approver: ApprovalOwner | undefined, onProgress: (line: string) => void): Promise<CommandResult> {
    const subject = approval.subject;
    const step = subject.runbook.steps[subject.index];
    if (subject.durableId !== undefined && this.options.runStore?.get(subject.durableId)?.status === 'cancelled') {
      return { status: 'rejected', reason: 'That runbook run was cancelled (/runs cancel), so step ' + (step?.n ?? subject.index + 1) + ' does not run.' };
    }
    auditApproval(this.stateDir, 'approval_granted', approver, subject.runbook.id + '#' + (step?.n ?? subject.index + 1), 'success', { runbook: subject.runbook.id });
    return this.execute(subject.runbook, approval.owner ?? approver, approval.delegates ?? [], onProgress, {
      startAt: subject.index,
      approvedIndex: subject.index,
      done: subject.done,
    }, subject.durableId);
  }

  /** Deny a pending runbook step; the run ends there. False when it was not ours or not the caller's. */
  deny(id: string, owner: ApprovalOwner | undefined): boolean {
    const subject = this.approvals.peek(id)?.subject;
    if (!this.approvals.deny(id, owner)) return false;
    if (subject !== undefined) {
      const step = subject.runbook.steps[subject.index];
      audit(this.stateDir, {
        type: 'runbook_step',
        actor: owner === undefined ? 'system' : String(owner),
        target: subject.runbook.id + '#' + (step?.n ?? subject.index + 1),
        outcome: 'denied',
        detail: { runbook: subject.runbook.id, step: step?.n ?? subject.index + 1, status: 'denied' },
      });
    }
    return true;
  }

  private riskContext(): Pick<RunbookRunDeps, 'findTool' | 'triggers' | 'security'> {
    return { findTool: (name) => this.options.findTool(name), triggers: this.options.triggers(), security: this.options.security };
  }

  private async execute(
    runbook: Runbook,
    owner: ApprovalOwner | undefined,
    delegates: readonly ApprovalDelegate[],
    onProgress: (line: string) => void,
    runOptions: RunbookRunOptions,
    durableId?: string,
  ): Promise<CommandResult> {
    let pending: ApprovalRequiredResult | undefined;
    const store = this.options.runStore;
    const journal = store === undefined || durableId === undefined ? undefined : journalFor(store, durableId);
    const deps: RunbookRunDeps = {
      ...this.riskContext(),
      ...(journal === undefined ? {} : { journal }),
      runShell: (command) => this.options.runShell(command),
      callTool: (call) => this.options.callTool(call),
      audit: (input) => audit(this.stateDir, input),
      actor: owner === undefined ? 'system' : String(owner),
      onProgress,
      requestApproval: async (request) => {
        const { step, assessment } = request;
        const reasons = ['runbook step ' + step.n + ' is ' + assessment.risk + ', and only read steps run without a person', ...assessment.reasons];
        const approval = this.approvals.create({ runbook, index: request.index, done: [...request.done], ...(durableId === undefined ? {} : { durableId }) }, reasons, owner, delegates);
        auditApproval(this.stateDir, 'approval_requested', owner, runbook.id + '#' + step.n, 'pending', { runbook: runbook.id, risk: assessment.risk, reasons: reasons.slice(0, 5) });
        const before = request.done.filter((outcome) => outcome.status === 'ok').length;
        pending = {
          status: 'approval_required',
          approvalId: approval.id,
          command: describeAction(step.action),
          description:
            'Runbook ' + runbook.id + ', step ' + step.n + ' of ' + runbook.steps.length + ' (' + assessment.risk + '): ' + step.text +
            (before > 0 ? ' (' + before + ' earlier step(s) ran)' : ''),
          isDestructive: assessment.risk === 'destructive',
          expiresAt: approval.expiresAt,
          reasons,
        };
        return 'pending';
      },
    };
    const result = await runRunbook(runbook, deps, runOptions);
    if (store !== undefined && durableId !== undefined) {
      try {
        store.update(durableId, (run) => {
          run.status = result.status === 'pending' ? 'waiting' : result.status === 'done' ? 'done' : result.status === 'failed' ? 'failed' : 'stopped';
        });
      } catch {
        // the run's outcome stands either way
      }
    }
    if (result.status === 'pending' && pending !== undefined) return pending;
    return {
      status: 'tool_result',
      tool: 'runbook',
      description: summarizeRun(runbook, result),
      text: formatRunTranscript(runbook, result),
      isError: result.status !== 'done',
    };
  }

  // -------------------------------------------------------------------------
  // Alerts
  // -------------------------------------------------------------------------

  /**
   * Triage one alert and find runbooks for it. Keyed by the alert object, so
   * the Telegram path and the app path, which see the same object, count one
   * firing and give the same answer.
   */
  assessAlert(alert: object, facts: AlertFacts): AlertAssessment {
    const cached = this.assessed.get(alert);
    if (cached !== undefined) return cached;
    const now = this.options.now?.() ?? Date.now();
    const catalog = loadCatalog(this.options.workspaceRoot);
    const repeats = this.repeats.note(facts.key, now);
    const result = triage(
      { level: facts.level, key: facts.key, ...(facts.service === undefined ? {} : { service: facts.service }) },
      {
        ...(catalog.ok ? { catalog: catalog.catalog } : {}),
        repeats24h: repeats,
        now: new Date(now),
        hours: this.options.hours ?? DEFAULT_WORKING_HOURS,
      },
    );
    const suggestions =
      this.options.suggest === false
        ? []
        : matchRunbooks(facts.title + NL + facts.text, loadRunbooks(this.options.workspaceRoot).runbooks.values()).map((match) => ({
            id: match.runbook.id,
            title: match.runbook.title,
            trigger: match.trigger,
            alertTitle: facts.title,
          }));
    const assessment = { triage: result, suggestions };
    this.assessed.set(alert, assessment);
    return assessment;
  }

  /** Drop pending approvals (daemon stop). */
  clear(): number {
    return this.approvals.clear();
  }
}

/** The line added to an alert's text: severity first, so a banner shows it. */
export function alertTriageText(assessment: AlertAssessment): string {
  const lines = ['Triage: ' + formatTriage(assessment.triage)];
  for (const suggestion of assessment.suggestions) {
    lines.push('Suggested runbook: ' + suggestion.id + ' (' + suggestion.title + '), matched "' + suggestion.trigger + '". Send /runbook run ' + suggestion.id + ' to start it; it asks before any write step.');
  }
  return lines.join(NL);
}
