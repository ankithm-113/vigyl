/**
 * `vigyl runs list|show|resume|cancel` (part 3 feature 157) and
 * `vigyl undo [<checkpoint id>]` (feature 158).
 *
 * list, show and cancel read and write <workspace>/.vigyl/runs directly.
 * resume continues a runbook run at this terminal, asking here before every
 * step that is not read-only (an approved-but-unfinished write asks again).
 * A workflow or self-heal run is resumed by the daemon: send /runs resume
 * <id> in a chat, where its approvals go to the right person.
 *
 * undo restores a checkpoint's files here after a yes at this terminal. A
 * deploy rollback or a database restore needs the daemon's MCP servers and
 * its approval: /undo in a chat.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import {
  CHECKPOINT_ID_PATTERN,
  CheckpointStore,
  ConfigError,
  RUN_ID_PATTERN,
  RunStore,
  audit,
  formatCheckpoints,
  formatRunDetail,
  formatRunList,
  journalFor,
  loadConfig,
  planResume,
  undoLabel,
  type Runbook,
  type VigylConfig,
} from '@vigylx/daemon';
import { runbookRun, type RunbookCommandOptions } from './runbook';

export interface RunsCommandOptions extends RunbookCommandOptions {
  write?: (text: string) => void;
}

function withConfig(load?: () => VigylConfig): VigylConfig | undefined {
  try {
    return (load ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

function store(config: VigylConfig): RunStore {
  return new RunStore(path.join(config.workspace_root, '.vigyl'));
}

export function runsList(options: RunsCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  (options.write ?? console.log)(formatRunList(store(config).list()));
  return 0;
}

export function runsShow(id: string, options: RunsCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const run = RUN_ID_PATTERN.test(id) ? store(config).get(id) : undefined;
  if (run === undefined) {
    console.error(chalk.red('✗ No run "' + id.slice(0, 40) + '". See: vigyl runs list'));
    return 1;
  }
  (options.write ?? console.log)(formatRunDetail(run));
  return 0;
}

export function runsCancel(id: string, options: RunsCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const runs = store(config);
  const run = RUN_ID_PATTERN.test(id) ? runs.get(id) : undefined;
  if (run === undefined) {
    console.error(chalk.red('✗ No run "' + id.slice(0, 40) + '".'));
    return 1;
  }
  if (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'stopped') {
    console.error(chalk.yellow('! Run ' + id + ' already finished (' + run.status + ').'));
    return 1;
  }
  runs.update(id, (record) => {
    record.status = 'cancelled';
    record.reason = 'cancelled from the CLI';
  });
  audit(path.join(config.workspace_root, '.vigyl'), { type: 'durable_run', actor: 'cli', target: id, outcome: 'success', detail: { event: 'cancelled', kind: run.kind, name: run.name } });
  (options.write ?? console.log)(chalk.green('✓ Run ' + id + ' cancelled. Nothing more of it runs.'));
  return 0;
}

export async function runsResume(id: string, options: RunsCommandOptions = {}): Promise<number> {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const runs = store(config);
  const run = RUN_ID_PATTERN.test(id) ? runs.get(id) : undefined;
  if (run === undefined) {
    console.error(chalk.red('✗ No run "' + id.slice(0, 40) + '".'));
    return 1;
  }
  if (run.status !== 'interrupted') {
    console.error(chalk.yellow('! Run ' + id + ' is ' + run.status + '; only an interrupted run is resumed.'));
    return 1;
  }
  if (run.kind !== 'runbook') {
    console.error(chalk.yellow('! A ' + run.kind + ' run is resumed by the daemon: send /runs resume ' + id + ' in a chat.'));
    return 1;
  }
  const plan = planResume(run);
  const write = options.write ?? console.log;
  write(plan.summary);
  runs.update(id, (record) => {
    record.status = 'running';
  });
  const done = (run.results as Array<{ n?: unknown }>).filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.n === 'number').slice(0, plan.startAt);
  const code = await runbookRun(run.name, {}, {
    ...options,
    resume: { runbook: run.definition as Runbook, options: { startAt: plan.startAt, done: done as never }, journal: journalFor(runs, id) },
  });
  runs.update(id, (record) => {
    if (record.status === 'running' || record.status === 'waiting') record.status = code === 0 ? 'done' : 'stopped';
  });
  return code;
}

async function defaultConfirm(question: string): Promise<boolean> {
  const answer = await inquirer.prompt<{ ok: boolean }>([{ type: 'confirm', name: 'ok', message: question, default: false }]);
  return answer.ok;
}

export async function undoCommand(id: string | undefined, options: RunsCommandOptions & { list?: boolean } = {}): Promise<number> {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const checkpoints = new CheckpointStore(config.workspace_root);
  const write = options.write ?? console.log;
  if (options.list === true) {
    write(formatCheckpoints(checkpoints.list()));
    return 0;
  }
  if (id !== undefined && !CHECKPOINT_ID_PATTERN.test(id)) {
    console.error(chalk.red('✗ "' + id.slice(0, 40) + '" is not a checkpoint id. See: vigyl undo --list'));
    return 1;
  }
  const checkpoint = id === undefined ? checkpoints.latest() : checkpoints.get(id);
  if (checkpoint === undefined) {
    console.error(chalk.yellow('! Nothing to undo.'));
    return 1;
  }
  const label = undoLabel(checkpoint);
  write(checkpoint.id + ': ' + checkpoint.action);
  write('  ' + label.text);
  if (label.level === 'none') return 1;
  if (checkpoint.restore.some((point) => point.kind !== 'files' && point.kind !== 'none')) {
    console.error(chalk.yellow('! This undo needs the daemon (a deploy rollback or a database restore): send /undo ' + checkpoint.id + ' in a chat.'));
    return 1;
  }
  const interactive = options.isTTY ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const confirm = options.confirm ?? (interactive ? defaultConfirm : undefined);
  if (confirm === undefined) {
    console.error(chalk.red('✗ There is no terminal to ask, so nothing was undone.'));
    return 1;
  }
  if (!(await confirm('Undo it (' + label.risk + ')?'))) {
    write('Not undone.');
    return 1;
  }
  const lines: string[] = [];
  let failed = false;
  for (const point of checkpoint.restore) {
    if (point.kind !== 'files') continue;
    const restored = checkpoints.restoreFiles(point);
    if (typeof restored === 'string') {
      failed = true;
      lines.push(restored);
    } else {
      lines.push('Restored ' + restored.restored.join(', '));
      if (restored.backups.length > 0) checkpoints.record({ actor: 'cli', action: 'Undo of ' + checkpoint.id, restore: [{ kind: 'files', files: restored.backups }] });
    }
  }
  checkpoints.markUndone(checkpoint.id, 'cli', failed ? 'partly failed' : 'done');
  audit(path.join(config.workspace_root, '.vigyl'), { type: 'undo', actor: 'cli', target: checkpoint.id, outcome: failed ? 'failure' : 'success' });
  for (const line of lines) write(line);
  return failed ? 1 : 0;
}
