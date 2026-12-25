/**
 * `vigyl runbook` and `vigyl catalog` (Month 13): runbooks in
 * <workspace>/.vigyl/runbooks/*.md (docs/RUNBOOKS.md) and the service catalog
 * in <workspace>/.vigyl/catalog.json (docs/CATALOG.md).
 *
 * `runbook run` uses the daemon's own engine in this process: the same risk
 * rules, the Executor for shell steps and the MCP hub for tool steps. Each
 * write or destructive step is put to the person at this terminal, one at a
 * time; with no terminal to ask, the run stops there. No flag approves in
 * advance. `--dry-run` prints each step's effective risk and runs nothing.
 *
 * The community hub (part 2, feature 105): `runbook search` and `runbook
 * install <name>` read runbooks/registry.json bundled with this CLI. Install
 * checks the sha256 first, shows every step with its effective risk, needs
 * --unreviewed (and adds a warning banner) for an unreviewed entry, and asks
 * for a typed yes. `runbook list` shows run counts from this server's own
 * audit log; nothing is sent anywhere.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import {
  AuditLog,
  BillingManager,
  ConfigError,
  HubError,
  UNREVIEWED_BANNER,
  findHubRunbook,
  formatLocalStats,
  installHubRunbook,
  loadHubRegistry,
  localRunbookStats,
  readHubRunbook,
  searchHub,
  Executor,
  McpHub,
  SecurityLayer,
  audit,
  auditApproval,
  describeAction,
  dryRun,
  formatDryRun,
  formatRunTranscript,
  impact,
  loadCatalog,
  loadConfig,
  loadRunbookFile,
  loadRunbooks,
  logger,
  renderGraph,
  resultToText,
  runRunbook,
  runbooksDir,
  type Catalog,
  type McpServerConfig,
  type Runbook,
  type RunbookApprovalDecision,
  type RunbookRunOptions,
  type StepJournal,
  type VigylConfig,
} from '@vigylx/daemon';

/** The parts of McpHub used here; tests pass a fake. */
export type RunbookHub = Pick<McpHub, 'init' | 'getToolManifest' | 'callTool' | 'close'>;

export interface RunbookCommandOptions {
  loadConfig?: () => VigylConfig;
  hub?: (servers: readonly McpServerConfig[]) => RunbookHub;
  /** Default: the Executor, with its sandbox and blocklist. */
  runShell?: (command: string) => Promise<{ exitCode: number; output: string }>;
  billing?: Pick<BillingManager, 'init' | 'checkCommandAllowed' | 'recordCommand'>;
  /** Ask the person at the terminal. Default: an inquirer prompt when stdin is a TTY. */
  confirm?: (question: string) => Promise<boolean>;
  isTTY?: boolean;
  /** Part 3 feature 157 (vigyl runs resume): the stored definition, where to start, and the run's journal. */
  resume?: { runbook: Runbook; options: RunbookRunOptions; journal?: StepJournal };
}

function withConfig(load?: () => VigylConfig): VigylConfig | undefined {
  try {
    return (load ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    return await work();
  } finally {
    logger.silent = wasSilent;
  }
}

async function withHub<T>(config: VigylConfig, options: RunbookCommandOptions, work: (hub: RunbookHub) => Promise<T>): Promise<T> {
  const hub = (options.hub ?? ((servers) => new McpHub(servers)))(config.mcp_servers ?? []);
  try {
    await hub.init();
    return await work(hub);
  } finally {
    await hub.close();
  }
}

export function runbookList(options: RunbookCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const loaded = loadRunbooks(config.workspace_root);
  if (loaded.runbooks.size === 0 && loaded.skipped.length === 0) {
    console.log(chalk.gray('No runbooks yet. Put Markdown files in ' + runbooksDir(config.workspace_root) + ' (examples: docs/runbooks/).'));
    return 0;
  }
  const stats = localStatsFor(config.workspace_root, loaded.runbooks);
  for (const runbook of loaded.runbooks.values()) {
    console.log(chalk.bold(runbook.id) + '  ' + runbook.title + chalk.gray(' (' + runbook.steps.length + ' steps' + (runbook.owner === undefined ? '' : ', owner ' + runbook.owner) + ')'));
    if (runbook.triggers.length > 0) console.log(chalk.gray('  triggers: ' + runbook.triggers.join(', ')));
    console.log(chalk.gray('  ' + formatLocalStats(stats.get(runbook.id))));
    if (runbook.file !== undefined && isUnreviewedFile(runbook.file)) console.log(chalk.yellow('  ! unreviewed community runbook'));
  }
  for (const skipped of loaded.skipped) console.log(chalk.yellow('! skipped ' + path.basename(skipped.file) + ': ' + skipped.reason));
  return 0;
}

/** Run counts from this server's audit log only. */
function localStatsFor(workspaceRoot: string, runbooks: ReadonlyMap<string, { steps: readonly unknown[] }>): ReturnType<typeof localRunbookStats> {
  try {
    const entries = new AuditLog({ stateDir: path.join(workspaceRoot, '.vigyl') }).list({ type: 'runbook_step' });
    return localRunbookStats(entries, new Map([...runbooks].map(([id, runbook]) => [id, runbook.steps.length])));
  } catch {
    return new Map();
  }
}

function isUnreviewedFile(file: string): boolean {
  try {
    return fs.readFileSync(file, 'utf-8').includes(UNREVIEWED_BANNER);
  } catch {
    return false;
  }
}

// ---- the community hub ------------------------------------------------------

/** runbooks/registry.json: dist/runbooks in the published package, the repo's runbooks/ in a checkout. */
export function bundledHubPath(): string {
  const candidates = [
    path.join(__dirname, '..', 'runbooks', 'registry.json'),
    path.join(__dirname, '..', '..', '..', '..', 'runbooks', 'registry.json'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? (candidates[0] as string);
}

export interface HubCommandOptions extends Omit<RunbookCommandOptions, 'hub'> {
  hub?: string;
  prompt?: (message: string) => Promise<string>;
}

export function runbookSearch(query: string | undefined, options: HubCommandOptions = {}): number {
  try {
    const registry = loadHubRegistry(options.hub ?? bundledHubPath());
    const found = searchHub(registry, query ?? '');
    if (found.length === 0) {
      console.log(chalk.gray(query ? 'No runbook in the hub matches "' + query + '".' : 'The hub has no runbooks yet.'));
      return 0;
    }
    for (const entry of found) {
      const review = entry.reviewed ? chalk.green('reviewed') : chalk.yellow('unreviewed');
      const rating = entry.rating === null ? 'no rating yet' : entry.rating.toFixed(1) + '/5';
      console.log(chalk.bold(entry.name) + '  ' + entry.version + '  ' + review + '  by ' + entry.author + chalk.gray('  (' + rating + ')'));
      console.log(chalk.gray('  ' + entry.description));
    }
    console.log(chalk.gray('Install one: vigyl runbook install <name>'));
    return 0;
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof Error ? err.message : String(err))));
    return 1;
  }
}

export interface RunbookInstallFlags {
  unreviewed?: boolean;
  force?: boolean;
  yes?: boolean;
}

async function hubPrompt(message: string): Promise<string> {
  const { value } = await inquirer.prompt<{ value: string }>([{ type: 'input', name: 'value', message }]);
  return value;
}

export async function runbookInstall(name: string, flags: RunbookInstallFlags = {}, options: HubCommandOptions = {}): Promise<number> {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  try {
    const registryFile = options.hub ?? bundledHubPath();
    const entry = findHubRunbook(loadHubRegistry(registryFile), name);
    if (!entry.reviewed && flags.unreviewed !== true) {
      throw new HubError('unreviewed', entry.name + ' has not been reviewed by Vigyl. Install it anyway with --unreviewed (it gets a warning banner).');
    }
    // The checksum is checked before anything is shown.
    const { runbook } = readHubRunbook(registryFile, entry);
    console.log(chalk.bold(entry.name) + ' ' + entry.version + ' by ' + entry.author + ' (sha256 ' + entry.sha256 + ' verified)');
    if (!entry.reviewed) console.log(chalk.yellow('⚠ UNREVIEWED: nobody at Vigyl has read these steps. Read each one.'));
    const security = new SecurityLayer(config.workspace_root);
    // MCP tools are not started for a preview: a tool step shows as not connected (treated as a write).
    const steps = dryRun(runbook, { findTool: () => undefined, triggers: config.hitl.require_for, security });
    console.log(formatDryRun(runbook, steps).split(String.fromCharCode(10)).slice(1).join(String.fromCharCode(10)));
    if (flags.yes !== true) {
      const answer = await (options.prompt ?? hubPrompt)('Type yes to install it into ' + runbooksDir(config.workspace_root));
      if (answer.trim().toLowerCase() !== 'yes') {
        console.log('Not installed.');
        return 1;
      }
    }
    const file = installHubRunbook(registryFile, entry, {
      workspaceRoot: config.workspace_root,
      ...(flags.unreviewed === true ? { unreviewed: true } : {}),
      ...(flags.force === true ? { force: true } : {}),
    });
    console.log(chalk.green('✓ Installed ' + file) + (entry.reviewed ? '' : chalk.yellow(' (with an unreviewed warning banner)')));
    console.log('  Try it: vigyl runbook run ' + entry.name + ' --dry-run');
    return 0;
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof Error ? err.message : String(err))));
    return 1;
  }
}

export function runbookShow(id: string, options: RunbookCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const runbook = loadRunbooks(config.workspace_root).runbooks.get(id);
  if (runbook === undefined) {
    console.error(chalk.red('✗ No runbook "' + id + '". See: vigyl runbook list'));
    return 1;
  }
  console.log(chalk.bold(runbook.id) + '  ' + runbook.title);
  if (runbook.file !== undefined) console.log('file:     ' + runbook.file);
  if (runbook.owner !== undefined) console.log('owner:    ' + runbook.owner);
  if (runbook.service !== undefined) console.log('service:  ' + runbook.service);
  console.log('triggers: ' + (runbook.triggers.length > 0 ? runbook.triggers.join(', ') : '(none)'));
  for (const step of runbook.steps) {
    console.log(step.n + '. [' + step.tag + '] ' + step.text);
    console.log(chalk.gray('   ' + (step.action.kind === 'mcp' ? 'tool:  ' : 'shell: ') + describeAction(step.action)));
  }
  return 0;
}

/** Parse one file strictly, and check its shell steps against the blocklist. Needs no config. */
export function runbookValidate(file: string): number {
  const loaded = loadRunbookFile(path.resolve(file), { checkOwner: false });
  if (!loaded.ok) {
    console.error(chalk.red('✗ ' + file + ' is not a valid runbook:'));
    for (const problem of loaded.reason.split('; ')) console.error('  ' + problem);
    return 1;
  }
  const security = new SecurityLayer(process.cwd());
  let blocked = 0;
  for (const step of loaded.runbook.steps) {
    if (step.action.kind !== 'shell') continue;
    if (!security.isCommandAllowed(step.action.command)) {
      blocked += 1;
      console.error(chalk.red('✗ line ' + step.line + ': step ' + step.n + ' is refused by the blocklist: ' + step.action.command));
    }
  }
  if (blocked > 0) return 1;
  const runbook = loaded.runbook;
  console.log(chalk.green('✓ ' + runbook.id + ' is valid: ' + runbook.steps.length + ' step(s), ' + runbook.triggers.length + ' trigger(s)'));
  console.log(chalk.gray('  Effective risks depend on the connected tools: vigyl runbook run ' + runbook.id + ' --dry-run'));
  return 0;
}

async function defaultConfirm(question: string): Promise<boolean> {
  const answer = await inquirer.prompt<{ ok: boolean }>([{ type: 'confirm', name: 'ok', message: question, default: false }]);
  return answer.ok;
}

export async function runbookRun(id: string, flags: { dryRun?: boolean }, options: RunbookCommandOptions = {}): Promise<number> {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const runbook = options.resume?.runbook ?? loadRunbooks(config.workspace_root).runbooks.get(id);
  if (runbook === undefined) {
    console.error(chalk.red('✗ No runbook "' + id + '". See: vigyl runbook list'));
    return 1;
  }
  const interactive = options.isTTY ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const confirm = options.confirm ?? (interactive ? defaultConfirm : undefined);
  const stateDir = path.join(config.workspace_root, '.vigyl');
  const security = new SecurityLayer(config.workspace_root);

  return quietly(() =>
    withHub(config, options, async (hub) => {
      const tools = hub.getToolManifest();
      const risk = {
        findTool: (name: string) => tools.find((tool) => tool.name === name),
        triggers: config.hitl.require_for,
        security,
      };
      if (flags.dryRun === true) {
        console.log(formatDryRun(runbook, dryRun(runbook, risk)));
        return 0;
      }

      const billing = options.billing ?? new BillingManager({
        stateDir,
        billingUrl: config.billing.url,
        freeLimit: config.billing.free_command_limit,
      });
      await billing.init();
      const allowance = billing.checkCommandAllowed();
      if (!allowance.allowed) {
        console.error(chalk.red('✗ ' + allowance.message));
        return 1;
      }
      billing.recordCommand();

      let executor: Executor | undefined;
      const runShell = options.runShell ?? (async (command: string) => {
        executor ??= new Executor(config);
        const result = await executor.execute(command);
        return { exitCode: result.exitCode, output: result.cleanOutput };
      });

      const result = await runRunbook(runbook, {
        ...risk,
        runShell,
        callTool: async (call) => {
          try {
            const raw = await hub.callTool(call.tool, call.args);
            return { text: resultToText(raw), isError: raw.isError === true };
          } catch (err) {
            return { text: 'That did not work: ' + (err instanceof Error ? err.message : String(err)), isError: true };
          }
        },
        audit: (input) => audit(stateDir, input),
        actor: 'cli',
        ...(options.resume?.journal === undefined ? {} : { journal: options.resume.journal }),
        onProgress: (line) => {
          if (interactive) console.error(chalk.gray(line));
        },
        requestApproval: async (request): Promise<RunbookApprovalDecision> => {
          const { step, assessment } = request;
          const target = runbook.id + '#' + step.n;
          console.error(chalk.yellow('! Step ' + step.n + ' of ' + runbook.steps.length + ' is ' + assessment.risk + ': ' + step.text));
          console.error('  ' + describeAction(step.action));
          for (const reason of assessment.reasons) console.error(chalk.gray('  - ' + reason));
          if (confirm === undefined) {
            console.error(chalk.red('  There is no terminal to ask, so the run stops here. Nothing more was run.'));
            return 'unavailable';
          }
          auditApproval(stateDir, 'approval_requested', 'cli', target, 'pending', { runbook: runbook.id, risk: assessment.risk });
          const yes = await confirm('Run step ' + step.n + '?');
          auditApproval(stateDir, yes ? 'approval_granted' : 'approval_denied', 'cli', target, yes ? 'success' : 'denied', { runbook: runbook.id });
          return yes ? 'approved' : 'denied';
        },
      }, options.resume?.options ?? {});

      const transcript = formatRunTranscript(runbook, result);
      if (result.status === 'done') console.log(transcript);
      else console.error(transcript);
      return result.status === 'done' ? 0 : 1;
    }),
  );
}

// ---------------------------------------------------------------------------
// vigyl catalog
// ---------------------------------------------------------------------------

function withCatalog(options: RunbookCommandOptions): { catalog: Catalog; problems: string[] } | undefined {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return undefined;
  const known = new Set(loadRunbooks(config.workspace_root).runbooks.keys());
  const loaded = loadCatalog(config.workspace_root, known);
  if (!loaded.ok) {
    console.error((loaded.missing === true ? chalk.yellow('! ') : chalk.red('✗ ')) + loaded.reason);
    return undefined;
  }
  return { catalog: loaded.catalog, problems: loaded.problems.map((problem) => problem.message) };
}

function printProblems(problems: readonly string[]): void {
  for (const problem of problems) console.log(chalk.yellow('! ' + problem));
}

export function catalogList(options: RunbookCommandOptions = {}): number {
  const loaded = withCatalog(options);
  if (loaded === undefined) return 1;
  const services = [...loaded.catalog.services.values()].sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));
  for (const service of services) {
    console.log(chalk.bold(service.name) + '  tier ' + service.tier + (service.owner === undefined ? '' : '  ' + service.owner));
    if (service.depends_on.length > 0) console.log(chalk.gray('  depends on: ' + service.depends_on.join(', ')));
  }
  printProblems(loaded.problems);
  return 0;
}

export function catalogShow(name: string, options: RunbookCommandOptions = {}): number {
  const loaded = withCatalog(options);
  if (loaded === undefined) return 1;
  const service = loaded.catalog.services.get(name);
  if (service === undefined) {
    console.error(chalk.red('✗ No service "' + name + '" in the catalog.'));
    return 1;
  }
  const dependents = impact(loaded.catalog, name);
  console.log(chalk.bold(service.name) + '  tier ' + service.tier);
  if (service.owner !== undefined) console.log('owner:       ' + service.owner);
  if (service.description !== undefined) console.log('description: ' + service.description);
  console.log('depends on:  ' + (service.depends_on.length > 0 ? service.depends_on.join(', ') : '(nothing)'));
  console.log('used by:     ' + (dependents.length > 0 ? dependents.length + ' service(s): vigyl catalog impact ' + name : '(nothing)'));
  console.log('runbooks:    ' + (service.runbooks.length > 0 ? service.runbooks.join(', ') : '(none)'));
  for (const url of service.dashboards) console.log('dashboard:   ' + url);
  for (const [key, value] of Object.entries(service.mcp)) console.log('mcp ' + key + ': ' + value);
  return 0;
}

export function catalogGraph(options: RunbookCommandOptions = {}): number {
  const loaded = withCatalog(options);
  if (loaded === undefined) return 1;
  console.log(renderGraph(loaded.catalog));
  printProblems(loaded.problems);
  return 0;
}

export function catalogImpact(name: string, options: RunbookCommandOptions = {}): number {
  const loaded = withCatalog(options);
  if (loaded === undefined) return 1;
  if (!loaded.catalog.services.has(name)) {
    console.error(chalk.red('✗ No service "' + name + '" in the catalog.'));
    return 1;
  }
  const hit = impact(loaded.catalog, name);
  if (hit.length === 0) {
    console.log('Nothing depends on ' + name + '.');
    return 0;
  }
  console.log(hit.length + ' service(s) depend on ' + name + ':');
  for (const entry of hit) {
    console.log('  ' + entry.name + chalk.gray('  tier ' + entry.tier + (entry.depth === 1 ? ', directly' : ', through ' + entry.via)));
  }
  return 0;
}

/** Exit 1 when the catalog has an unknown dependency, a cycle or an unknown runbook. */
export function catalogValidate(options: RunbookCommandOptions = {}): number {
  const loaded = withCatalog(options);
  if (loaded === undefined) return 1;
  if (loaded.problems.length > 0) {
    for (const problem of loaded.problems) console.error(chalk.red('✗ ' + problem));
    return 1;
  }
  console.log(chalk.green('✓ The catalog is valid: ' + loaded.catalog.services.size + ' service(s), no cycles, every dependency listed.'));
  return 0;
}
