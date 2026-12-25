/**
 * Model and prompt rollouts (part 3 feature 187).
 *
 * "/rollout start <model_group> <new_deployment> 10,25,50,100" moves traffic
 * in one LiteLLM model group to a new deployment (a new model, or the same
 * model with a new prompt behind its own deployment) one step at a time, the
 * canary pattern (canary.ts) applied to models:
 *
 *   - Every step is an approval; the final 100% step is destructive (approve
 *     it in the app). Vigyl NEVER promotes on its own: when a watch ends it
 *     proposes the next step and waits.
 *   - Between steps it compares the new model with the old one over the same
 *     window, from the LLM app monitor (feature 184): cost per request, error
 *     rate and the quality score. A regression proposes a roll back; nothing
 *     is changed until a person approves it. Too little traffic to judge is
 *     said plainly in the proposal.
 *   - The weights of every deployment in the group are read at start
 *     (aigateway_models) and kept. A roll back is one approval and writes
 *     exactly those weights back (aigateway_set_weights).
 *   - manual mode (feature flags, or a gateway Vigyl cannot drive: Vigyl's
 *     flag servers only toggle, they have no percentage): each step says
 *     what to set, and the tap means "done, start watching".
 *
 * A promote is refused during a deploy freeze unless an override was
 * approved; a roll back never is.
 */
import type { ModelRolloutConfig } from './ai-ops-config';
import { extractJson } from './k8s-playbooks';
import type { LlmStats, LlmStatsFilter } from './llm-app-monitor';
import { toolGate, type McpTool, type McpToolCall } from './mcp-guy';
import { parseSteps } from './canary';

const NL = String.fromCharCode(10);
const NAME = new RegExp('^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,127}$');

export type RolloutMode = 'litellm' | 'manual';

export interface RolloutStart {
  group: string;
  deployment: string;
  steps: number[];
  mode?: RolloutMode;
  /** Model names as they appear on the app spans, when they differ from the deployments. */
  model?: string;
  baselineModel?: string;
}

export type RolloutCommand =
  | { action: 'start'; start: RolloutStart }
  | { action: 'status' }
  | { action: 'abort' }
  | { action: 'resume' }
  | { action: 'apps' }
  | { action: 'usage'; message: string };

export const ROLLOUT_USAGE =
  'Usage: /rollout start <model_group> <new deployment id> <percent steps, e.g. 10,25,50,100> [--mode litellm|manual] [--model <span model>] [--baseline-model <span model>], /rollout status, /rollout abort, /rollout resume. /llmapps shows the apps calling models.';

export function parseRolloutCommand(text: string): RolloutCommand | undefined {
  const trimmed = text.trim();
  if (trimmed === '/llmapps') return { action: 'apps' };
  if (trimmed !== '/rollout' && !trimmed.startsWith('/rollout ')) return undefined;
  const parts = trimmed.split(' ').filter((p) => p !== '');
  const verb = parts[1];
  if (verb === undefined || (verb === 'status' && parts.length === 2)) return { action: 'status' };
  if (verb === 'abort' && parts.length === 2) return { action: 'abort' };
  if (verb === 'resume' && parts.length === 2) return { action: 'resume' };
  if (verb !== 'start' || parts.length < 5) return { action: 'usage', message: ROLLOUT_USAGE };
  const steps = parseSteps(parts[4]!);
  if (!NAME.test(parts[2]!) || !NAME.test(parts[3]!) || steps === undefined) return { action: 'usage', message: ROLLOUT_USAGE };
  const start: RolloutStart = { group: parts[2]!, deployment: parts[3]!, steps };
  for (let i = 5; i < parts.length; i += 2) {
    const flag = parts[i];
    const value = parts[i + 1];
    if (value === undefined) return { action: 'usage', message: ROLLOUT_USAGE };
    if (flag === '--mode' && (value === 'litellm' || value === 'manual')) start.mode = value;
    else if (flag === '--model' && NAME.test(value)) start.model = value;
    else if (flag === '--baseline-model' && NAME.test(value)) start.baselineModel = value;
    else return { action: 'usage', message: ROLLOUT_USAGE };
  }
  return { action: 'start', start };
}

export type RolloutSubject =
  | { kind: 'rollout_step'; runId: string; index: number; percent: number; final: boolean }
  | { kind: 'rollout_rollback'; runId: string };

export interface Deployment {
  id: string;
  model: string;
  /** The weight before the rollout; null when LiteLLM had none set (it then counts as 1). */
  weight: number | null;
}

export interface RolloutRun {
  id: string;
  group: string;
  deployment: string;
  mode: RolloutMode;
  steps: number[];
  applied: number;
  state: 'awaiting_step' | 'watching' | 'done' | 'rolled_back' | 'stopped';
  /** Every deployment of the group as it was at start: what a roll back restores. */
  previous: Deployment[];
  newModels: string[];
  oldModels: string[];
  watchStartedAt?: number;
  pendingApprovalId?: string;
  log: string[];
}

export interface RolloutHub {
  findTool(name: string): McpTool | undefined;
  callTool(call: McpToolCall): Promise<{ text: string; isError: boolean }>;
}

export interface RolloutAsk {
  approvalId: string;
  result: unknown;
}

export interface RolloutDeps {
  hub: RolloutHub;
  config: () => ModelRolloutConfig;
  triggers: readonly string[];
  /** The LLM app monitor's stats; undefined when llm_apps is off (every step is then unmeasured). */
  stats?: (filter: LlmStatsFilter) => LlmStats;
  ask(subject: RolloutSubject, command: string, description: string, isDestructive: boolean): RolloutAsk;
  propose(title: string, text: string, ask?: RolloutAsk): void;
  freezeBlock(target: string): string | undefined;
  audit(event: string, run: RolloutRun, outcome: 'success' | 'failure' | 'denied' | 'pending', detail?: Record<string, unknown>): void;
  now?: () => number;
  timers?: boolean;
  newId?: () => string;
}

/** The weights for `percent` on the new deployment; the others share the rest as they did before. */
export function stepWeights(run: Pick<RolloutRun, 'previous' | 'deployment'>, percent: number): Record<string, number> {
  const others = run.previous.filter((d) => d.id !== run.deployment);
  const total = others.reduce((s, d) => s + (d.weight ?? 1), 0);
  const out: Record<string, number> = { [run.deployment]: percent };
  for (const d of others) out[d.id] = total > 0 ? Math.round(((100 - percent) * (d.weight ?? 1) / total) * 100) / 100 : 0;
  return out;
}

export function restoreWeights(run: Pick<RolloutRun, 'previous'>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of run.previous) out[d.id] = d.weight ?? 1;
  return out;
}

const shortModel = (model: string): string => model.split('/').pop() ?? model;

export class ModelRolloutRunner {
  private run: RolloutRun | undefined;
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private seq = 0;

  constructor(private readonly deps: RolloutDeps) {}

  get current(): RolloutRun | undefined {
    return this.run;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** A read-only tool call; anything that would need approval is refused here. */
  private async read(tool: string, args: Record<string, unknown>): Promise<unknown> {
    const known = this.deps.hub.findTool(tool);
    if (known === undefined) return undefined;
    const call: McpToolCall = { tool, serverId: known.serverId, args, description: 'Rollout read' };
    if (toolGate(known, call, this.deps.triggers).needsApproval) return undefined;
    const result = await this.deps.hub.callTool(call);
    return result.isError ? undefined : extractJson(result.text);
  }

  async start(start: RolloutStart): Promise<{ ok: true; ask: RolloutAsk; run: RolloutRun } | { ok: false; message: string }> {
    if (this.run !== undefined && (this.run.state === 'awaiting_step' || this.run.state === 'watching')) {
      return { ok: false, message: 'A rollout of ' + this.run.group + ' is already running. /rollout status, or /rollout abort.' };
    }
    let previous: Deployment[] = [];
    let mode: RolloutMode = start.mode ?? 'litellm';
    if (mode === 'litellm') {
      const res = (await this.read('aigateway_models', { model_group: start.group })) as { deployments?: unknown } | undefined;
      if (res === undefined) {
        if (start.mode === 'litellm') return { ok: false, message: 'No connected aigateway server answered aigateway_models; start it, or use --mode manual.' };
        mode = 'manual';
      } else {
        previous = (Array.isArray(res.deployments) ? res.deployments : []).map((d) => {
          const o = (d ?? {}) as Record<string, unknown>;
          return { id: String(o.deployment_id ?? ''), model: String(o.model ?? ''), weight: typeof o.weight === 'number' ? o.weight : null };
        }).filter((d) => d.id !== '');
        if (!previous.some((d) => d.id === start.deployment)) return { ok: false, message: 'Model group ' + start.group + ' has no deployment ' + start.deployment + '. Add it in LiteLLM with weight 0 first (aigateway_models lists the ids).' };
        if (previous.length < 2) return { ok: false, message: 'Model group ' + start.group + ' has only the new deployment; there is nothing to roll out from.' };
      }
    }
    const fresh = previous.find((d) => d.id === start.deployment);
    const newModels = start.model !== undefined ? [start.model] : fresh === undefined ? [start.deployment] : [fresh.model, shortModel(fresh.model)];
    const oldModels = start.baselineModel !== undefined ? [start.baselineModel]
      : previous.filter((d) => d.id !== start.deployment).flatMap((d) => [d.model, shortModel(d.model)]).filter((m) => !newModels.includes(m));
    this.seq += 1;
    const run: RolloutRun = {
      id: this.deps.newId?.() ?? 'ro_' + this.now().toString(36) + '_' + this.seq,
      group: start.group, deployment: start.deployment, mode, steps: start.steps, applied: -1, state: 'awaiting_step',
      previous, newModels: [...new Set(newModels)], oldModels: [...new Set(oldModels)], log: [],
    };
    this.run = run;
    run.log.push('Started in ' + mode + ' mode, steps ' + run.steps.join(', ') + '%' + (mode === 'litellm' ? '; previous weights ' + JSON.stringify(restoreWeights(run)) : '') + '.');
    this.deps.audit('rollout_started', run, 'pending', { mode, steps: run.steps, previous: restoreWeights(run) });
    return { ok: true, ask: this.askStep(run), run };
  }

  private askStep(run: RolloutRun): RolloutAsk {
    const index = run.applied + 1;
    const percent = run.steps[index]!;
    const final = index === run.steps.length - 1;
    const what = run.mode === 'litellm'
      ? 'Set the LiteLLM weights of ' + run.group + ' to ' + JSON.stringify(stepWeights(run, percent)) + ' (about ' + percent + '% to ' + run.deployment + ')'
      : 'Send ' + percent + '% of ' + run.group + ' traffic to ' + run.deployment + ' yourself (flag or gateway), then tap to start watching';
    const ask = this.deps.ask(
      { kind: 'rollout_step', runId: run.id, index, percent, final },
      'rollout ' + run.group + ' -> ' + run.deployment + ' ' + percent + '%',
      what + '. Vigyl then compares cost, errors and quality for ' + this.deps.config().watch_minutes + ' minutes.' + (final ? ' This is the final promote.' : ''),
      final,
    );
    run.pendingApprovalId = ask.approvalId;
    run.state = 'awaiting_step';
    return ask;
  }

  private askRollback(run: RolloutRun): RolloutAsk {
    const ask = this.deps.ask(
      { kind: 'rollout_rollback', runId: run.id },
      'rollout ' + run.group + ' roll back',
      run.mode === 'litellm' ? 'Restore the weights of ' + run.group + ' from before the rollout: ' + JSON.stringify(restoreWeights(run)) + '.' : 'Move all of ' + run.group + ' back to the old model yourself, then tap to record it.',
      false,
    );
    run.pendingApprovalId = ask.approvalId;
    return ask;
  }

  private async setWeights(run: RolloutRun, weights: Record<string, number>, description: string): Promise<string | undefined> {
    const known = this.deps.hub.findTool('aigateway_set_weights');
    if (known === undefined) return 'No connected server offers aigateway_set_weights.';
    const result = await this.deps.hub.callTool({ tool: 'aigateway_set_weights', serverId: known.serverId, args: { model_group: run.group, weights }, description });
    return result.isError ? 'aigateway_set_weights failed: ' + result.text.slice(0, 300) : undefined;
  }

  private percent(run: RolloutRun): number {
    return run.applied < 0 ? 0 : run.steps[run.applied]!;
  }

  async approveStep(subject: Extract<RolloutSubject, { kind: 'rollout_step' }>, actor: string): Promise<{ ok: boolean; message: string }> {
    const run = this.run;
    if (run === undefined || run.id !== subject.runId || run.state !== 'awaiting_step' || subject.index !== run.applied + 1) {
      return { ok: false, message: 'That rollout step is no longer the next one. /rollout status shows where it stands.' };
    }
    run.pendingApprovalId = undefined;
    const blocked = this.deps.freezeBlock('rollout ' + run.group + ' ' + subject.percent + '%');
    if (blocked !== undefined) {
      this.deps.audit('rollout_step', run, 'denied', { percent: subject.percent, freeze: true, by: actor });
      return { ok: false, message: blocked + ' The rollout stays at ' + this.percent(run) + '%; /rollout resume asks again.' };
    }
    if (run.mode === 'litellm') {
      const failure = await this.setWeights(run, stepWeights(run, subject.percent), 'Rollout step ' + subject.percent + '%');
      if (failure !== undefined) {
        run.state = 'stopped';
        run.log.push('Step ' + subject.percent + '% failed: ' + failure);
        this.deps.audit('rollout_step', run, 'failure', { percent: subject.percent, by: actor });
        return { ok: false, message: 'The ' + subject.percent + '% step failed (' + failure + '). /rollout abort proposes a roll back to the weights from before.' };
      }
    }
    run.applied = subject.index;
    run.log.push('Step ' + subject.percent + '% applied by ' + actor + '.');
    this.deps.audit('rollout_step', run, 'success', { percent: subject.percent, final: subject.final, by: actor });
    this.startWatch(run);
    return { ok: true, message: (run.mode === 'manual' ? 'Recorded ' : 'Moved ') + run.group + ' to ' + subject.percent + '% on ' + run.deployment + '. Watching cost, errors and quality for ' + this.deps.config().watch_minutes + ' minutes; Vigyl proposes the next step or a roll back then.' };
  }

  async approveRollback(subject: Extract<RolloutSubject, { kind: 'rollout_rollback' }>, actor: string): Promise<{ ok: boolean; message: string }> {
    const run = this.run;
    if (run === undefined || run.id !== subject.runId || run.state === 'rolled_back') return { ok: false, message: 'That rollout is not running any more.' };
    this.stopWatch();
    run.pendingApprovalId = undefined;
    if (run.mode === 'litellm') {
      const failure = await this.setWeights(run, restoreWeights(run), 'Rollout roll back');
      if (failure !== undefined) {
        run.state = 'stopped';
        this.deps.audit('rollout_rollback', run, 'failure', { by: actor });
        return { ok: false, message: 'The roll back failed (' + failure + '). Set these weights by hand: ' + JSON.stringify(restoreWeights(run)) + '.' };
      }
    }
    run.state = 'rolled_back';
    run.log.push('Rolled back by ' + actor + '.');
    this.deps.audit('rollout_rollback', run, 'success', { by: actor, restored: restoreWeights(run) });
    return { ok: true, message: run.mode === 'manual' ? 'Recorded the roll back of ' + run.group + '.' : 'Restored the weights of ' + run.group + ' from before the rollout.' };
  }

  private startWatch(run: RolloutRun): void {
    run.state = 'watching';
    run.watchStartedAt = this.now();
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

  /** New against old over the same window: the reason it regressed, or undefined. */
  regression(fresh: LlmStats, old: LlmStats): string | undefined {
    const cfg = this.deps.config();
    if (fresh.costPerRequest !== undefined && old.costPerRequest !== undefined && old.costPerRequest > 0 && fresh.costPerRequest >= old.costPerRequest * cfg.max_cost_ratio) {
      return 'the new model costs ' + (fresh.costPerRequest / old.costPerRequest).toFixed(1) + 'x the old one per request';
    }
    if (fresh.errors > 0 && fresh.errorRate >= Math.max(old.errorRate, 0.01) * cfg.max_error_ratio) {
      return 'the new model fails ' + (fresh.errorRate * 100).toFixed(1) + '% of calls against ' + (old.errorRate * 100).toFixed(1) + '%';
    }
    if (fresh.quality !== undefined && old.quality !== undefined && old.quality - fresh.quality > cfg.max_quality_drop) {
      return 'its quality score is ' + fresh.quality.toFixed(2) + ' against ' + old.quality.toFixed(2);
    }
    return undefined;
  }

  /** The two sides of the watch so far; undefined when there is no monitor. */
  measure(run: RolloutRun): { fresh: LlmStats; old: LlmStats } | undefined {
    if (this.deps.stats === undefined) return undefined;
    const since = run.watchStartedAt ?? this.now();
    return { fresh: this.deps.stats({ models: run.newModels, since }), old: this.deps.stats({ models: run.oldModels, since }) };
  }

  /** One watch reading; at the end of the watch, the proposal. Never applies anything. */
  async tick(): Promise<void> {
    const run = this.run;
    if (run === undefined || run.state !== 'watching' || this.ticking) return;
    this.ticking = true;
    try {
      const cfg = this.deps.config();
      const m = this.measure(run);
      const enough = m !== undefined && m.fresh.requests >= cfg.min_requests;
      const why = enough ? this.regression(m.fresh, m.old) : undefined;
      if (why !== undefined) {
        this.stopWatch();
        run.state = 'awaiting_step';
        run.log.push('Regression at ' + this.percent(run) + '%: ' + why + '.');
        this.deps.audit('rollout_regression', run, 'pending', { percent: this.percent(run), why });
        this.deps.propose('Rollout regression: ' + run.group, 'At ' + this.percent(run) + '% on ' + run.deployment + ', ' + why + '. Vigyl proposes a roll back to the weights from before; nothing was changed.', this.askRollback(run));
        return;
      }
      if (this.now() - (run.watchStartedAt ?? this.now()) < cfg.watch_minutes * 60_000) return;
      this.stopWatch();
      const measured = m === undefined
        ? ' (llm_apps is off, so nothing was measured)'
        : enough ? ' (new: ' + m.fresh.requests + ' calls, errors ' + (m.fresh.errorRate * 100).toFixed(1) + '%' + (m.fresh.costPerRequest === undefined ? '' : ', $' + m.fresh.costPerRequest.toFixed(4) + ' per call') + (m.fresh.quality === undefined ? '' : ', quality ' + m.fresh.quality.toFixed(2)) + ')'
          : ' (only ' + m.fresh.requests + ' calls reached the new model, fewer than ' + cfg.min_requests + ': not enough to judge)';
      if (run.applied === run.steps.length - 1) {
        run.state = 'done';
        run.log.push('Watched the final step' + measured + '; done.');
        this.deps.audit('rollout_done', run, 'success');
        this.deps.propose('Rollout complete: ' + run.group, run.deployment + ' takes all of ' + run.group + ' and held for ' + cfg.watch_minutes + ' minutes' + measured + '.');
        return;
      }
      const next = run.steps[run.applied + 1]!;
      this.deps.propose('Rollout step held: ' + run.group, run.deployment + ' held at ' + this.percent(run) + '% for ' + cfg.watch_minutes + ' minutes' + measured + '. Vigyl proposes the next step, ' + next + '%; it waits for your tap.', this.askStep(run));
    } finally {
      this.ticking = false;
    }
  }

  abort(): { ok: true; ask: RolloutAsk } | { ok: false; message: string } {
    const run = this.run;
    if (run === undefined || run.state === 'done' || run.state === 'rolled_back') return { ok: false, message: 'No rollout is running.' };
    this.stopWatch();
    run.state = 'awaiting_step';
    return { ok: true, ask: this.askRollback(run) };
  }

  resume(): { ok: true; ask: RolloutAsk } | { ok: false; message: string } {
    const run = this.run;
    if (run === undefined || run.state === 'done' || run.state === 'rolled_back') return { ok: false, message: 'No rollout is running.' };
    if (run.state === 'watching') return { ok: false, message: 'The rollout is being watched; Vigyl proposes the next step when the watch ends.' };
    if (run.applied === run.steps.length - 1) return { ok: false, message: 'The rollout is already at 100%.' };
    return { ok: true, ask: this.askStep(run) };
  }

  status(): string {
    const run = this.run;
    if (run === undefined) return 'No rollout has run since the daemon started.';
    return [
      'Rollout ' + run.group + ' -> ' + run.deployment + ' (' + run.mode + ' mode): ' + run.state + ', at ' + this.percent(run) + '%, steps ' + run.steps.join(', ') + '%.',
      ...run.log.slice(-10).map((entry) => '- ' + entry),
    ].join(NL);
  }

  stop(): void {
    this.stopWatch();
  }
}
