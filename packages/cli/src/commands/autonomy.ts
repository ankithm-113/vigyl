/**
 * `vigyl autonomy show|set|approve|deny` (part 3, feature 168) and `vigyl gameday
 * plan|run|abort|report` (feature 173), from this machine's .vigyl folder.
 *
 * autonomy: `set` above L1 only files a pending change; `approve <id>` applies it. Someone at
 * this machine's terminal counts as the machine owner, so the CLI is the admin and the step-up
 * (raises can be approved here when autonomy.step_up keeps them out of chat). Lowering applies at
 * once. Destructive actions always ask, whatever is set.
 *
 * gameday: every step asks at the terminal and needs its own typed yes; there is no flag that
 * skips it. `abort` (from any terminal) stops the drill and reverts what it can.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import { askText, notConfirmed } from '../prompt';
import {
  AUTONOMY_LEVELS,
  ACTION_TYPES,
  AutonomyStore,
  ConfigError,
  GameDayConfigSchema,
  IncidentStore,
  LEVEL_NAMES,
  abortGameDay,
  audit,
  buildGameDayReport,
  formatAutonomy,
  formatGameDayPlan,
  formatGameDayReport,
  loadConfig,
  loadGameDayRun,
  loadGameDayScenario,
  loadRunbooks,
  opsChildEnv,
  parseLevel,
  planGameDay,
  runGameDay,
  runOps,
  type ActionType,
  type GameDayCommand,
  type GameDayExecResult,
  type GameDayObservedAlert,
  type GameDayPlannedStep,
  type VigylConfig,
} from '@vigylx/daemon';

export interface AutonomyCliOptions {
  loadConfig?: () => VigylConfig;
  write?: (text: string) => void;
  /** Tests: the answer to each game-day step's question. */
  /** Ask a question; undefined means no answer (the drill stops). */
  ask?: (question: string) => Promise<string | undefined>;
  exec?: (command: GameDayCommand) => Promise<GameDayExecResult>;
  now?: () => number;
  platform?: NodeJS.Platform;
}

const ACTOR = 'cli';

function configOf(options: AutonomyCliOptions): VigylConfig | undefined {
  try {
    return (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

function stateDir(config: VigylConfig): string {
  return path.join(config.workspace_root, '.vigyl');
}

function out(options: AutonomyCliOptions, text: string): void {
  (options.write ?? ((line: string) => console.log(line)))(text);
}

export function autonomyShow(service: string | undefined, options: AutonomyCliOptions = {}): number {
  const config = configOf(options);
  if (config === undefined) return 1;
  const store = new AutonomyStore({ stateDir: stateDir(config), ...(options.now === undefined ? {} : { now: options.now }) });
  out(options, formatAutonomy(store, service));
  return store.invalid === undefined ? 0 : 1;
}

export function autonomySet(service: string, action: string, levelText: string, options: AutonomyCliOptions = {}): number {
  const config = configOf(options);
  if (config === undefined) return 1;
  const level = parseLevel(levelText);
  if (level === undefined || !(AUTONOMY_LEVELS as readonly number[]).includes(level)) {
    console.error(chalk.red('✗ The level is L0 to L4.'));
    return 1;
  }
  if (!(ACTION_TYPES as readonly string[]).includes(action)) {
    console.error(chalk.red('✗ Action types: ' + ACTION_TYPES.join(', ')));
    return 1;
  }
  const dir = stateDir(config);
  const store = new AutonomyStore({ stateDir: dir, ...(options.now === undefined ? {} : { now: options.now }) });
  const result = store.request({ service, action: action as ActionType, level, by: ACTOR });
  if (result.status === 'refused') {
    console.error(chalk.red('✗ ' + result.reason));
    return 1;
  }
  if (result.status === 'unchanged') {
    out(options, service + ' / ' + action + ' is already ' + LEVEL_NAMES[result.level] + '.');
    return 0;
  }
  if (result.status === 'pending') {
    audit(dir, { type: 'autonomy', actor: ACTOR, target: service + '/' + action, outcome: 'pending', detail: { step: 'raise_requested', change: result.change.id, from: 'L' + result.change.from, to: 'L' + result.change.to } });
    out(options, 'Raising ' + service + ' / ' + action + ' to ' + LEVEL_NAMES[level] + ' is itself an approval. Confirm it with: vigyl autonomy approve ' + result.change.id + ' (destructive actions will still always ask).');
    return 0;
  }
  audit(dir, { type: 'autonomy', actor: ACTOR, target: service + '/' + action, outcome: 'success', detail: { step: 'lowered', to: 'L' + result.entry.level } });
  out(options, service + ' / ' + action + ' is now ' + LEVEL_NAMES[result.entry.level] + '.');
  return 0;
}

export function autonomyDecide(id: string, approve: boolean, options: AutonomyCliOptions = {}): number {
  const config = configOf(options);
  if (config === undefined) return 1;
  const dir = stateDir(config);
  const store = new AutonomyStore({ stateDir: dir, ...(options.now === undefined ? {} : { now: options.now }) });
  if (!approve) {
    const denied = store.deny(id);
    if (denied) audit(dir, { type: 'autonomy', actor: ACTOR, target: id, outcome: 'denied', detail: { step: 'raise_denied' } });
    out(options, denied ? 'Denied ' + id + '.' : 'No pending change ' + id + '.');
    return denied ? 0 : 1;
  }
  // The terminal is the machine owner: an admin, and the step-up.
  const result = store.approve(id, { by: ACTOR, isAdmin: true, stepUp: 'ok' });
  if (result.status !== 'applied') {
    console.error(chalk.red('✗ ' + (result.status === 'refused' ? result.reason : 'Unchanged.')));
    return 1;
  }
  audit(dir, { type: 'autonomy', actor: ACTOR, target: result.entry.service + '/' + result.entry.action, outcome: 'success', detail: { step: 'raised', change: id, to: 'L' + result.entry.level, via: result.entry.via } });
  out(options, result.entry.service + ' / ' + result.entry.action + ' is now ' + LEVEL_NAMES[result.entry.level] + '. Destructive actions still always ask.');
  return 0;
}

// ---------------------------------------------------------------------------
// Game days
// ---------------------------------------------------------------------------

function gamedayConfig(config: VigylConfig) {
  return config.gameday ?? GameDayConfigSchema.parse({});
}

export function gamedayPlan(name: string, options: AutonomyCliOptions = {}): number {
  const config = configOf(options);
  if (config === undefined) return 1;
  const loaded = loadGameDayScenario(stateDir(config), name);
  if (!loaded.ok) {
    console.error(chalk.red('✗ ' + loaded.reason));
    return 1;
  }
  const plan = planGameDay(loaded.scenario, gamedayConfig(config), options.platform ?? process.platform);
  if (!plan.ok) {
    console.error(chalk.red('✗ Refused: ' + plan.reason));
    return 1;
  }
  out(options, formatGameDayPlan(plan));
  return 0;
}

function terminalAsk(question: string): Promise<string | undefined> {
  return askText(question);
}

function defaultExec(config: VigylConfig): (command: GameDayCommand) => Promise<GameDayExecResult> {
  return (command) => runOps(command.bin, command.args, { cwd: config.workspace_root, env: opsChildEnv(process.env), timeoutMs: 60_000 });
}

export async function gamedayRun(name: string, options: AutonomyCliOptions = {}): Promise<number> {
  const config = configOf(options);
  if (config === undefined) return 1;
  const dir = stateDir(config);
  const loaded = loadGameDayScenario(dir, name);
  if (!loaded.ok) {
    console.error(chalk.red('✗ ' + loaded.reason));
    return 1;
  }
  const plan = planGameDay(loaded.scenario, gamedayConfig(config), options.platform ?? process.platform);
  if (!plan.ok) {
    audit(dir, { type: 'gameday', actor: ACTOR, target: name, outcome: 'denied', detail: { step: 'refused', reason: plan.reason } });
    console.error(chalk.red('✗ Refused: ' + plan.reason));
    return 1;
  }
  out(options, formatGameDayPlan(plan));
  const ask = options.ask ?? terminalAsk;
  const exec = options.exec ?? defaultExec(config);
  let run;
  try {
    run = await runGameDay(plan, {
      stateDir: dir,
      exec,
      ...(options.now === undefined ? {} : { now: options.now }),
      approve: async (step: GameDayPlannedStep) => {
        // Destructive: a typed "yes <step number>", every time. Anything else stops the drill.
        let answer: string | undefined;
        try {
          answer = await ask('Step ' + (step.index + 1) + ': ' + step.description + '. Type "yes ' + (step.index + 1) + '" to run it, anything else to stop: ');
        } catch {
          answer = undefined;
        }
        if (answer === undefined) notConfirmed();
        const yes = answer !== undefined && answer.trim().toLowerCase() === 'yes ' + (step.index + 1);
        audit(dir, { type: 'gameday', actor: ACTOR, target: name, outcome: yes ? 'success' : 'denied', detail: { step: 'approval', index: step.index + 1, description: step.description } });
        return yes;
      },
    });
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof Error ? err.message : String(err))));
    return 1;
  }
  for (const step of run.steps) out(options, (step.index + 1) + '. ' + step.description + ': ' + step.status + (step.detail === undefined ? '' : ' (' + step.detail + ')'));
  out(options, 'Drill ' + run.id + ' ' + run.status + '. Undo everything with: vigyl gameday abort. Then: vigyl gameday report.');
  return run.status === 'finished' ? 0 : 1;
}

export async function gamedayAbort(options: AutonomyCliOptions = {}): Promise<number> {
  const config = configOf(options);
  if (config === undefined) return 1;
  const dir = stateDir(config);
  const run = await abortGameDay({ stateDir: dir, exec: options.exec ?? defaultExec(config), ...(options.now === undefined ? {} : { now: options.now }) });
  if (run === undefined) {
    out(options, 'No game day has run here.');
    return 0;
  }
  audit(dir, { type: 'gameday', actor: ACTOR, target: run.scenario, outcome: 'success', detail: { step: 'aborted', run: run.id, reverted: run.reverted } });
  for (const entry of run.reverted ?? []) out(options, (entry.ok ? 'reverted: ' : 'NOT reverted: ') + entry.note + (entry.detail === undefined ? '' : ' (' + entry.detail + ')'));
  out(options, 'Drill ' + run.id + ' aborted.');
  return (run.reverted ?? []).every((entry) => entry.ok) ? 0 : 1;
}

/** Alerts recorded on incidents' timelines, and incidents opened, since the drill started. */
export function observedAlerts(dir: string, sinceIso: string): GameDayObservedAlert[] {
  const store = new IncidentStore({ stateDir: dir });
  const since = Date.parse(sinceIso);
  const alerts: GameDayObservedAlert[] = [];
  for (const incident of store.list()) {
    for (const event of incident.events) {
      if (Date.parse(event.at) < since) continue;
      if (event.kind === 'alert' || event.kind === 'opened') alerts.push({ at: event.at, title: event.kind === 'opened' ? incident.title : event.text.slice(0, 120), text: event.text });
    }
  }
  return alerts;
}

export function gamedayReport(options: AutonomyCliOptions = {}): number {
  const config = configOf(options);
  if (config === undefined) return 1;
  const dir = stateDir(config);
  const run = loadGameDayRun(dir);
  if (run === undefined) {
    out(options, 'No game day has run here.');
    return 1;
  }
  const report = buildGameDayReport(run, observedAlerts(dir, run.startedAt), loadRunbooks(config.workspace_root).runbooks.values());
  out(options, formatGameDayReport(report));
  return report.passed ? 0 : 1;
}
