/**
 * Deploy watch (Month 11, feature 9): after a deploy succeeds, watch health
 * for a few minutes and, if it regresses, ask a person whether to roll back.
 *
 * Correction X-9 is the whole design: a rollback is also a deploy, so it is a
 * PROPOSAL. This file never calls a tool that changes anything. It produces
 * one notice per deploy, with the matching rollback as an McpToolCall; the
 * daemon puts that call in its tool approval store, and only an approval
 * runs it, through the same path as any other approved tool call.
 *
 * What counts as a deploy: a shell command the supervisor classified as one
 * (or that plainly is one: kubectl apply, helm upgrade, vercel --prod ...),
 * or a successful vercel_redeploy, railway_deploy, argocd_sync, helm_upgrade
 * or k8s_apply.
 *
 * What counts as a regression, against readings taken BEFORE the deploy:
 *   - the error rate (Prometheus or Datadog, when configured) is at least
 *     `ratio` times the pre-deploy baseline;
 *   - a service probe that was up fails twice in a row;
 *   - a probe's latency is at least `ratio` times its baseline twice in a row.
 * Health sources are plain functions, so each is optional and tests pass fakes.
 */
import { logger } from './logger';
import { toolGate, type McpTool, type McpToolCall } from './mcp-guy';
import type { ServiceStatus } from './health';
import { extractJson } from './k8s-playbooks';

/** One health reading. Every part is optional: a source may know only one thing. */
export interface HealthReading {
  /** A fraction or a percentage: only ratios are compared, so the unit does not matter. */
  errorRate?: number;
  probes?: readonly ServiceStatus[];
}

export type HealthSource = () => Promise<HealthReading>;

export const DEPLOY_TOOLS: ReadonlySet<string> = new Set([
  'vercel_redeploy',
  'railway_deploy',
  'argocd_sync',
  'helm_upgrade',
  'k8s_apply',
]);

export interface DeployEvent {
  kind: 'tool' | 'command';
  /** The deploy tool, for kind 'tool'. */
  tool?: string;
  args?: Record<string, unknown>;
  /** What the tool answered: some rollbacks need an id from it. */
  resultText?: string;
  /** The shell command, for kind 'command'. */
  command?: string;
}

export interface RollbackPlan {
  /** The proposed rollback; absent when no connected tool can do it. */
  call?: McpToolCall;
  /** Plain language: what the rollback does, or how to do it by hand. */
  hint: string;
}

export interface RegressionNotice {
  title: string;
  text: string;
  reason: string;
  deploy: DeployEvent;
  rollback: RollbackPlan;
}

/** Below this the baseline error rate counts as this, so 0 -> 0.001 is not "infinitely worse". */
export const ERROR_RATE_FLOOR = 0.01;
/** Readings kept from before a deploy. */
export const BASELINE_READINGS = 5;
/** Failed probes (or slow ones) in a row that count as a regression. */
export const CONSECUTIVE_FAILURES = 2;
/** Latency under this many ms is too small to compare. */
export const LATENCY_FLOOR_MS = 20;

export const DEPLOY_REGRESSION_TITLE = 'Deploy regression detected';

function words(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const char of text) {
    if (char.charCodeAt(0) <= 32) {
      if (current !== '') out.push(current);
      current = '';
    } else current += char;
  }
  if (current !== '') out.push(current);
  return out;
}

/**
 * A deploy command: the supervisor said so, or the command is one of the
 * well-known deploy invocations.
 */
export function isDeployCommand(parsed: { action?: string; command: string }): boolean {
  if (parsed.action === 'deploy') return true;
  const w = words(parsed.command.toLowerCase());
  const has = (a: string, b: string): boolean => {
    const i = w.indexOf(a);
    return i !== -1 && w.slice(i + 1).includes(b);
  };
  return (
    has('kubectl', 'apply') ||
    has('helm', 'upgrade') ||
    has('helm', 'install') ||
    has('vercel', '--prod') ||
    has('railway', 'up') ||
    has('fly', 'deploy') ||
    has('flyctl', 'deploy') ||
    has('argocd', 'sync') ||
    w.includes('deploy')
  );
}

/** What the watch needs from the MCP hub to plan a rollback: reads only. */
export interface RollbackHub {
  findTool(name: string): McpTool | undefined;
  callTool(call: McpToolCall): Promise<{ text: string; isError: boolean }>;
}

function field(text: string | undefined, name: string): unknown {
  if (text === undefined) return undefined;
  const json = extractJson(text);
  return json !== null && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>)[name] : undefined;
}

function stringArg(args: Record<string, unknown> | undefined, name: string): string | undefined {
  const value = args?.[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function call(hub: RollbackHub, tool: string, args: Record<string, unknown>, description: string): McpToolCall | undefined {
  const known = hub.findTool(tool);
  return known === undefined ? undefined : { tool, serverId: known.serverId, args, description };
}

/** The previous ArgoCD history id: the newest is the sync that just happened. */
export function previousHistoryId(text: string): number | undefined {
  const json = extractJson(text);
  const list = Array.isArray(json)
    ? json
    : Array.isArray((json as { history?: unknown })?.history)
      ? (json as { history: unknown[] }).history
      : [];
  const ids = list
    .map((entry) => (entry !== null && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined))
    .filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id >= 0)
    .sort((a, b) => b - a);
  return ids[1];
}

/**
 * The rollback for a deploy. Reads (ArgoCD history) go through toolGate and
 * are skipped unless read-only; nothing that changes anything is called.
 */
export async function planRollback(
  deploy: DeployEvent,
  lastGood: DeployEvent | undefined,
  hub: RollbackHub,
  triggers: readonly string[] = [],
): Promise<RollbackPlan> {
  if (deploy.kind === 'tool') {
    switch (deploy.tool) {
      case 'vercel_redeploy': {
        const good =
          lastGood?.tool === 'vercel_redeploy'
            ? ((field(lastGood.resultText, 'id') as string | undefined) ?? stringArg(lastGood.args, 'deploymentId'))
            : undefined;
        const proposal = good === undefined ? undefined : call(hub, 'vercel_redeploy', { deploymentId: good }, 'Roll back: redeploy ' + good + ', the last deployment that passed its watch.');
        return proposal === undefined
          ? { hint: 'Roll back in Vercel (Instant Rollback): Vigyl knows no earlier deployment that passed its watch.' }
          : { call: proposal, hint: proposal.description };
      }
      case 'railway_deploy':
        return { hint: 'Roll back in Railway (the deployment list, Rollback): railway_deploy can only deploy the latest.' };
      case 'argocd_sync': {
        const name = stringArg(deploy.args, 'name');
        const appNamespace = stringArg(deploy.args, 'app_namespace');
        const history = hub.findTool('argocd_app_history');
        if (name !== undefined && history !== undefined && hub.findTool('argocd_rollback') !== undefined) {
          const args = { name, ...(appNamespace === undefined ? {} : { app_namespace: appNamespace }) };
          const read: McpToolCall = { tool: 'argocd_app_history', serverId: history.serverId, args, description: 'ArgoCD history' };
          if (!toolGate(history, read, triggers).needsApproval) {
            const result = await hub.callTool(read);
            const id = result.isError ? undefined : previousHistoryId(result.text);
            const proposal = id === undefined ? undefined : call(hub, 'argocd_rollback', { ...args, id }, 'Roll back ArgoCD app ' + name + ' to history id ' + id + '.');
            if (proposal !== undefined) return { call: proposal, hint: proposal.description };
          }
        }
        return { hint: 'Roll back with: argocd app rollback ' + (name ?? '<app>') };
      }
      case 'helm_upgrade': {
        const release = stringArg(deploy.args, 'release') ?? (field(deploy.resultText, 'release') as string | undefined);
        const namespace = stringArg(deploy.args, 'namespace') ?? (field(deploy.resultText, 'namespace') as string | undefined);
        const proposal =
          typeof release === 'string'
            ? call(hub, 'helm_rollback', { release, ...(typeof namespace === 'string' ? { namespace } : {}) }, 'Roll back Helm release ' + release + ' to its previous revision.')
            : undefined;
        return proposal === undefined ? { hint: 'Roll back with: helm rollback ' + (release ?? '<release>') } : { call: proposal, hint: proposal.description };
      }
      case 'k8s_apply':
        return k8sUndo(hub, stringArg(deploy.args, 'deployment') ?? deploymentFromApply(deploy.resultText), stringArg(deploy.args, 'namespace'));
      default:
        return { hint: 'Roll back the way this was deployed.' };
    }
  }

  const w = words(deploy.command ?? '');
  const helm = w.indexOf('helm');
  if (helm !== -1 && w[helm + 1] === 'upgrade') {
    const release = w.slice(helm + 2).find((word) => !word.startsWith('-'));
    const proposal = release === undefined ? undefined : call(hub, 'helm_rollback', { release }, 'Roll back Helm release ' + release + ' to its previous revision.');
    if (proposal !== undefined) return { call: proposal, hint: proposal.description };
    return { hint: 'Roll back with: helm rollback ' + (release ?? '<release>') };
  }
  const kubectl = w.indexOf('kubectl');
  if (kubectl !== -1 && w.slice(kubectl).includes('apply')) {
    return { hint: 'Roll back with: kubectl rollout undo deployment/<name>' };
  }
  return { hint: 'Roll back the way you deployed (' + (deploy.command ?? 'the deploy command') + ').' };
}

function deploymentFromApply(text: string | undefined): string | undefined {
  const kind = field(text, 'kind');
  const name = field(text, 'name');
  return kind === 'Deployment' && typeof name === 'string' ? name : undefined;
}

/** "kubectl rollout undo" through the Kubernetes server, when it offers one. */
function k8sUndo(hub: RollbackHub, deployment: string | undefined, namespace: string | undefined): RollbackPlan {
  const manual = 'Roll back with: kubectl rollout undo deployment/' + (deployment ?? '<name>') + (namespace === undefined ? '' : ' -n ' + namespace);
  if (deployment === undefined) return { hint: manual };
  const proposal = call(
    hub,
    'k8s_rollout_undo',
    { deployment, ...(namespace === undefined ? {} : { namespace }) },
    'Roll back deployment ' + deployment + ' to its previous revision (kubectl rollout undo).',
  );
  return proposal === undefined ? { hint: manual } : { call: proposal, hint: proposal.description };
}

export interface DeployWatchOptions {
  enabled: boolean;
  /** How long to watch after a deploy. */
  minutes: number;
  /** "At least this many times the baseline" is a regression. */
  ratio: number;
  sources: readonly HealthSource[];
  /** One notice per deploy; the daemon makes the approval and sends it. */
  notify: (notice: RegressionNotice) => void | Promise<void>;
  planRollback: (deploy: DeployEvent, lastGood: DeployEvent | undefined) => Promise<RollbackPlan>;
  now?: () => number;
  /** Seconds between readings when start() runs the timer. */
  intervalSeconds?: number;
}

interface Timed extends HealthReading {
  at: number;
}

interface Watch {
  deploy: DeployEvent;
  startedAt: number;
  baseline: Timed[];
  down: Map<string, number>;
  slow: Map<string, number>;
}

function mean(values: number[]): number | undefined {
  return values.length === 0 ? undefined : values.reduce((a, b) => a + b, 0) / values.length;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export class DeployWatch {
  private readonly options: DeployWatchOptions;
  private readonly now: () => number;
  private readonly history: Timed[] = [];
  private watch: Watch | undefined;
  /** The last deploy per target that passed its whole watch. */
  private readonly lastGood = new Map<string, DeployEvent>();
  private timer: NodeJS.Timeout | undefined;
  private checking = false;
  private sent = 0;

  constructor(options: DeployWatchOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  /** Part 3 feature 158: the last deploy of this target that passed its watch, for an undo's rollback. */
  lastGoodFor(deploy: DeployEvent): DeployEvent | undefined {
    return this.lastGood.get(targetKey(deploy));
  }

  /** Regression notices sent since the daemon started. */
  get noticeCount(): number {
    return this.sent;
  }

  get watching(): boolean {
    return this.watch !== undefined;
  }

  start(): void {
    if (!this.options.enabled || this.timer !== undefined) return;
    const ms = Math.max(5, this.options.intervalSeconds ?? 30) * 1000;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.watch = undefined;
  }

  /** A deploy succeeded: start watching. A deploy during a watch replaces it. */
  deployed(deploy: DeployEvent): void {
    if (!this.options.enabled) return;
    this.watch = {
      deploy,
      startedAt: this.now(),
      baseline: this.history.slice(-BASELINE_READINGS),
      down: new Map(),
      slow: new Map(),
    };
    logger.info('Deploy watch started', { kind: deploy.kind, tool: deploy.tool, minutes: this.options.minutes });
  }

  /** Take one reading and judge it. Called on the timer; tests call it directly. */
  async tick(): Promise<void> {
    if (!this.options.enabled || this.checking) return;
    this.checking = true;
    try {
      const reading = await this.read();
      const watch = this.watch;
      if (watch === undefined) {
        this.remember(reading);
        return;
      }
      if (reading.at - watch.startedAt > this.options.minutes * 60_000) {
        this.lastGood.set(targetKey(watch.deploy), watch.deploy);
        this.watch = undefined;
        logger.info('Deploy watch ended: no regression', { tool: watch.deploy.tool });
        this.remember(reading);
        return;
      }
      if (watch.baseline.length === 0) {
        // Nothing was read before the deploy (the daemon had just started): the
        // first reading after it is the best baseline there is.
        watch.baseline.push(reading);
        return;
      }
      const reason = this.judge(watch, reading);
      if (reason !== undefined) {
        this.watch = undefined;
        await this.raise(watch.deploy, reason);
      }
    } catch (err) {
      logger.warn('Deploy watch reading failed', { reason: err instanceof Error ? err.message : String(err) });
    } finally {
      this.checking = false;
    }
  }

  private remember(reading: Timed): void {
    this.history.push(reading);
    if (this.history.length > BASELINE_READINGS) this.history.splice(0, this.history.length - BASELINE_READINGS);
  }

  private async read(): Promise<Timed> {
    const reading: Timed = { at: this.now() };
    const probes: ServiceStatus[] = [];
    for (const source of this.options.sources) {
      try {
        const part = await source();
        if (typeof part.errorRate === 'number' && Number.isFinite(part.errorRate)) reading.errorRate = part.errorRate;
        if (part.probes !== undefined) probes.push(...part.probes);
      } catch (err) {
        logger.warn('Deploy watch source failed', { reason: err instanceof Error ? err.message : String(err) });
      }
    }
    if (probes.length > 0) reading.probes = probes;
    return reading;
  }

  /** Why this reading is a regression, or undefined. */
  private judge(watch: Watch, reading: Timed): string | undefined {
    const ratio = this.options.ratio;
    const baseRate = mean(watch.baseline.map((r) => r.errorRate).filter((v): v is number => v !== undefined));
    if (baseRate !== undefined && reading.errorRate !== undefined) {
      const effective = Math.max(baseRate, ERROR_RATE_FLOOR);
      if (reading.errorRate >= ratio * effective) {
        return 'The error rate is ' + round(reading.errorRate) + ', ' + round(reading.errorRate / effective) + 'x the ' + round(baseRate) + ' before the deploy.';
      }
    }
    const before = watch.baseline[watch.baseline.length - 1]?.probes ?? [];
    for (const probe of reading.probes ?? []) {
      const was = before.find((p) => p.name === probe.name);
      if (was === undefined) continue;
      if (was.up && !probe.up) {
        const count = (watch.down.get(probe.name) ?? 0) + 1;
        watch.down.set(probe.name, count);
        if (count >= CONSECUTIVE_FAILURES) return probe.name + ' was up before the deploy and has failed ' + count + ' checks in a row (' + probe.detail + ').';
      } else watch.down.delete(probe.name);

      const baseLatency = mean(
        watch.baseline
          .map((r) => r.probes?.find((p) => p.name === probe.name)?.latencyMs)
          .filter((v): v is number => v !== undefined),
      );
      if (probe.up && probe.latencyMs !== undefined && baseLatency !== undefined && baseLatency >= LATENCY_FLOOR_MS && probe.latencyMs >= ratio * baseLatency) {
        const count = (watch.slow.get(probe.name) ?? 0) + 1;
        watch.slow.set(probe.name, count);
        if (count >= CONSECUTIVE_FAILURES) {
          return probe.name + ' answers in ' + Math.round(probe.latencyMs) + ' ms, ' + round(probe.latencyMs / baseLatency) + 'x the ' + Math.round(baseLatency) + ' ms before the deploy.';
        }
      } else watch.slow.delete(probe.name);
    }
    return undefined;
  }

  private async raise(deploy: DeployEvent, reason: string): Promise<void> {
    let rollback: RollbackPlan;
    try {
      rollback = await this.options.planRollback(deploy, this.lastGood.get(targetKey(deploy)));
    } catch (err) {
      logger.warn('Could not plan a rollback', { reason: err instanceof Error ? err.message : String(err) });
      rollback = { hint: 'Roll back the way this was deployed.' };
    }
    const text = reason + ' Roll back? ' + rollback.hint;
    this.sent += 1;
    logger.warn('Deploy regression detected', { tool: deploy.tool, reason, rollback: rollback.call?.tool });
    await this.options.notify({ title: DEPLOY_REGRESSION_TITLE, text, reason, deploy, rollback });
  }
}

/** Deploys of the same thing share a "last good" entry. */
function targetKey(deploy: DeployEvent): string {
  if (deploy.kind === 'command') return 'command';
  const name = stringArg(deploy.args, 'name') ?? stringArg(deploy.args, 'release') ?? stringArg(deploy.args, 'serviceId') ?? '';
  return (deploy.tool ?? 'tool') + ':' + name;
}

/**
 * An error-rate source over an MCP read tool: Prometheus prom_query or Datadog
 * datadog_query_metrics. Undefined when the tool is missing or not read-only.
 */
export function mcpErrorRateSource(
  hub: RollbackHub,
  setting: { source: 'prometheus' | 'datadog'; query: string },
  triggers: readonly string[] = [],
  now: () => number = Date.now,
): HealthSource | undefined {
  const tool = setting.source === 'prometheus' ? 'prom_query' : 'datadog_query_metrics';
  const known = hub.findTool(tool);
  if (known === undefined) return undefined;
  return async () => {
    const seconds = Math.floor(now() / 1000);
    const args: Record<string, unknown> =
      setting.source === 'prometheus' ? { query: setting.query } : { query: setting.query, from: seconds - 300, to: seconds };
    const read: McpToolCall = { tool, serverId: known.serverId, args, description: 'deploy watch error rate' };
    if (toolGate(hub.findTool(tool), read, triggers).needsApproval) return {};
    const result = await hub.callTool(read);
    if (result.isError) return {};
    const value = latestNumber(extractJson(result.text));
    return value === undefined ? {} : { errorRate: value };
  };
}

/**
 * The newest number in a Prometheus or Datadog answer: a scalar `value`, the
 * first vector sample's value, or the last non-null point of the first series.
 */
export function latestNumber(json: unknown): number | undefined {
  if (json === null || typeof json !== 'object') return undefined;
  const body = json as { value?: unknown; samples?: unknown; series?: unknown };
  const num = (v: unknown): number | undefined => {
    const n = typeof v === 'string' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
  };
  if (num(body.value) !== undefined) return num(body.value);
  if (Array.isArray(body.samples) && body.samples.length > 0) return num((body.samples[0] as { value?: unknown })?.value);
  if (Array.isArray(body.series) && body.series.length > 0) {
    const first = body.series[0] as { points?: unknown; values?: unknown };
    const points = Array.isArray(first?.points) ? first.points : Array.isArray(first?.values) ? first.values : [];
    for (let i = points.length - 1; i >= 0; i--) {
      const point = points[i];
      const value = Array.isArray(point) ? num(point[1]) : num((point as { value?: unknown })?.value);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}
