/**
 * `vigyl schedule` and `vigyl workflow` (Month 16): .vigyl/schedules.json and
 * .vigyl/workflows/*.json (docs/SCHEDULES.md, docs/WORKFLOWS.md).
 *
 * `schedule add` takes an exact cron, so no model is involved; the request is
 * checked the same way /schedule checks it, and a destructive one is refused
 * and not saved. The running daemon reads the file on every tick.
 *
 * `workflow run` uses the daemon's engine in this process, like `runbook
 * run`: read steps run, each write step is asked at this terminal, a
 * destructive step is refused, and request and notify.slack steps need the
 * daemon (/workflow run in Telegram). `--dry-run` runs nothing.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import {
  ConfigError,
  Executor,
  McpHub,
  SecurityLayer,
  addSchedule,
  audit,
  deleteSchedule,
  findWorkflow,
  formatPlan,
  formatRun,
  formatSchedules,
  isValidTimeZone,
  loadConfig,
  loadRunbooks,
  loadWorkflows,
  logger,
  readSchedules,
  resultToText,
  runWorkflow,
  systemTimeZone,
  validateWorkflowSource,
  workflowsDir,
  type McpServerConfig,
  type VigylConfig,
  type WorkflowRiskContext,
} from '@vigylx/daemon';
import * as fs from 'node:fs';

export type AutomationHub = Pick<McpHub, 'init' | 'getToolManifest' | 'callTool' | 'close'>;

export interface AutomationCommandOptions {
  loadConfig?: () => VigylConfig;
  hub?: (servers: readonly McpServerConfig[]) => AutomationHub;
  runShell?: (command: string) => Promise<{ exitCode: number; output: string }>;
  confirm?: (question: string) => Promise<boolean>;
  isTTY?: boolean;
}

function withConfig(load?: () => VigylConfig): VigylConfig | undefined {
  try {
    return (load ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

export function scheduleList(options: AutomationCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  console.log(formatSchedules(readSchedules(path.join(config.workspace_root, '.vigyl'))));
  return 0;
}

export function scheduleAdd(
  request: string,
  flags: { cron?: string; tz?: string; intent?: string; owner?: string },
  options: AutomationCommandOptions = {},
): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  if (flags.cron === undefined) {
    console.error(chalk.red('✗ --cron is required, for example: vigyl schedule add --cron "0 8 * * 1-5" "summarize overnight errors"'));
    return 1;
  }
  const configured = config.schedules?.timezone ?? '';
  const tz = flags.tz ?? (configured !== '' ? configured : systemTimeZone());
  if (!isValidTimeZone(tz)) {
    console.error(chalk.red('✗ "' + tz + '" is not an IANA time zone'));
    return 1;
  }
  // A Telegram chat id: that chat's approvals, the same as a /schedule from it.
  let owner: number | undefined;
  if (flags.owner !== undefined) {
    owner = Number(flags.owner);
    if (!Number.isInteger(owner) || !config.telegram.allowed_chat_ids.includes(owner)) {
      console.error(chalk.red('✗ --owner must be one of telegram.allowed_chat_ids'));
      return 1;
    }
  }
  const stateDir = path.join(config.workspace_root, '.vigyl');
  const added = addSchedule(
    stateDir,
    { cron: flags.cron, tz, intent: flags.intent ?? request.slice(0, 80), request },
    { createdBy: owner === undefined ? 'cli' : String(owner), ...(owner === undefined ? {} : { owner }) },
    { security: new SecurityLayer(config.workspace_root) },
  );
  if (!added.ok) {
    console.error(chalk.red('✗ Not scheduled:'));
    for (const problem of added.problems) console.error('  ' + problem);
    audit(stateDir, { type: 'schedule', actor: 'cli', target: request.slice(0, 200), outcome: 'denied', detail: { event: 'schedule_refused', destructive: added.destructive } });
    return 1;
  }
  audit(stateDir, { type: 'schedule', actor: 'cli', target: added.schedule.id, outcome: 'success', detail: { event: 'schedule_added', cron: added.schedule.cron, tz, riskCeiling: 'write' } });
  console.log(chalk.green('✓ Saved ' + added.schedule.id + ': ' + added.schedule.cron + ' ' + tz + ': ' + added.schedule.request));
  console.log(chalk.gray('  It runs through the daemon: read-only commands directly, anything else asks first, anything destructive is refused.'));
  if (owner === undefined) console.log(chalk.gray('  No --owner: any authorized private chat may answer its approvals.'));
  return 0;
}

export function scheduleDelete(id: string, options: AutomationCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const stateDir = path.join(config.workspace_root, '.vigyl');
  const outcome = deleteSchedule(stateDir, id);
  if (outcome !== 'deleted') {
    console.error(chalk.red('✗ No schedule ' + id + '. See: vigyl schedule list'));
    return 1;
  }
  audit(stateDir, { type: 'schedule', actor: 'cli', target: id, outcome: 'success', detail: { event: 'schedule_deleted' } });
  console.log(chalk.green('✓ Deleted ' + id));
  return 0;
}

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

async function withHub<T>(config: VigylConfig, options: AutomationCommandOptions, work: (hub: AutomationHub) => Promise<T>): Promise<T> {
  const hub = (options.hub ?? ((servers) => new McpHub(servers)))(config.mcp_servers ?? []);
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    await hub.init();
    return await work(hub);
  } finally {
    await hub.close();
    logger.silent = wasSilent;
  }
}

function riskContext(config: VigylConfig, hub?: AutomationHub): WorkflowRiskContext {
  const tools = hub?.getToolManifest() ?? [];
  return {
    findTool: (name) => tools.find((tool) => tool.name === name),
    triggers: config.hitl.require_for,
    security: new SecurityLayer(config.workspace_root),
    loadRunbook: (id) => loadRunbooks(config.workspace_root).runbooks.get(id),
  };
}

export function workflowList(options: AutomationCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const loaded = loadWorkflows(config.workspace_root, riskContext(config));
  if (loaded.files.length === 0 && loaded.skipped.length === 0) {
    console.log(chalk.gray('No workflows yet. Put JSON files in ' + workflowsDir(config.workspace_root) + ' (docs/WORKFLOWS.md), or use the dashboard: vigyl dashboard'));
    return 0;
  }
  for (const entry of loaded.files) {
    if (entry.validation.ok) console.log(chalk.bold(entry.name) + chalk.gray('  ' + entry.validation.workflow.steps.length + ' step(s)'));
    else console.log(chalk.red(entry.name + '  INVALID: ' + entry.validation.errors.join('; ')));
  }
  for (const skipped of loaded.skipped) console.log(chalk.yellow('! skipped ' + path.basename(skipped.file) + ': ' + skipped.reason));
  return 0;
}

/**
 * A file path or a workflow name. Tools are not connected here, so a tool
 * this machine has not connected is reported as a warning and checked again
 * when it runs.
 */
export function workflowValidate(target: string, options: AutomationCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const context = riskContext(config);
  let source: string;
  let file: string;
  if (target.endsWith('.json')) {
    file = path.resolve(target);
    try {
      source = fs.readFileSync(file, 'utf-8');
    } catch {
      console.error(chalk.red('✗ Could not read ' + target));
      return 1;
    }
  } else {
    const found = findWorkflow(config.workspace_root, target, context);
    if (found === undefined) {
      console.error(chalk.red('✗ No workflow "' + target + '". See: vigyl workflow list'));
      return 1;
    }
    source = found.source;
    file = found.file;
  }
  const validation = validateWorkflowSource(source, context, file);
  console.log(formatPlan(validation));
  if (!validation.ok) {
    console.error(chalk.red('✗ Invalid.'));
    return 1;
  }
  console.log(chalk.green('✓ Valid.'));
  return 0;
}

async function defaultConfirm(question: string): Promise<boolean> {
  const answer = await inquirer.prompt<{ ok: boolean }>([{ type: 'confirm', name: 'ok', message: question, default: false }]);
  return answer.ok;
}

export async function workflowRun(name: string, flags: { dryRun?: boolean }, options: AutomationCommandOptions = {}): Promise<number> {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const interactive = options.isTTY ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const confirm = options.confirm ?? (interactive ? defaultConfirm : undefined);
  const stateDir = path.join(config.workspace_root, '.vigyl');
  return withHub(config, options, async (hub) => {
    const context = riskContext(config, hub);
    const found = findWorkflow(config.workspace_root, name, context);
    if (found === undefined) {
      console.error(chalk.red('✗ No workflow "' + name + '". See: vigyl workflow list'));
      return 1;
    }
    if (flags.dryRun === true || !found.validation.ok) {
      console.log(formatPlan(found.validation));
      return found.validation.ok ? 0 : 1;
    }
    let executor: Executor | undefined;
    const runShell = options.runShell ?? (async (command: string) => {
      executor ??= new Executor(config);
      const result = await executor.execute(command);
      return { exitCode: result.exitCode, output: result.cleanOutput };
    });
    const runId = 'cli-' + Date.now().toString(36);
    const result = await runWorkflow(found.validation.workflow, {
      ...context,
      runShell,
      callTool: async (call) => {
        const raw = await hub.callTool(call.tool, call.args);
        return { isError: raw.isError === true, text: resultToText(raw) };
      },
      notifySlack: async () => false,
      notifyApp: (title, text) => console.log(chalk.cyan(title + ': ' + text)),
      requestApproval: async (request) => {
        if (confirm === undefined) return 'unavailable';
        const ok = await confirm('Step ' + request.step.index + ' (' + request.step.run + ') is a write. Run it?');
        return ok ? 'approved' : 'denied';
      },
      audit: (input) => audit(stateDir, input),
      actor: 'cli',
      runId,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      onProgress: (line) => console.log(chalk.gray(line)),
    });
    console.log(formatRun({ runId, workflow: name, trigger: 'cli', startedAt: Date.now(), status: result.status, steps: result.results }));
    return result.status === 'ok' ? 0 : 1;
  });
}
