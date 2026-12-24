/**
 * Canary and blue-green helper (part 2, feature 89).
 *
 * "/canary start <service> 10,25,50,100" walks a gradual rollout one step at
 * a time. Every step is a human tap: Vigyl proposes the step, a person
 * approves it, Vigyl applies it, watches the error rate for
 * dev_workflow.canary.watch_minutes, and then proposes the next step, or a
 * roll back when the error rate regressed. Nothing is ever promoted on a timer
 * or on the model's word (correction X-9: promote and roll back are proposals
 * a person approves).
 *
 * Risk: an intermediate step is `write`; the final 100% promote is
 * `destructive`, so only the Vigyl app can approve it (the channel rule). A
 * roll back is `write`: it sends traffic back to the version that served all
 * of it minutes ago, and an abort must be quick to reach.
 *
 * Three modes, chosen at start (or with --mode):
 *   argo    the cluster has Argo Rollouts and a Rollout named <service>: each
 *           step is k8s_argo_promote (the Rollout's own setWeight steps set
 *           the weights), the final one k8s_argo_promote_full, a roll back
 *           k8s_argo_abort;
 *   k8s     two Deployments, <service> (stable) and <service>-canary, behind
 *           one Service whose selector matches both: the weight is the share
 *           of pods, set with k8s_scale on both (the total stays the same);
 *   manual  no cluster access: each step says what to change, and the tap
 *           means "done, start watching".
 *
 * The health readings are the deploy watch's sources (Prometheus or Datadog
 * error rate, service probes). A promote is refused during a deploy freeze
 * unless an override was approved; a roll back never is.
 */
import type { HealthReading, HealthSource } from './deploy-watch';
import { ERROR_RATE_FLOOR } from './deploy-watch';
import type { DevWorkflowConfig } from './dev-workflow-config';
import type { ServiceStatus } from './health';
import { extractJson } from './k8s-playbooks';
import { toolGate, type McpTool, type McpToolCall } from './mcp-guy';

const NL = String.fromCharCode(10);
const NAME = new RegExp('^[a-z0-9]([-a-z0-9]{0,51}[a-z0-9])?$');

export type CanaryMode = 'argo' | 'k8s' | 'manual';

export interface CanaryStart {
  service: string;
  steps: number[];
  mode?: CanaryMode;
  namespace?: string;
}

export type CanaryCommand =
  | { action: 'start'; start: CanaryStart }
  | { action: 'status' }
  | { action: 'abort' }
  | { action: 'resume' }
  | { action: 'usage'; message: string };

export const CANARY_USAGE =
  'Usage: /canary start <service> <percent steps, e.g. 10,25,50,100> [--mode argo|k8s|manual] [--namespace <ns>], /canary status, /canary abort, /canary resume.';

/** "10,25,50,100": rising whole percentages ending at 100. */
export function parseSteps(text: string): number[] | undefined {
  const parts = text.split(',').map((p) => p.trim());
  if (parts.length < 1 || parts.length > 10) return undefined;
  const steps: number[] = [];
  for (const part of parts) {
    if (!new RegExp('^[0-9]{1,3}$').test(part)) return undefined;
    const value = Number(part);
    if (value < 1 || value > 100) return undefined;
    if (steps.length > 0 && value <= steps[steps.length - 1]!) return undefined;
    steps.push(value);
  }
  return steps[steps.length - 1] === 100 ? steps : undefined;
}

export function parseCanaryCommand(text: string): CanaryCommand | undefined {
  const trimmed = text.trim();
  if (trimmed !== '/canary' && !trimmed.startsWith('/canary ')) return undefined;
  const parts = trimmed.split(' ').filter((p) => p !== '');
  const verb = parts[1];
  if (verb === undefined || verb === 'status') return { action: 'status' };
  if (verb === 'abort' && parts.length === 2) return { action: 'abort' };
  if (verb === 'resume' && parts.length === 2) return { action: 'resume' };
  if (verb !== 'start' || parts.length < 4) return { action: 'usage', message: CANARY_USAGE };
  const service = parts[2]!;
  const steps = parseSteps(parts[3]!);
  if (!NAME.test(service) || steps === undefined) return { action: 'usage', message: CANARY_USAGE };
  const start: CanaryStart = { service, steps };
  for (let i = 4; i < parts.length; i += 2) {
    const flag = parts[i];
    const value = parts[i + 1];
    if (value === undefined) return { action: 'usage', message: CANARY_USAGE };
    if (flag === '--mode' && (value === 'argo' || value === 'k8s' || value === 'manual')) start.mode = value;
    else if (flag === '--namespace' && NAME.test(value)) start.namespace = value;
    else return { action: 'usage', message: CANARY_USAGE };
  }
  return { action: 'start', start };
}

/** What the approval store holds for one canary decision. */
export type CanarySubject =
  | { kind: 'canary_step'; runId: string; index: number; percent: number; final: boolean }
  | { kind: 'canary_rollback'; runId: string };

export interface CanaryRun {
  id: string;
  service: string;
  namespace?: string;
  mode: CanaryMode;
  steps: number[];
  /** The index of the last applied step; -1 before the first. */
  applied: number;
  state: 'awaiting_step' | 'watching' | 'done' | 'rolled_back' | 'stopped';
  /** k8s mode: the pods there are in all, read at start. */
  total?: number;
  baseline: HealthReading;
  watchStartedAt?: number;
  /** Probe names that failed in the last reading, for "twice in a row". */
  lastFailing?: string[];
  /** The approval waiting for a tap, if any. */
  pendingApprovalId?: string;
  log: string[];
}

export interface CanaryHub {
  findTool(name: string): McpTool | undefined;
  callTool(call: McpToolCall): Promise<{ text: string; isError: boolean }>;
}

export interface AskResult {
  approvalId: string;
  /** The result to hand back to the person (approval_required). */
  result: unknown;
}

export interface CanaryDeps {
  hub: CanaryHub;
  sources: readonly HealthSource[];
  config: () => DevWorkflowConfig['canary'];
  triggers: readonly string[];
  /** Put a decision in the approval store; the returned id is what a tap claims. */
  ask(subject: CanarySubject, command: string, description: string, isDestructive: boolean): AskResult;
  /** A proposal for whoever watches: Telegram, the app, Slack. */
  propose(title: string, text: string, ask?: AskResult): void;
  /** The deploy freeze: a reason when a promote may not run now. */
  freezeBlock(target: string): string | undefined;
  audit(event: string, run: CanaryRun, outcome: 'success' | 'failure' | 'denied' | 'pending', detail?: Record<string, unknown>): void;
  now?: () => number;
  /** Tests drive the watch with tick(); the daemon lets the runner set its own timer. */
  timers?: boolean;
  newId?: () => string;
}

export class CanaryRunner {
  private run: CanaryRun | undefined;
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private seq = 0;

  constructor(private readonly deps: CanaryDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  get current(): CanaryRun | undefined {
    return this.run;
  }

  /** Read-only tool calls only; anything else is refused here. */
  private async read(tool: string, args: Record<string, unknown>): Promise<unknown> {
    const known = this.deps.hub.findTool(tool);
    if (known === undefined) return undefined;
    const call: McpToolCall = { tool, serverId: known.serverId, args, description: 'Canary read' };
    if (toolGate(known, call, this.deps.triggers).needsApproval) return undefined;
    const result = await this.deps.hub.callTool(call);
    return result.isError ? undefined : extractJson(result.text);
  }

  private async detect(start: CanaryStart): Promise<{ mode: CanaryMode; total?: number } | string> {
    const ns = start.namespace === undefined ? {} : { namespace: start.namespace };
    if (start.mode === 'manual') return { mode: 'manual' };
    if (start.mode === undefined || start.mode === 'argo') {
      const crd = await this.read('k8s_argo_rollouts_available', {});
      const available = (crd as { available?: unknown } | undefined)?.available === true;
      if (available) {
        const rollout = await this.read('k8s_argo_rollout_status', { rollout: start.service, ...ns });
        if (rollout !== undefined) return { mode: 'argo' };
      }
      if (start.mode === 'argo') return 'Argo Rollouts is not installed, or there is no Rollout named ' + start.service + '.';
    }
    const stable = (await this.read('k8s_get_deployment', { deployment: start.service, ...ns })) as { replicas?: unknown } | undefined;
    const canary = (await this.read('k8s_get_deployment', { deployment: start.service + '-canary', ...ns })) as { replicas?: unknown } | undefined;
    if (stable !== undefined && canary !== undefined) {
      const total = (typeof stable.replicas === 'number' ? stable.replicas : 0) + (typeof canary.replicas === 'number' ? canary.replicas : 0);
      if (total < 2) return 'The deployments ' + start.service + ' and ' + start.service + '-canary have ' + total + ' pod(s) between them; a weighted canary needs at least 2.';
      return { mode: 'k8s', total };
    }
    if (start.mode === 'k8s') return 'There are no deployments ' + start.service + ' and ' + start.service + '-canary to weight between.';
    return { mode: 'manual' };
  }

  private async reading(): Promise<HealthReading> {
    let errorRate: number | undefined;
    const probes: ServiceStatus[] = [];
    for (const source of this.deps.sources) {
      try {
        const r = await source();
        if (r.errorRate !== undefined && errorRate === undefined) errorRate = r.errorRate;
        if (r.probes !== undefined) probes.push(...r.probes);
      } catch {
        // A source that fails gives nothing this time.
      }
    }
    return { ...(errorRate === undefined ? {} : { errorRate }), ...(probes.length === 0 ? {} : { probes }) };
  }

  /** A proposal for the next step of `run`. */
  private askStep(run: CanaryRun): AskResult {
    const index = run.applied + 1;
    const percent = run.steps[index]!;
    const final = index === run.steps.length - 1;
    const ask = this.deps.ask(
      { kind: 'canary_step', runId: run.id, index, percent, final },
      'canary ' + run.service + ' -> ' + percent + '%',
      this.stepDescription(run, percent, final),
      final,
    );
    run.pendingApprovalId = ask.approvalId;
    run.state = 'awaiting_step';
    return ask;
  }

  private askRollback(run: CanaryRun): AskResult {
    const ask = this.deps.ask(
      { kind: 'canary_rollback', runId: run.id },
      'canary ' + run.service + ' roll back',
      this.rollbackDescription(run),
      false,
    );
    run.pendingApprovalId = ask.approvalId;
    return ask;
  }

  private stepDescription(run: CanaryRun, percent: number, final: boolean): string {
    const what = run.mode === 'argo'
      ? (final ? 'Promote the Argo Rollout ' + run.service + ' fully (all traffic to the new version)' : 'Promote the Argo Rollout ' + run.service + ' to its next step')
      : run.mode === 'k8s'
        ? 'Send about ' + percent + '% of ' + run.service + ' traffic to the canary: ' + run.service + '-canary to ' + this.canaryPods(run, percent) + ' pod(s), ' + run.service + ' to ' + (run.total! - this.canaryPods(run, percent))
        : 'Move ' + run.service + ' to ' + percent + '% on the new version yourself, then tap to start watching';
    return what + '. Vigyl then watches the error rate for ' + this.deps.config().watch_minutes + ' minutes.' + (final ? ' This is the final promote.' : '');
  }

  private rollbackDescription(run: CanaryRun): string {
    return run.mode === 'argo'
      ? 'Abort the Argo Rollout ' + run.service + ': traffic goes back to the stable version.'
      : run.mode === 'k8s'
        ? 'Roll back: ' + run.service + ' to ' + run.total + ' pod(s), ' + run.service + '-canary to 0.'
        : 'Move all of ' + run.service + ' back to the stable version yourself, then tap to record it.';
  }

  /** k8s mode: pods for the canary at this percentage; at least one while above 0, all at 100. */
  canaryPods(run: CanaryRun, percent: number): number {
    const total = run.total ?? 0;
    if (percent >= 100) return total;
    return Math.min(total - 1, Math.max(1, Math.round((total * percent) / 100)));
  }

  async start(start: CanaryStart): Promise<{ ok: true; ask: AskResult; run: CanaryRun } | { ok: false; message: string }> {
    if (this.run !== undefined && (this.run.state === 'awaiting_step' || this.run.state === 'watching')) {
      return { ok: false, message: 'A canary for ' + this.run.service + ' is already running. /canary status, or /canary abort.' };
    }
    const detected = await this.detect(start);
    if (typeof detected === 'string') return { ok: false, message: detected };
    this.seq += 1;
    const run: CanaryRun = {
      id: this.deps.newId?.() ?? 'cn_' + this.now().toString(36) + '_' + this.seq,
      service: start.service,
      ...(start.namespace === undefined ? {} : { namespace: start.namespace }),
      mode: detected.mode,
      steps: start.steps,
      applied: -1,
      state: 'awaiting_step',
      ...(detected.total === undefined ? {} : { total: detected.total }),
      baseline: await this.reading(),
      log: [],
    };
    this.run = run;
    run.log.push('Started in ' + run.mode + ' mode, steps ' + run.steps.join(', ') + '%.');
    this.deps.audit('canary_started', run, 'pending', { mode: run.mode, steps: run.steps });
    return { ok: true, ask: this.askStep(run), run };
  }

  private nsArgs(run: CanaryRun): Record<string, unknown> {
    return run.namespace === undefined ? {} : { namespace: run.namespace };
  }

  private async call(tool: string, args: Record<string, unknown>, description: string): Promise<string | undefined> {
    const known = this.deps.hub.findTool(tool);
    if (known === undefined) return 'No connected server offers ' + tool + '.';
    const result = await this.deps.hub.callTool({ tool, serverId: known.serverId, args, description });
    return result.isError ? tool + ' failed: ' + result.text.slice(0, 300) : undefined;
  }

  /** A person approved a step. Applies it and starts the watch. */
  async approveStep(subject: Extract<CanarySubject, { kind: 'canary_step' }>, actor: string): Promise<{ ok: boolean; message: string }> {
    const run = this.run;
    if (run === undefined || run.id !== subject.runId || run.state !== 'awaiting_step' || subject.index !== run.applied + 1) {
      return { ok: false, message: 'That canary step is no longer the next one. /canary status shows where it stands.' };
    }
    run.pendingApprovalId = undefined;
    const blocked = this.deps.freezeBlock('canary ' + run.service + ' ' + subject.percent + '%');
    if (blocked !== undefined) {
      this.deps.audit('canary_step', run, 'denied', { percent: subject.percent, freeze: true, by: actor });
      return { ok: false, message: blocked + ' The canary stays at ' + this.currentPercent(run) + '%; /canary resume asks again.' };
    }
    let failure: string | undefined;
    if (run.mode === 'argo') {
      failure = await this.call(subject.final ? 'k8s_argo_promote_full' : 'k8s_argo_promote', { rollout: run.service, ...this.nsArgs(run) }, 'Canary step ' + subject.percent + '%');
    } else if (run.mode === 'k8s') {
      const canary = this.canaryPods(run, subject.percent);
      // Up first, then down, so the service never has fewer pods than it started with.
      failure = await this.call('k8s_scale', { deployment: run.service + '-canary', replicas: canary, ...this.nsArgs(run) }, 'Canary step ' + subject.percent + '%');
      if (failure === undefined) {
        failure = await this.call('k8s_scale', { deployment: run.service, replicas: run.total! - canary, ...this.nsArgs(run) }, 'Canary step ' + subject.percent + '%');
      }
    }
    if (failure !== undefined) {
      run.state = 'stopped';
      run.log.push('Step ' + subject.percent + '% failed: ' + failure);
      this.deps.audit('canary_step', run, 'failure', { percent: subject.percent, by: actor });
      return { ok: false, message: 'The ' + subject.percent + '% step failed (' + failure + '). Nothing else was changed; /canary abort proposes a roll back.' };
    }
    run.applied = subject.index;
    run.log.push('Step ' + subject.percent + '% applied by ' + actor + '.');
    this.deps.audit('canary_step', run, 'success', { percent: subject.percent, final: subject.final, by: actor });
    this.startWatch(run);
    return { ok: true, message: (run.mode === 'manual' ? 'Recorded ' : 'Moved ') + run.service + ' to ' + subject.percent + '%. Watching the error rate for ' + this.deps.config().watch_minutes + ' minutes; Vigyl proposes the next step or a roll back then.' };
  }

  async approveRollback(subject: Extract<CanarySubject, { kind: 'canary_rollback' }>, actor: string): Promise<{ ok: boolean; message: string }> {
    const run = this.run;
    if (run === undefined || run.id !== subject.runId || run.state === 'rolled_back') return { ok: false, message: 'That canary is not running any more.' };
    this.stopWatch();
    run.pendingApprovalId = undefined;
    let failure: string | undefined;
    if (run.mode === 'argo') failure = await this.call('k8s_argo_abort', { rollout: run.service, ...this.nsArgs(run) }, 'Canary roll back');
    else if (run.mode === 'k8s') {
      failure = await this.call('k8s_scale', { deployment: run.service, replicas: run.total!, ...this.nsArgs(run) }, 'Canary roll back');
      if (failure === undefined) failure = await this.call('k8s_scale', { deployment: run.service + '-canary', replicas: 0, ...this.nsArgs(run) }, 'Canary roll back');
    }
    if (failure !== undefined) {
      run.state = 'stopped';
      this.deps.audit('canary_rollback', run, 'failure', { by: actor });
      return { ok: false, message: 'The roll back failed (' + failure + '). Roll back by hand.' };
    }
    run.state = 'rolled_back';
    run.log.push('Rolled back by ' + actor + '.');
    this.deps.audit('canary_rollback', run, 'success', { by: actor });
    return { ok: true, message: run.mode === 'manual' ? 'Recorded the roll back of ' + run.service + '.' : 'Rolled ' + run.service + ' back to the stable version.' };
  }

  private currentPercent(run: CanaryRun): number {
    return run.applied < 0 ? 0 : run.steps[run.applied]!;
  }

  private startWatch(run: CanaryRun): void {
    run.state = 'watching';
    run.watchStartedAt = this.now();
    run.lastFailing = [];
    if (this.deps.timers === false) return;
    this.stopWatch();
    // Nothing awaits this timer: each tick is self-contained, so unref is safe.
    this.timer = setInterval(() => void this.tick(), this.deps.config().interval_seconds * 1000);
    this.timer.unref?.();
  }

  private stopWatch(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Is this reading a regression against the baseline? The reason, or undefined. */
  regression(run: CanaryRun, reading: HealthReading): string | undefined {
    const ratio = this.deps.config().ratio;
    if (reading.errorRate !== undefined && run.baseline.errorRate !== undefined) {
      const base = Math.max(run.baseline.errorRate, ERROR_RATE_FLOOR);
      if (reading.errorRate >= base * ratio) return 'the error rate is ' + reading.errorRate + ', at least ' + ratio + 'x the ' + run.baseline.errorRate + ' before the canary';
    }
    const wasUp = new Set((run.baseline.probes ?? []).filter((p) => p.up).map((p) => p.name));
    const failing = (reading.probes ?? []).filter((p) => !p.up && wasUp.has(p.name)).map((p) => p.name);
    const twice = failing.filter((name) => run.lastFailing?.includes(name));
    run.lastFailing = failing;
    if (twice.length > 0) return twice.join(', ') + ' failed twice in a row';
    return undefined;
  }

  /** One watch reading; at the end of the watch, the proposal. Never applies anything. */
  async tick(): Promise<void> {
    const run = this.run;
    if (run === undefined || run.state !== 'watching' || this.ticking) return;
    this.ticking = true;
    try {
      const reading = await this.reading();
      const why = this.regression(run, reading);
      if (why !== undefined) {
        this.stopWatch();
        run.state = 'awaiting_step';
        run.log.push('Regression at ' + this.currentPercent(run) + '%: ' + why + '.');
        this.deps.audit('canary_regression', run, 'pending', { percent: this.currentPercent(run), why });
        const ask = this.askRollback(run);
        this.deps.propose('Canary regression: ' + run.service, 'At ' + this.currentPercent(run) + '%, ' + why + '. Vigyl proposes a roll back; nothing was changed.', ask);
        return;
      }
      const elapsed = this.now() - (run.watchStartedAt ?? this.now());
      if (elapsed < this.deps.config().watch_minutes * 60_000) return;
      this.stopWatch();
      const unwatched = this.deps.sources.length === 0 ? ' (no error-rate source is configured, so nothing was measured)' : '';
      if (run.applied === run.steps.length - 1) {
        run.state = 'done';
        run.log.push('Watched the final step' + unwatched + '; done.');
        this.deps.audit('canary_done', run, 'success');
        this.deps.propose('Canary complete: ' + run.service, run.service + ' is at 100% and held for ' + this.deps.config().watch_minutes + ' minutes' + unwatched + '.');
        return;
      }
      const ask = this.askStep(run);
      this.deps.propose(
        'Canary step held: ' + run.service,
        run.service + ' held at ' + this.currentPercent(run) + '% for ' + this.deps.config().watch_minutes + ' minutes' + unwatched + '. Vigyl proposes the next step, ' + run.steps[run.applied + 1] + '%; it waits for your tap.',
        ask,
      );
    } finally {
      this.ticking = false;
    }
  }

  /** "/canary abort": a roll back proposal; nothing runs until it is approved. */
  abort(): { ok: true; ask: AskResult } | { ok: false; message: string } {
    const run = this.run;
    if (run === undefined || run.state === 'done' || run.state === 'rolled_back') return { ok: false, message: 'No canary is running.' };
    this.stopWatch();
    run.state = 'awaiting_step';
    return { ok: true, ask: this.askRollback(run) };
  }

  /** "/canary resume": ask again for the step that is next. */
  resume(): { ok: true; ask: AskResult } | { ok: false; message: string } {
    const run = this.run;
    if (run === undefined || run.state === 'done' || run.state === 'rolled_back') return { ok: false, message: 'No canary is running.' };
    if (run.state === 'watching') return { ok: false, message: 'The canary is being watched; Vigyl proposes the next step when the watch ends.' };
    if (run.applied === run.steps.length - 1) return { ok: false, message: 'The canary is already at 100%.' };
    return { ok: true, ask: this.askStep(run) };
  }

  status(): string {
    const run = this.run;
    if (run === undefined) return 'No canary has run since the daemon started.';
    const lines = [
      'Canary ' + run.service + ' (' + run.mode + ' mode): ' + run.state + ', at ' + this.currentPercent(run) + '%, steps ' + run.steps.join(', ') + '%.',
      ...run.log.slice(-10).map((entry) => '- ' + entry),
    ];
    return lines.join(NL);
  }

  stop(): void {
    this.stopWatch();
  }
}
