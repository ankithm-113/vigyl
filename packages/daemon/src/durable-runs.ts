/**
 * Durable runs (part 3 feature 157).
 *
 * Runbooks, workflows and self-heal runs write their state, step by step, to
 * <workspace>/.vigyl/runs/<id>.json (atomic: a temp file renamed over the
 * old one, mode 0600, the folder 0700). The file also holds the exact
 * definition that was started (the parsed runbook or workflow, the parsed
 * command), so a resumed run does what was shown, even if the file on disk
 * changed meanwhile.
 *
 * After a restart or crash, every run left 'running' or 'waiting' is marked
 * 'interrupted', and planResume decides each step:
 *
 *   done / skipped              -> skip (it finished; it is never run twice)
 *   the first unfinished step:
 *     read                      -> rerun automatically (reading twice is harmless)
 *     write, approved or started
 *       but not confirmed done  -> ask again: an approval is spent by the run it
 *                                  was given to, and whether that write happened
 *                                  is unknown, so a person decides afresh
 *     write, never approved     -> ask (as it would have)
 *     destructive               -> always ask again, whatever state it was in
 *   later steps                 -> read runs, everything else asks, as usual
 *
 * Resuming never pre-approves anything: the runners are restarted at the
 * step with no approved index, so their own gates ask. `vigyl runs
 * list|show|resume|cancel` and "/runs ..." in a chat drive it.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const RUNS_DIR = 'runs';
export const RUN_ID_PATTERN = new RegExp('^run-[0-9a-f]{12}$');
export const RUN_LIMITS = { files: 500, fileBytes: 2 * 1024 * 1024, outputChars: 2000, keepFinishedDays: 30 } as const;

export type DurableKind = 'runbook' | 'workflow' | 'heal';
export type StepRisk = 'read' | 'write' | 'destructive';
export type DurableStepState = 'pending' | 'approved' | 'running' | 'done' | 'failed' | 'skipped' | 'denied';
export type DurableStatus = 'running' | 'waiting' | 'interrupted' | 'done' | 'failed' | 'cancelled' | 'stopped';

export interface DurableStep {
  index: number;
  name: string;
  risk: StepRisk;
  state: DurableStepState;
  approvedAt?: number;
  startedAt?: number;
  finishedAt?: number;
  output?: string;
}

export interface DurableRun {
  version: 1;
  id: string;
  kind: DurableKind;
  name: string;
  /** The owner key as the approval stores use it (a chat id is a number). */
  owner?: string | number;
  status: DurableStatus;
  createdAt: number;
  updatedAt: number;
  steps: DurableStep[];
  /** What was started: the parsed runbook, the workflow, or { command, description }. */
  definition: unknown;
  /** The runner's own per-step results (runbook StepOutcome[], workflow StepResult[]), for resuming. */
  results: unknown[];
  /** Why it stopped, was cancelled or was interrupted. */
  reason?: string;
}

export type ResumeDecision = 'skip' | 'rerun' | 'ask_again' | 'ask' | 'run';

export interface ResumePlan {
  /** The first step to run; steps.length when nothing is left. */
  startAt: number;
  steps: Array<{ index: number; name: string; risk: StepRisk; decision: ResumeDecision }>;
  /** True when the first step to run needs a person. */
  needsPerson: boolean;
  summary: string;
}

const FINISHED: ReadonlySet<DurableStepState> = new Set(['done', 'skipped']);

/** Decide every step of an interrupted run. Pure. */
export function planResume(run: Pick<DurableRun, 'steps'>): ResumePlan {
  const first = run.steps.findIndex((step) => !FINISHED.has(step.state));
  const startAt = first === -1 ? run.steps.length : first;
  const steps = run.steps.map((step, position) => {
    let decision: ResumeDecision;
    if (position < startAt) decision = 'skip';
    else if (position === startAt) {
      if (step.risk === 'destructive') decision = 'ask_again';
      else if (step.risk === 'write') decision = step.state === 'approved' || step.state === 'running' ? 'ask_again' : 'ask';
      else decision = 'rerun';
    } else decision = step.risk === 'read' ? 'run' : 'ask';
    return { index: step.index, name: step.name, risk: step.risk, decision };
  });
  const head = steps[startAt];
  const needsPerson = head !== undefined && (head.decision === 'ask' || head.decision === 'ask_again');
  const summary =
    head === undefined
      ? 'Every step finished; nothing to resume.'
      : 'Resumes at step ' + (head.index) + ' (' + head.risk + '): ' +
        (head.decision === 'rerun' ? 'a read step, run again automatically.' :
          head.decision === 'ask_again' ? (head.risk === 'destructive' ? 'destructive, so it always asks again.' : 'it was approved but not confirmed as finished, so it asks again.') :
            'it asks first, as it would have.');
  return { startAt, steps, needsPerson, summary };
}

export class RunStore {
  readonly dir: string;

  constructor(stateDir: string, private readonly now: () => number = Date.now) {
    this.dir = path.join(stateDir, RUNS_DIR);
  }

  private file(id: string): string {
    if (!RUN_ID_PATTERN.test(id)) throw new Error('not a run id: ' + id.slice(0, 40));
    return path.join(this.dir, id + '.json');
  }

  create(input: { kind: DurableKind; name: string; owner?: string | number | undefined; steps: Array<Pick<DurableStep, 'name' | 'risk'>>; definition: unknown }): DurableRun {
    const at = this.now();
    const run: DurableRun = {
      version: 1,
      id: 'run-' + randomBytes(6).toString('hex'),
      kind: input.kind,
      name: input.name,
      ...(input.owner === undefined ? {} : { owner: input.owner }),
      status: 'running',
      createdAt: at,
      updatedAt: at,
      steps: input.steps.map((step, index) => ({ index, name: step.name.slice(0, 300), risk: step.risk, state: 'pending' })),
      definition: input.definition,
      results: [],
    };
    this.save(run);
    return run;
  }

  get(id: string): DurableRun | undefined {
    let file: string;
    try {
      file = this.file(id);
    } catch {
      return undefined;
    }
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > RUN_LIMITS.fileBytes) return undefined;
      return parseRun(JSON.parse(fs.readFileSync(file, 'utf-8')), id);
    } catch {
      return undefined;
    }
  }

  list(): DurableRun[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const runs: DurableRun[] = [];
    for (const name of names.slice(0, RUN_LIMITS.files * 2)) {
      if (!name.endsWith('.json')) continue;
      const run = this.get(name.slice(0, -5));
      if (run !== undefined) runs.push(run);
    }
    return runs.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Read, change, write. Returns the new record, or undefined when it does not exist. */
  update(id: string, change: (run: DurableRun) => void): DurableRun | undefined {
    const run = this.get(id);
    if (run === undefined) return undefined;
    change(run);
    run.updatedAt = this.now();
    this.save(run);
    return run;
  }

  step(id: string, index: number, state: DurableStepState, output?: string): DurableRun | undefined {
    return this.update(id, (run) => {
      const step = run.steps[index];
      if (step === undefined) return;
      step.state = state;
      const at = this.now();
      if (state === 'approved') step.approvedAt = at;
      if (state === 'running') step.startedAt = at;
      if (state === 'done' || state === 'failed' || state === 'skipped' || state === 'denied') step.finishedAt = at;
      if (output !== undefined) step.output = output.length > RUN_LIMITS.outputChars ? '...' + output.slice(output.length - RUN_LIMITS.outputChars) : output;
    });
  }

  /** On start: whatever a previous process left running or waiting was interrupted. */
  markInterrupted(): DurableRun[] {
    const changed: DurableRun[] = [];
    for (const run of this.list()) {
      if (run.status !== 'running' && run.status !== 'waiting') continue;
      const updated = this.update(run.id, (record) => {
        record.status = 'interrupted';
        record.reason = 'the daemon stopped while it was ' + run.status;
      });
      if (updated !== undefined) changed.push(updated);
    }
    this.prune();
    return changed;
  }

  /** Finished runs older than 30 days go, and never more than RUN_LIMITS.files are kept. */
  prune(): number {
    const runs = this.list();
    const cutoff = this.now() - RUN_LIMITS.keepFinishedDays * 86_400_000;
    let removed = 0;
    runs.forEach((run, position) => {
      const finished = run.status === 'done' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'stopped';
      if ((finished && run.updatedAt < cutoff) || position >= RUN_LIMITS.files) {
        try {
          fs.rmSync(this.file(run.id), { force: true });
          removed += 1;
        } catch {
          // best effort
        }
      }
    });
    return removed;
  }

  save(run: DurableRun): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.file(run.id);
    const temp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(run, null, 2) + String.fromCharCode(10), { mode: 0o600 });
    try {
      fs.chmodSync(temp, 0o600);
      fs.renameSync(temp, file);
    } catch (err) {
      fs.rmSync(temp, { force: true });
      throw err;
    }
  }
}

function parseRun(raw: unknown, id: string): DurableRun | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const run = raw as Partial<DurableRun>;
  if (run.version !== 1 || run.id !== id || !Array.isArray(run.steps) || typeof run.kind !== 'string' || typeof run.name !== 'string') return undefined;
  if (!['runbook', 'workflow', 'heal'].includes(run.kind)) return undefined;
  const steps: DurableStep[] = [];
  for (const entry of run.steps) {
    if (entry === null || typeof entry !== 'object') return undefined;
    const step = entry as Partial<DurableStep>;
    if (typeof step.index !== 'number' || typeof step.name !== 'string' || !['read', 'write', 'destructive'].includes(String(step.risk))) return undefined;
    if (!['pending', 'approved', 'running', 'done', 'failed', 'skipped', 'denied'].includes(String(step.state))) return undefined;
    steps.push(step as DurableStep);
  }
  return {
    version: 1,
    id,
    kind: run.kind,
    name: run.name,
    ...(typeof run.owner === 'string' || typeof run.owner === 'number' ? { owner: run.owner } : {}),
    status: (['running', 'waiting', 'interrupted', 'done', 'failed', 'cancelled', 'stopped'].includes(String(run.status)) ? run.status : 'interrupted') as DurableStatus,
    createdAt: typeof run.createdAt === 'number' ? run.createdAt : 0,
    updatedAt: typeof run.updatedAt === 'number' ? run.updatedAt : 0,
    steps,
    definition: run.definition,
    results: Array.isArray(run.results) ? run.results : [],
    ...(typeof run.reason === 'string' ? { reason: run.reason } : {}),
  };
}

/**
 * What a runner (runRunbook, runWorkflow) reports per step. Every call is
 * best effort: a full disk must not change what the run does.
 */
export interface StepJournal {
  approved(index: number): void;
  started(index: number): void;
  finished(index: number, state: Extract<DurableStepState, 'done' | 'failed' | 'skipped' | 'denied'>, output: string | undefined, results: readonly unknown[]): void;
  waiting(index: number, results: readonly unknown[]): void;
}

/** A StepJournal writing to one run in the store. */
export function journalFor(store: RunStore, runId: string): StepJournal {
  const quietly = (write: () => void): void => {
    try {
      write();
    } catch {
      // never let the journal change the run
    }
  };
  return {
    approved: (index) => quietly(() => store.step(runId, index, 'approved')),
    started: (index) => quietly(() => store.update(runId, (run) => {
      const step = run.steps[index];
      // An approved step keeps its approval visible: 'running' after 'approved' is still "approved, not confirmed".
      if (step !== undefined) {
        if (step.state !== 'approved') step.state = 'running';
        step.startedAt = Date.now();
      }
      run.status = 'running';
    })),
    finished: (index, state, output, results) => quietly(() => {
      store.step(runId, index, state, output);
      store.update(runId, (run) => {
        run.results = [...results];
      });
    }),
    waiting: (index, results) => quietly(() => store.update(runId, (run) => {
      run.status = 'waiting';
      run.results = [...results];
      const step = run.steps[index];
      if (step !== undefined && step.state === 'running') step.state = 'pending';
    })),
  };
}

const NL = String.fromCharCode(10);

export function formatRunList(runs: readonly DurableRun[]): string {
  if (runs.length === 0) return 'No durable runs yet.';
  return runs
    .slice(0, 50)
    .map((run) => {
      const done = run.steps.filter((step) => FINISHED.has(step.state)).length;
      return run.id + '  ' + run.kind + ' ' + run.name + '  ' + run.status + '  ' + done + '/' + run.steps.length + ' steps  ' + new Date(run.updatedAt).toISOString();
    })
    .join(NL);
}

export function formatRunDetail(run: DurableRun): string {
  const lines = [run.id + ': ' + run.kind + ' ' + run.name + ', ' + run.status + (run.reason === undefined ? '' : ' (' + run.reason + ')')];
  for (const step of run.steps) {
    lines.push('  ' + step.index + '. [' + step.risk + '] ' + step.name + ': ' + step.state + (step.output === undefined || step.output === '' ? '' : ' - ' + step.output.split(NL).slice(-1)[0]));
  }
  if (run.status === 'interrupted' || run.status === 'waiting' || run.status === 'running') lines.push(planResume(run).summary);
  return lines.join(NL);
}

export type RunsCommand =
  | { action: 'list' }
  | { action: 'show' | 'resume' | 'cancel'; id: string }
  | { action: 'usage'; message: string };

export const RUNS_USAGE = 'Usage: /runs, /runs show <id>, /runs resume <id> or /runs cancel <id>';

/** "/runs ..." from a chat. Undefined when it is not a /runs command. */
export function parseRunsCommand(text: string): RunsCommand | undefined {
  const words = text.trim().split(' ').filter((word) => word !== '');
  if (words[0] !== '/runs') return undefined;
  const verb = words[1] ?? 'list';
  if (verb === 'list' && words.length <= 2) return { action: 'list' };
  if ((verb === 'show' || verb === 'resume' || verb === 'cancel') && words.length === 3) {
    const id = words[2] ?? '';
    if (!RUN_ID_PATTERN.test(id)) return { action: 'usage', message: 'Not a run id: ' + id.slice(0, 40) + '. ' + RUNS_USAGE };
    return { action: verb, id };
  }
  return { action: 'usage', message: RUNS_USAGE };
}
