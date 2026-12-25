/**
 * The daemon's side of part 3 features 168-172, so daemon.ts only calls in at a few points:
 *
 *   decide()            THE decision point (from tryTool, after every other reason is computed):
 *                       autonomy.ts decideAutonomy over the call's level, action type and reasons
 *   afterAutonomous()   the audit entry (autonomous, the level, the rule), the hourly count, the notice
 *   recordOutcome()     every finished write tool call, for earned trust (a failure lowers at once)
 *   incidentOpened()    an incident on a service: earned trust lowers, and its signals are kept
 *   handle()            /autonomy
 *   tick()              investigators and predictions (read-only; notes and warnings, never pages)
 *
 * Nothing here calls a tool or runs a command: the daemon runs the call; this only decides,
 * records and tells.
 */
import { abnormal, predict, SignalSnapshots, type Prediction, type Signals } from './predictions';
import {
  AutonomyStore,
  DEFAULT_AUTONOMY_LEVEL,
  LEVEL_NAMES,
  autonomyAuditDetail,
  classifyToolAction,
  decideAutonomy,
  formatAutonomy,
  type AutonomyCommand,
  type AutonomyLevel,
  type AutonomyVerdict,
  type ToolAction,
} from './autonomy';
import { AutonomyConfigSchema, type AutonomyConfig } from './autonomy-config';
import { EarnedTrust } from './earned-trust';
import { Investigators, hourly, noteText, type DiskForecast, type Finding, type InvestigatorRun, type InvestigatorSources } from './investigators';
import type { McpTool, McpToolCall } from './mcp-guy';

export interface AutonomyAuditInput {
  type: 'autonomy';
  actor: string;
  target?: string;
  outcome: 'success' | 'failure' | 'denied' | 'pending';
  detail?: Record<string, unknown>;
}

export interface AutonomyServiceDeps {
  /** The workspace's .vigyl directory. */
  stateDir: string;
  config: () => AutonomyConfig | undefined;
  findTool(name: string): McpTool | undefined;
  /** A two_person rule matches this call. */
  twoPersonMatches(call: McpToolCall): boolean;
  /** 'blocked' when a command-like argument fails the blocklist, 'destructive' when Vigyl's own check finds it destructive. */
  commandCheck(text: string): 'ok' | 'blocked' | 'destructive';
  isPerson(owner: string | number | undefined): boolean;
  isAdmin(owner: string | number | undefined): boolean;
  publish(level: 'info' | 'warning', title: string, text: string): void;
  propose(title: string, text: string): void;
  audit(input: AutonomyAuditInput): void;
  sources?: InvestigatorSources;
  /** Opens a SEV4 note in monitoring; returns its id. */
  openNote?(finding: Finding): Promise<string | undefined> | string | undefined;
  findRunbook?(text: string): string | undefined;
  now?: () => number;
}

export interface AutonomyDecision {
  action: ToolAction;
  level: AutonomyLevel;
  verdict: AutonomyVerdict;
}

const COMMAND_KEYS = new Set(['command', 'cmd', 'script', 'shell', 'exec', 'run']);

function commandStrings(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 3 || out.length > 20) return out;
  if (Array.isArray(value)) {
    for (const item of value) commandStrings(item, depth + 1, out);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item === 'string' && COMMAND_KEYS.has(key.toLowerCase())) out.push(item);
      else if (typeof item === 'object') commandStrings(item, depth + 1, out);
    }
  }
  return out;
}

/**
 * Words in ANY string argument that make the call destructive for autonomy: a SQL DROP in a
 * query, a "delete" in a payload. Over-matching only ever means "ask".
 */
const DESTRUCTIVE_TEXT = new RegExp('(^|[^a-z_])(drop|truncate|delete|destroy|remove|wipe|purge|flush|flushall|flushdb|kill|terminate|rm|rmdir|shred|mkfs|format)([^a-z_]|$)', 'i');

function allStrings(value: unknown, depth = 0, out: string[] = []): string[] {
  if (out.length > 200) return out;
  if (typeof value === 'string') out.push(value);
  else if (depth <= 4 && Array.isArray(value)) for (const item of value) allStrings(item, depth + 1, out);
  else if (depth <= 4 && typeof value === 'object' && value !== null) for (const item of Object.values(value as Record<string, unknown>)) allStrings(item, depth + 1, out);
  return out;
}

export class AutonomyService {
  readonly store: AutonomyStore;
  readonly trust: EarnedTrust;
  readonly snapshots: SignalSnapshots;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private lastInvestigation = 0;
  private lastPrediction = new Map<string, number>();

  constructor(private readonly deps: AutonomyServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.store = new AutonomyStore({ stateDir: deps.stateDir, now: this.now });
    this.snapshots = new SignalSnapshots(deps.stateDir);
    const settings = this.settings().earned_trust;
    this.trust = new EarnedTrust({
      store: this.store,
      settings: { successes_to_propose: settings.successes_to_propose, window_minutes: settings.window_minutes },
      alert: (title, text) => deps.publish('warning', title, text),
      propose: (title, text, change) => {
        deps.audit({ type: 'autonomy', actor: 'earned-trust', target: change.service + '/' + change.action, outcome: 'pending', detail: { step: 'raise_proposed', change: change.id, from: 'L' + change.from, to: 'L' + change.to, evidence: change.evidence } });
        deps.propose(title, text);
      },
      now: this.now,
    });
  }

  settings(): AutonomyConfig {
    return this.deps.config() ?? AutonomyConfigSchema.parse({});
  }

  /** The level and action type of a call, and whether it may skip its approval. */
  decide(call: McpToolCall, reasons: readonly string[], options: { owner?: string | number; unattended?: boolean; confidence?: number }): AutonomyDecision {
    const settings = this.settings();
    const tool = this.deps.findTool(call.tool);
    const action = classifyToolAction(tool, call, (service) => settings.services[service]?.stateless === true);
    let blocklisted = false;
    for (const text of commandStrings(call.args ?? {})) {
      const verdict = this.deps.commandCheck(text);
      if (verdict === 'blocked') blocklisted = true;
      if (verdict === 'destructive') {
        action.destructive = true;
        action.actionType = 'destructive';
      }
    }
    if (allStrings(call.args ?? {}).some((text) => DESTRUCTIVE_TEXT.test(text))) {
      action.destructive = true;
      action.actionType = 'destructive';
    }
    const level = this.store.levelOf(action.service, action.actionType);
    const verdict = decideAutonomy({
      service: action.service,
      actionType: action.actionType,
      destructive: action.destructive,
      level,
      reasons,
      twoPerson: this.deps.twoPersonMatches(call),
      stepUp: settings.step_up_for.includes(action.actionType),
      blocklisted,
      requesterIsPerson: this.deps.isPerson(options.owner),
      unattended: options.unattended === true,
      ...(options.confidence === undefined ? {} : { confidence: options.confidence }),
      minConfidence: settings.min_confidence,
      actOn: settings.services[action.service]?.act_on ?? [],
      runsLastHour: this.store.runsLastHour(action.service),
      maxPerHour: settings.max_actions_per_hour,
    });
    return { action, level, verdict };
  }

  /** The line every approval card shows (Telegram, Slack, the app, the dashboard). */
  approvalLine(decision: AutonomyDecision): string {
    const why = decision.verdict.act === 'ask' ? decision.verdict.why : decision.verdict.rule;
    return 'autonomy: ' + LEVEL_NAMES[decision.level] + ' for ' + decision.action.service + ' / ' + decision.action.actionType + ' (' + why + ')';
  }

  /** After an autonomous run: audited as autonomous with the level and rule, counted, and told. */
  afterAutonomous(decision: AutonomyDecision, call: McpToolCall, result: { text: string; isError: boolean }, owner: string | number | undefined): void {
    if (decision.verdict.act !== 'autonomous') return;
    this.store.recordRun(decision.action.service, decision.action.actionType);
    this.deps.audit({
      type: 'autonomy',
      actor: owner === undefined ? 'system' : String(owner),
      target: call.tool,
      outcome: result.isError ? 'failure' : 'success',
      detail: { step: 'autonomous_action', ...autonomyAuditDetail(decision.verdict, decision.action) },
    });
    this.deps.publish(
      'info',
      'Autonomous action: ' + call.tool,
      decision.verdict.rule + '. Ran ' + call.tool + ' on ' + decision.action.service + ' without asking: ' + (result.isError ? 'it FAILED, and the level was lowered.' : 'done.') + ' /autonomy ' + decision.action.service + ' shows the levels.',
    );
  }

  /** Every finished tool call. Reads and destructive calls are not tracked. */
  recordOutcome(call: McpToolCall, isError: boolean): void {
    if (!this.settings().earned_trust.enabled) return;
    const settings = this.settings();
    const action = classifyToolAction(this.deps.findTool(call.tool), call, (service) => settings.services[service]?.stateless === true);
    try {
      if (action.actionType === 'destructive') {
        // A successful rollback counts against the deploys it undid.
        if (!isError && new RegExp('rollback|undo', 'i').test(call.tool)) this.trust.rollback(action.service, call.tool);
        return;
      }
      if (action.actionType === 'read') return;
      if (isError) this.trust.bad(action.service, action.actionType, 'failure', call.tool);
      else this.trust.success(action.service, action.actionType, call.tool + ' at ' + new Date(this.now()).toISOString());
    } catch {
      // An unwritable autonomy.json only loses the record, never the call.
    }
  }

  /** An incident opened: a bad outcome for what just ran on its service, and the signals of the moment. */
  incidentOpened(incident: { id: string; title: string; service?: string; startedAt: string; owner: string }): void {
    if (incident.owner === INVESTIGATOR_ACTOR) return;
    try {
      if (incident.service !== undefined && this.settings().earned_trust.enabled) this.trust.incident(incident.service, Date.parse(incident.startedAt) || this.now(), incident.id);
      const signals = this.currentSignals();
      if (abnormal(signals).length > 0 || Object.keys(signals).length > 0) {
        this.snapshots.record({ incidentId: incident.id, title: incident.title, ...(incident.service === undefined ? {} : { service: incident.service }), at: incident.startedAt, signals });
      }
    } catch {
      // Recording is best effort.
    }
  }

  /** /autonomy. Raising needs an admin's approval (and step-up when configured: not available in chat). */
  handle(command: AutonomyCommand, owner: string | number | undefined): { text: string; isError: boolean } {
    const actor = owner === undefined ? 'system' : String(owner);
    switch (command.action) {
      case 'usage':
        return { text: command.message, isError: true };
      case 'show':
        return { text: formatAutonomy(this.store, command.service), isError: false };
      case 'set': {
        if (!this.deps.isPerson(owner)) return { text: 'Only a person can change an autonomy level.', isError: true };
        const current = this.store.levelOf(command.service, command.actionType);
        if (command.level > current && command.level > DEFAULT_AUTONOMY_LEVEL) {
          const result = this.store.request({ service: command.service, action: command.actionType, level: command.level, by: actor, source: 'manual' });
          if (result.status !== 'pending') return { text: result.status === 'refused' ? result.reason : 'Unchanged.', isError: result.status === 'refused' };
          this.deps.audit({ type: 'autonomy', actor, target: command.service + '/' + command.actionType, outcome: 'pending', detail: { step: 'raise_requested', change: result.change.id, from: 'L' + current, to: 'L' + command.level } });
          return {
            text: 'Raising ' + command.service + ' / ' + command.actionType + ' to ' + LEVEL_NAMES[command.level] + ' is itself an approval: an admin confirms with /autonomy approve ' + result.change.id + (this.settings().step_up ? ' from the CLI (step-up is on: vigyl autonomy approve ' + result.change.id + ')' : '') + '. Destructive actions will still always ask.',
            isError: false,
          };
        }
        const result = this.store.request({ service: command.service, action: command.actionType, level: command.level, by: actor });
        if (result.status === 'refused') return { text: result.reason, isError: true };
        if (result.status === 'unchanged') return { text: command.service + ' / ' + command.actionType + ' is already ' + LEVEL_NAMES[result.level] + '.', isError: false };
        if (result.status !== 'applied') return { text: 'Unchanged.', isError: false };
        this.deps.audit({ type: 'autonomy', actor, target: command.service + '/' + command.actionType, outcome: 'success', detail: { step: 'lowered', from: 'L' + current, to: 'L' + command.level } });
        return { text: command.service + ' / ' + command.actionType + ' is now ' + LEVEL_NAMES[command.level] + '.', isError: false };
      }
      case 'approve': {
        const isAdmin = this.deps.isPerson(owner) && this.deps.isAdmin(owner);
        const result = this.store.approve(command.id, { by: actor, isAdmin, stepUp: this.settings().step_up ? 'missing' : 'not_required' });
        if (result.status !== 'applied') {
          this.deps.audit({ type: 'autonomy', actor, target: command.id, outcome: 'denied', detail: { step: 'raise_refused', reason: result.status === 'refused' ? result.reason : result.status } });
          return { text: result.status === 'refused' ? result.reason : 'Unchanged.', isError: true };
        }
        this.deps.audit({ type: 'autonomy', actor, target: result.entry.service + '/' + result.entry.action, outcome: 'success', detail: { step: 'raised', change: command.id, to: 'L' + result.entry.level, via: result.entry.via } });
        return { text: result.entry.service + ' / ' + result.entry.action + ' is now ' + LEVEL_NAMES[result.entry.level] + ', approved by ' + actor + '. Destructive actions still always ask.', isError: false };
      }
      case 'deny': {
        if (!this.deps.isPerson(owner) || !this.deps.isAdmin(owner)) return { text: 'Only an admin can deny an autonomy change.', isError: true };
        const denied = this.store.deny(command.id);
        if (denied) this.deps.audit({ type: 'autonomy', actor, target: command.id, outcome: 'denied', detail: { step: 'raise_denied' } });
        return { text: denied ? 'Denied ' + command.id + '.' : 'No pending change ' + command.id + '.', isError: !denied };
      }
    }
  }

  /** For the app's server screen. */
  summary(): { levels: Array<{ service: string; action: string; level: string }>; pending: number; defaultLevel: string } {
    return {
      defaultLevel: LEVEL_NAMES[DEFAULT_AUTONOMY_LEVEL],
      levels: this.store.levels().map((entry) => ({ service: entry.service, action: entry.action, level: 'L' + entry.level })),
      pending: this.store.pending().length,
    };
  }

  /** The signals predictions compare, from the same read-only sources the investigators use. */
  currentSignals(): Signals {
    const sources = this.deps.sources ?? {};
    const signals: Signals = {};
    try {
      const memory = sources.memory?.() ?? [];
      const hours = hourly(memory).slice(-4);
      const first = hours[0];
      const last = hours[hours.length - 1];
      if (first !== undefined && last !== undefined && hours.length >= 2 && first.value > 0) signals.memory_growth_pct = Math.round(((last.value - first.value) / first.value) * 1000) / 10;
      const latest = memory[memory.length - 1];
      if (latest !== undefined) signals.memory_percent = Math.round(latest.value * 10) / 10;
    } catch {
      // no memory history
    }
    try {
      let worst: number | undefined;
      for (const entry of sources.latency?.() ?? []) {
        const p95 = entry.hours.filter((bucket) => typeof bucket.p95 === 'number').slice(-4);
        const a = p95[0]?.p95;
        const b = p95[p95.length - 1]?.p95;
        if (a !== undefined && b !== undefined && p95.length >= 2 && a > 0) worst = Math.max(worst ?? -Infinity, ((b - a) / a) * 100);
      }
      if (worst !== undefined) signals.p95_growth_pct = Math.round(worst * 10) / 10;
    } catch {
      // no uptime history
    }
    try {
      const disks: readonly DiskForecast[] = sources.disks?.() ?? [];
      let percent: number | undefined;
      let days: number | undefined;
      for (const disk of disks) {
        if (!disk.resource.startsWith('disk:')) continue;
        if (disk.current !== undefined) percent = Math.max(percent ?? -Infinity, disk.current);
        if (disk.status === 'filling' && disk.daysToFull !== undefined) days = Math.min(days ?? Infinity, disk.daysToFull);
      }
      if (percent !== undefined) signals.disk_percent = Math.round(percent * 10) / 10;
      if (days !== undefined) signals.disk_days_to_full = Math.round(days * 10) / 10;
    } catch {
      // no forecasts
    }
    return signals;
  }

  /** Predictions now: a warning, or undefined. Read-only. */
  prediction(): Prediction | undefined {
    const settings = this.settings().predictions;
    return predict(this.currentSignals(), this.snapshots.all(), {
      minMatches: settings.min_matches,
      ...(this.deps.findRunbook === undefined ? {} : { findRunbook: this.deps.findRunbook }),
    });
  }

  /** One pass of the investigators (when due) and predictions. Never throws, never acts, never pages. */
  async tick(force = false): Promise<{ investigators?: InvestigatorRun; prediction?: Prediction }> {
    const settings = this.settings();
    const out: { investigators?: InvestigatorRun; prediction?: Prediction } = {};
    const now = this.now();
    try {
      if (settings.investigators.enabled && this.deps.openNote !== undefined && (force || now - this.lastInvestigation >= settings.investigators.interval_minutes * 60_000)) {
        this.lastInvestigation = now;
        const investigators = new Investigators({
          stateDir: this.deps.stateDir,
          sources: this.deps.sources ?? {},
          openNote: this.deps.openNote,
          settings: {
            memory_min_hours: settings.investigators.memory_min_hours,
            memory_min_growth_pct: settings.investigators.memory_min_growth_pct,
            latency_min_hours: settings.investigators.latency_min_hours,
            latency_min_growth_pct: settings.investigators.latency_min_growth_pct,
            disk_warn_days: settings.investigators.disk_warn_days,
          },
          now: this.now,
        });
        out.investigators = await investigators.tick();
      }
    } catch {
      // never throws
    }
    try {
      if (settings.predictions.enabled) {
        const prediction = this.prediction();
        if (prediction !== undefined) {
          const key = prediction.incidents.map((incident) => incident.id).join(',');
          const last = this.lastPrediction.get(key);
          if (last === undefined || now - last >= 24 * 60 * 60 * 1000) {
            this.lastPrediction.set(key, now);
            out.prediction = prediction;
            // A warning: an info notice, never a page.
            this.deps.publish('info', 'Pattern warning', prediction.text);
          }
        }
      }
    } catch {
      // never throws
    }
    return out;
  }

  /** unref'd: nothing awaits it, and it only reads and writes notes. */
  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.tick(false), 5 * 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}

export const INVESTIGATOR_ACTOR = 'investigator';

/** The note body the daemon puts on a SEV4 incident. */
export { noteText };
