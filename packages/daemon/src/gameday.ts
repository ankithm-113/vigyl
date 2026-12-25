/**
 * Chaos game days (part 3, feature 173): a planned failure drill in STAGING, to prove the alerts
 * fire and the runbooks match.
 *
 *   vigyl gameday plan <scenario>    what each step would do and how it is undone; runs nothing
 *   vigyl gameday run <scenario>     every step asks a person first (each one is destructive)
 *   vigyl gameday abort              stops the drill and reverts what it can
 *   vigyl gameday report             did an alert fire, and a runbook match, within the expected time
 *
 * A scenario is <workspace>/.vigyl/gamedays/<name>.json and must name its environment. Production
 * is refused unless gameday.allow_production is on AND every step's target is in the
 * gameday.blast_radius list. There is no "yes to all": each step is its own approval.
 *
 * Steps (commands run with execFile and an argument array, never a shell):
 *   kill_container  docker kill <target>                  revert: docker start <target>
 *   kill_pod        kubectl delete pod <target> -n <ns>   revert: none (its controller recreates it)
 *   add_latency     tc qdisc add dev <if> root netem delay <ms>ms   (Linux, tc present)
 *                                                         revert: tc qdisc del dev <if> root netem
 *   fill_disk       a temp file in <dir> until the disk is at <percent>%   revert: delete the file
 *   stop_service    systemctl stop <target> (or docker stop)           revert: systemctl start (docker start)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

import type { GameDayConfig } from './autonomy-config';
import { matchRunbooks, type Runbook } from './runbooks';

export const GAMEDAYS_DIRNAME = 'gamedays';
export const GAMEDAY_RUN_FILENAME = 'gameday-run.json';
export const GAMEDAY_ABORT_FILENAME = 'gameday-abort';
export const GAMEDAY_FILL_PREFIX = 'vigyl-gameday-fill-';
export const MAX_FILL_PERCENT = 95;
export const MAX_FILL_BYTES = 50 * 1024 * 1024 * 1024;
export const MAX_LATENCY_MS = 5000;

const NAME = new RegExp('^[a-z0-9][a-z0-9._-]{0,63}$');
const TARGET = new RegExp('^[A-Za-z0-9][A-Za-z0-9._:@-]{0,126}$');
const IFACE = new RegExp('^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$');
const PRODUCTION = new RegExp('(^|[^a-z])(prod|production|prd|live)([^a-z]|$)', 'i');

export { GameDayConfigSchema, type GameDayConfig } from './autonomy-config';

const StepSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('kill_container'), target: z.string().regex(TARGET) }).strict(),
  z.object({ kind: z.literal('kill_pod'), target: z.string().regex(TARGET), namespace: z.string().regex(NAME) }).strict(),
  z.object({ kind: z.literal('add_latency'), interface: z.string().regex(IFACE), ms: z.number().int().min(1).max(MAX_LATENCY_MS), target: z.string().regex(TARGET).optional() }).strict(),
  z.object({ kind: z.literal('fill_disk'), dir: z.string().min(1).max(500), percent: z.number().int().min(1).max(MAX_FILL_PERCENT), target: z.string().regex(TARGET).optional() }).strict(),
  z.object({ kind: z.literal('stop_service'), target: z.string().regex(TARGET), manager: z.enum(['systemd', 'docker']).default('systemd') }).strict(),
]);
export type GameDayStep = z.infer<typeof StepSchema>;

export const ScenarioSchema = z
  .object({
    name: z.string().regex(NAME),
    /** Required: the environment the drill runs in. */
    environment: z.string().min(1).max(64),
    description: z.string().max(500).optional(),
    expect: z
      .object({
        alert_within_seconds: z.number().int().min(1).max(3600).default(300),
        runbook: z.string().max(100).optional(),
      })
      .strict()
      .prefault({}),
    steps: z.array(StepSchema).min(1).max(20),
  })
  .strict();
export type Scenario = z.infer<typeof ScenarioSchema>;

export interface Command {
  bin: string;
  args: string[];
}

export interface PlannedStep {
  index: number;
  step: GameDayStep;
  /** What a person approves. */
  description: string;
  /** Undefined for fill_disk (done in-process). */
  command?: Command;
  /** How abort undoes it; undefined when there is nothing to undo. */
  revert?: Command;
  revertNote: string;
}

export type PlanResult = { ok: true; scenario: Scenario; steps: PlannedStep[]; production: boolean } | { ok: false; reason: string };

export function scenarioPath(stateDir: string, name: string): string {
  return path.join(stateDir, GAMEDAYS_DIRNAME, name + '.json');
}

export function loadScenario(stateDir: string, name: string): { ok: true; scenario: Scenario } | { ok: false; reason: string } {
  if (!NAME.test(name)) return { ok: false, reason: 'not a scenario name: ' + name };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(scenarioPath(stateDir, name), 'utf8'));
  } catch (err) {
    return { ok: false, reason: 'cannot read ' + scenarioPath(stateDir, name) + ': ' + (err instanceof Error ? err.message : String(err)) };
  }
  const parsed = ScenarioSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'invalid scenario: ' + parsed.error.issues.map((issue) => issue.path.join('.') + ' ' + issue.message).join('; ') };
  return { ok: true, scenario: parsed.data };
}

function stepTarget(step: GameDayStep): string | undefined {
  return 'target' in step ? step.target : undefined;
}

export function isProductionEnvironment(environment: string): boolean {
  return PRODUCTION.test(environment);
}

export function planStep(step: GameDayStep, index: number, platform: NodeJS.Platform = process.platform): PlannedStep | { reason: string } {
  switch (step.kind) {
    case 'kill_container':
      return { index, step, description: 'Kill the container ' + step.target, command: { bin: 'docker', args: ['kill', step.target] }, revert: { bin: 'docker', args: ['start', step.target] }, revertNote: 'docker start ' + step.target };
    case 'kill_pod':
      return { index, step, description: 'Delete the pod ' + step.target + ' in ' + step.namespace, command: { bin: 'kubectl', args: ['delete', 'pod', step.target, '-n', step.namespace, '--wait=false'] }, revertNote: 'nothing to revert: its controller recreates the pod' };
    case 'add_latency':
      if (platform !== 'linux') return { reason: 'add_latency needs Linux (tc netem)' };
      return {
        index,
        step,
        description: 'Add ' + step.ms + ' ms of latency on ' + step.interface,
        command: { bin: 'tc', args: ['qdisc', 'add', 'dev', step.interface, 'root', 'netem', 'delay', step.ms + 'ms'] },
        revert: { bin: 'tc', args: ['qdisc', 'del', 'dev', step.interface, 'root', 'netem'] },
        revertNote: 'tc qdisc del dev ' + step.interface + ' root netem',
      };
    case 'fill_disk':
      return { index, step, description: 'Fill the disk under ' + step.dir + ' to ' + step.percent + '% with a temp file', revertNote: 'delete the temp file' };
    case 'stop_service': {
      const bin = step.manager === 'docker' ? 'docker' : 'systemctl';
      return { index, step, description: 'Stop the service ' + step.target + ' (' + step.manager + ')', command: { bin, args: ['stop', step.target] }, revert: { bin, args: ['start', step.target] }, revertNote: bin + ' start ' + step.target };
    }
  }
}

/** Every refusal is decided here, before anything runs. */
export function planGameDay(scenario: Scenario, config: GameDayConfig, platform: NodeJS.Platform = process.platform): PlanResult {
  const environment = scenario.environment.trim();
  if (environment === '') return { ok: false, reason: 'the scenario must name its environment (for example "staging")' };
  const production = isProductionEnvironment(environment);
  if (production) {
    if (!config.allow_production) return { ok: false, reason: 'production game days are refused unless gameday.allow_production is on, with a blast_radius list' };
    if (config.blast_radius.length === 0) return { ok: false, reason: 'gameday.blast_radius is empty, so no production target is allowed' };
    for (const step of scenario.steps) {
      const target = stepTarget(step);
      if (target === undefined || !config.blast_radius.includes(target)) {
        return { ok: false, reason: 'step ' + step.kind + (target === undefined ? ' names no target' : ' targets ' + target) + ', which is not in gameday.blast_radius' };
      }
    }
  }
  const steps: PlannedStep[] = [];
  for (const [index, step] of scenario.steps.entries()) {
    const planned = planStep(step, index, platform);
    if ('reason' in planned) return { ok: false, reason: 'step ' + (index + 1) + ': ' + planned.reason };
    steps.push(planned);
  }
  return { ok: true, scenario, steps, production };
}

export function formatPlan(plan: Extract<PlanResult, { ok: true }>): string {
  const NL = String.fromCharCode(10);
  return [
    'Game day ' + plan.scenario.name + ' in ' + plan.scenario.environment + (plan.production ? ' (PRODUCTION, blast radius only)' : '') + ': ' + plan.steps.length + ' step(s), each one asks first.',
    ...plan.steps.map((step) => (step.index + 1) + '. ' + step.description + (step.command === undefined ? '' : ' [' + step.command.bin + ' ' + step.command.args.join(' ') + ']') + '. Undo: ' + step.revertNote + '.'),
    'Expect an alert within ' + plan.scenario.expect.alert_within_seconds + ' s' + (plan.scenario.expect.runbook === undefined ? '' : ' and the runbook ' + plan.scenario.expect.runbook) + '.',
  ].join(NL);
}

// ---------------------------------------------------------------------------
// Running, aborting
// ---------------------------------------------------------------------------

export type ExecResult = { status: 'ran'; code: number; stdout: string; stderr: string } | { status: 'missing' } | { status: 'timeout'; seconds: number } | { status: 'failed'; message: string };

export interface RevertAction {
  kind: 'command' | 'delete_file';
  command?: Command;
  file?: string;
  note: string;
}

export interface StepRecord {
  index: number;
  description: string;
  status: 'done' | 'failed' | 'declined' | 'skipped';
  startedAt: string;
  detail?: string;
  revert?: RevertAction;
}

export interface GameDayRun {
  id: string;
  scenario: string;
  environment: string;
  startedAt: string;
  endedAt?: string;
  status: 'running' | 'finished' | 'aborted' | 'stopped';
  expect: { alert_within_seconds: number; runbook?: string };
  steps: StepRecord[];
  reverted?: Array<{ note: string; ok: boolean; detail?: string }>;
}

export interface GameDayDeps {
  stateDir: string;
  exec(command: Command): Promise<ExecResult>;
  /** A person says yes to this one step. False stops the drill. */
  approve(step: PlannedStep): Promise<boolean>;
  /** Disk usage of the filesystem holding dir. */
  statfs?(dir: string): { total: number; free: number };
  now?: () => number;
  /** Tests: a smaller cap for the fill file. */
  maxFillBytes?: number;
}

function runFile(stateDir: string): string {
  return path.join(stateDir, GAMEDAY_RUN_FILENAME);
}

function abortFile(stateDir: string): string {
  return path.join(stateDir, GAMEDAY_ABORT_FILENAME);
}

export function loadRun(stateDir: string): GameDayRun | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(runFile(stateDir), 'utf8')) as GameDayRun;
    return typeof value === 'object' && value !== null && Array.isArray(value.steps) ? value : undefined;
  } catch {
    return undefined;
  }
}

function saveRun(stateDir: string, run: GameDayRun): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(runFile(stateDir), JSON.stringify(run, null, 2), { mode: 0o600 });
}

function describeExec(result: ExecResult, bin: string): string {
  if (result.status === 'missing') return bin + ' is not installed';
  if (result.status === 'timeout') return bin + ' timed out after ' + result.seconds + ' s';
  if (result.status === 'failed') return result.message;
  return 'exit ' + result.code + (result.stderr.trim() === '' ? '' : ': ' + result.stderr.trim().slice(0, 200));
}

function defaultStatfs(dir: string): { total: number; free: number } {
  const stats = fs.statfsSync(dir);
  return { total: stats.blocks * stats.bsize, free: stats.bavail * stats.bsize };
}

/** Write a temp file until the filesystem is at `percent`. Returns the file, or why not. */
export function fillDisk(dir: string, percent: number, deps: Pick<GameDayDeps, 'statfs' | 'maxFillBytes'>): { file: string; bytes: number } | { reason: string } {
  if (!path.isAbsolute(dir)) return { reason: 'fill_disk needs an absolute dir' };
  if (percent > MAX_FILL_PERCENT) return { reason: 'fill_disk stops at ' + MAX_FILL_PERCENT + '%' };
  let usage: { total: number; free: number };
  try {
    usage = (deps.statfs ?? defaultStatfs)(dir);
  } catch (err) {
    return { reason: 'cannot read the disk under ' + dir + ': ' + (err instanceof Error ? err.message : String(err)) };
  }
  if (!(usage.total > 0)) return { reason: 'the disk under ' + dir + ' reports no size' };
  const used = usage.total - usage.free;
  const want = Math.floor((usage.total * percent) / 100) - used;
  if (want <= 0) return { reason: 'the disk is already at or above ' + percent + '%' };
  const bytes = Math.min(want, deps.maxFillBytes ?? MAX_FILL_BYTES);
  const file = path.join(dir, GAMEDAY_FILL_PREFIX + randomBytes(4).toString('hex'));
  const chunk = Buffer.alloc(Math.min(bytes, 8 * 1024 * 1024));
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    let written = 0;
    while (written < bytes) {
      const n = Math.min(chunk.length, bytes - written);
      fs.writeSync(fd, chunk, 0, n);
      written += n;
    }
    return { file, bytes: written };
  } catch (err) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // nothing to clean
    }
    return { reason: 'could not write the fill file: ' + (err instanceof Error ? err.message : String(err)) };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Runs the steps in order; each one asks first. The file is the record: an abort from another
 * terminal is seen before each step and after each one, and then everything done so far is
 * reverted (abortGameDay), including the step that was running when the abort came.
 */
export async function runGameDay(plan: Extract<PlanResult, { ok: true }>, deps: GameDayDeps): Promise<GameDayRun> {
  const now = deps.now ?? Date.now;
  const existing = loadRun(deps.stateDir);
  if (existing !== undefined && existing.status === 'running') throw new Error('a game day is already running (' + existing.id + '); abort it first');
  try {
    fs.rmSync(abortFile(deps.stateDir), { force: true });
  } catch {
    // none
  }
  const run: GameDayRun = {
    id: 'gd_' + randomBytes(4).toString('hex'),
    scenario: plan.scenario.name,
    environment: plan.scenario.environment,
    startedAt: new Date(now()).toISOString(),
    status: 'running',
    expect: { alert_within_seconds: plan.scenario.expect.alert_within_seconds, ...(plan.scenario.expect.runbook === undefined ? {} : { runbook: plan.scenario.expect.runbook }) },
    steps: [],
  };
  saveRun(deps.stateDir, run);
  const aborted = (): boolean => fs.existsSync(abortFile(deps.stateDir));
  const revertAll = async (): Promise<GameDayRun> => (await abortGameDay({ stateDir: deps.stateDir, exec: deps.exec, now })) ?? { ...run, status: 'aborted' };
  const record = (step: StepRecord): GameDayRun => {
    const current = loadRun(deps.stateDir) ?? run;
    current.steps.push(step);
    saveRun(deps.stateDir, current);
    return current;
  };
  const finish = (status: GameDayRun['status']): GameDayRun => {
    const current = loadRun(deps.stateDir) ?? run;
    current.status = status;
    current.endedAt = new Date(now()).toISOString();
    saveRun(deps.stateDir, current);
    return current;
  };
  for (const step of plan.steps) {
    if (aborted()) return revertAll();
    const startedAt = new Date(now()).toISOString();
    const yes = await deps.approve(step);
    // A person may have aborted while the question was open.
    if (aborted()) return revertAll();
    if (!yes) {
      record({ index: step.index, description: step.description, status: 'declined', startedAt });
      return finish('stopped');
    }
    let result: StepRecord;
    if (step.step.kind === 'fill_disk') {
      const filled = fillDisk(step.step.dir, step.step.percent, deps);
      result = 'reason' in filled
        ? { index: step.index, description: step.description, status: 'failed', startedAt, detail: filled.reason }
        : { index: step.index, description: step.description, status: 'done', startedAt, detail: filled.bytes + ' bytes in ' + filled.file, revert: { kind: 'delete_file', file: filled.file, note: 'delete ' + filled.file } };
    } else if (step.command !== undefined) {
      const ran = await deps.exec(step.command);
      const ok = ran.status === 'ran' && ran.code === 0;
      result = {
        index: step.index,
        description: step.description,
        status: ok ? 'done' : 'failed',
        startedAt,
        detail: describeExec(ran, step.command.bin),
        // A failed step may still have changed something: its undo is kept either way.
        ...(step.revert !== undefined ? { revert: { kind: 'command' as const, command: step.revert, note: step.revertNote } } : {}),
      };
    } else {
      result = { index: step.index, description: step.description, status: 'skipped', startedAt };
    }
    record(result);
    if (aborted()) return revertAll();
    if (result.status === 'failed') return finish('stopped');
  }
  return finish('finished');
}

/**
 * ABORT: stop the drill and undo what it did, newest first. Safe to call twice; what was already
 * reverted is not reverted again. Only the drill's own fill files are ever deleted.
 */
export async function abortGameDay(deps: Pick<GameDayDeps, 'stateDir' | 'exec' | 'now'>): Promise<GameDayRun | undefined> {
  const now = deps.now ?? Date.now;
  fs.mkdirSync(deps.stateDir, { recursive: true });
  fs.writeFileSync(abortFile(deps.stateDir), new Date(now()).toISOString(), { mode: 0o600 });
  const run = loadRun(deps.stateDir);
  if (run === undefined) return undefined;
  const reverted = run.reverted ?? [];
  for (const step of [...run.steps].reverse()) {
    const revert = step.revert;
    if (revert === undefined) continue;
    if (revert.kind === 'delete_file' && revert.file !== undefined) {
      if (!path.basename(revert.file).startsWith(GAMEDAY_FILL_PREFIX)) {
        reverted.push({ note: revert.note, ok: false, detail: 'not a game-day file; left alone' });
      } else {
        try {
          fs.rmSync(revert.file, { force: true });
          reverted.push({ note: revert.note, ok: true });
        } catch (err) {
          reverted.push({ note: revert.note, ok: false, detail: err instanceof Error ? err.message : String(err) });
        }
      }
    } else if (revert.kind === 'command' && revert.command !== undefined) {
      const result = await deps.exec(revert.command);
      const ok = result.status === 'ran' && result.code === 0;
      reverted.push({ note: revert.note, ok, ...(ok ? {} : { detail: describeExec(result, revert.command.bin) }) });
    }
    delete step.revert;
  }
  run.reverted = reverted;
  if (run.status === 'running' || run.status === 'finished' || run.status === 'stopped') run.status = 'aborted';
  run.endedAt = run.endedAt ?? new Date(now()).toISOString();
  saveRun(deps.stateDir, run);
  return run;
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export interface ObservedAlert {
  at: string;
  title: string;
  text: string;
}

export interface GameDayReport {
  run: string;
  scenario: string;
  steps: Array<{ index: number; description: string; status: StepRecord['status']; alert?: { title: string; afterSeconds: number }; alertInTime: boolean; runbooks: string[] }>;
  expectedRunbook?: string;
  expectedRunbookMatched?: boolean;
  passed: boolean;
  reverted: Array<{ note: string; ok: boolean }>;
}

/** For each step that ran: the first alert after it, whether it came in time, and the runbooks it matched. */
export function buildReport(run: GameDayRun, alerts: readonly ObservedAlert[], runbooks: Iterable<Runbook>): GameDayReport {
  const books = [...runbooks];
  const sorted = [...alerts].sort((a, b) => a.at.localeCompare(b.at));
  const steps: GameDayReport['steps'] = run.steps.map((step) => {
    const start = Date.parse(step.startedAt);
    const alert = step.status === 'done' ? sorted.find((candidate) => Date.parse(candidate.at) >= start) : undefined;
    const afterSeconds = alert === undefined ? undefined : Math.round((Date.parse(alert.at) - start) / 1000);
    const matched = alert === undefined ? [] : matchRunbooks(alert.title + ' ' + alert.text, books).map((match) => match.runbook.id);
    return {
      index: step.index,
      description: step.description,
      status: step.status,
      ...(alert === undefined || afterSeconds === undefined ? {} : { alert: { title: alert.title, afterSeconds } }),
      alertInTime: afterSeconds !== undefined && afterSeconds <= run.expect.alert_within_seconds,
      runbooks: matched,
    };
  });
  const ran = steps.filter((step) => step.status === 'done');
  const expected = run.expect.runbook;
  const expectedRunbookMatched = expected === undefined ? undefined : ran.some((step) => step.runbooks.includes(expected));
  return {
    run: run.id,
    scenario: run.scenario,
    steps,
    ...(expected === undefined ? {} : { expectedRunbook: expected, expectedRunbookMatched }),
    passed: ran.length > 0 && ran.every((step) => step.alertInTime) && expectedRunbookMatched !== false,
    reverted: (run.reverted ?? []).map((entry) => ({ note: entry.note, ok: entry.ok })),
  };
}

export function formatReport(report: GameDayReport): string {
  const NL = String.fromCharCode(10);
  return [
    'Game day ' + report.scenario + ' (' + report.run + '): ' + (report.passed ? 'PASSED' : 'FAILED'),
    ...report.steps.map((step) =>
      (step.index + 1) + '. ' + step.description + ' [' + step.status + ']: ' +
      (step.alert === undefined ? 'no alert' : 'alert "' + step.alert.title + '" after ' + step.alert.afterSeconds + ' s' + (step.alertInTime ? '' : ' (too late)')) +
      (step.runbooks.length === 0 ? '; no runbook matched' : '; runbooks: ' + step.runbooks.join(', ')),
    ),
    ...(report.expectedRunbook === undefined ? [] : ['Expected runbook ' + report.expectedRunbook + ': ' + (report.expectedRunbookMatched ? 'matched' : 'NOT matched')]),
    ...(report.reverted.length === 0 ? [] : ['Reverted: ' + report.reverted.map((entry) => entry.note + (entry.ok ? '' : ' (FAILED)')).join('; ')]),
  ].join(NL);
}
