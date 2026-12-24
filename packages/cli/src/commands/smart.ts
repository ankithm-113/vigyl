/**
 * Part 2, features 61, 64 and 65 on the command line. None of these runs a
 * command:
 *
 *   vigyl memory list | forget <id> | clear --yes
 *       what the daemon remembers about this server (.vigyl/memory.json)
 *   vigyl run --dry-run "<request>"
 *       parse the request with the configured model and show what would run,
 *       its risk, the paths it names and the services it mentions
 *   vigyl explain "<command>"
 *       a plain-language explanation from the model, and a risk rating from
 *       Vigyl's own checks (never from the model)
 *
 * The dry run and explain each make one model call and are charged like
 * `vigyl analyze`; a failed call is refunded.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import {
  BillingManager,
  ConfigError,
  SecurityLayer,
  ServerMemory,
  Supervisor,
  buildDryRun,
  commandRequest,
  createProvider,
  evaluatePolicy,
  explainWithModel,
  formatCommandDryRun,
  formatExplanation,
  formatFacts,
  loadCatalog,
  loadConfig,
  loadPolicy,
  logger,
  rateCommand,
  resolveLlm,
  resolveShell,
  type LlmProvider,
  type ParsedCommand,
  type PolicyDecision,
  type SupervisorContext,
  type VigylConfig,
} from '@vigylx/daemon';

export interface SmartDeps {
  loadConfig?: () => VigylConfig;
  /** The model; tests pass a fake. Default: the supervisor's model from the config. */
  provider?: LlmProvider;
  /** The parser for --dry-run; tests pass a fake. */
  parse?: (request: string, context: SupervisorContext) => Promise<ParsedCommand>;
}

function config(deps: SmartDeps): VigylConfig | undefined {
  try {
    return (deps.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

function stateDir(root: string): string {
  return path.join(root, '.vigyl');
}

export function memoryList(deps: SmartDeps = {}): number {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const memory = new ServerMemory({ stateDir: stateDir(cfg.workspace_root) });
  const load = memory.load();
  if (!load.ok) {
    console.error(chalk.red('✗ ' + load.reason));
    return 1;
  }
  console.log(formatFacts(memory.list()));
  return 0;
}

export function memoryForget(id: string, deps: SmartDeps = {}): number {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const memory = new ServerMemory({ stateDir: stateDir(cfg.workspace_root) });
  if (!memory.forget(id)) {
    console.error(chalk.red('✗ No fact with id ' + id + ' (vigyl memory list shows them).'));
    return 1;
  }
  console.log(chalk.green('✓ Forgot ' + id + '.'));
  return 0;
}

export function memoryClear(flags: { yes?: boolean }, deps: SmartDeps = {}): number {
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const memory = new ServerMemory({ stateDir: stateDir(cfg.workspace_root) });
  if (flags.yes !== true) {
    console.error(chalk.yellow('This deletes everything Vigyl remembers about this server (' + memory.file + '). Run again with --yes.'));
    return 1;
  }
  const dropped = memory.clear();
  console.log(chalk.green('✓ Cleared server memory (' + dropped + ' fact(s)).'));
  return 0;
}

async function charged<T>(cfg: VigylConfig, work: () => Promise<{ value: T; refund: boolean }>): Promise<T | undefined> {
  const billing = new BillingManager({
    stateDir: stateDir(cfg.workspace_root),
    billingUrl: cfg.billing.url,
    freeLimit: cfg.billing.free_command_limit,
  });
  await billing.init();
  if (!billing.checkCommandAllowed().allowed) {
    console.error('The monthly free command limit has been reached.');
    return undefined;
  }
  billing.recordCommand();
  try {
    const { value, refund } = await work();
    if (refund) billing.refundCommand();
    return value;
  } catch (err) {
    billing.refundCommand();
    throw err;
  }
}

/** `vigyl run --dry-run "<request>"`. Without --dry-run it refuses: the CLI does not run requests. */
export async function runDryRun(request: string, flags: { dryRun?: boolean }, deps: SmartDeps = {}): Promise<number> {
  if (flags.dryRun !== true) {
    console.error('vigyl run only does dry runs: vigyl run --dry-run "<request>". To run a request, send it from Telegram, the app, Slack or the dashboard.');
    return 2;
  }
  if (request.trim() === '') {
    console.error('Usage: vigyl run --dry-run "<request>"');
    return 2;
  }
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    const security = new SecurityLayer(cfg.workspace_root);
    const memory = cfg.memory?.enabled === false ? undefined : new ServerMemory({ stateDir: stateDir(cfg.workspace_root) }).contextText(request);
    const parse = deps.parse ?? ((text: string, context: SupervisorContext) => new Supervisor(resolveLlm(cfg, 'supervisor')).parseCommand(text, context));
    const parsed = await charged(cfg, async () => ({
      value: await parse(request, {
        workspaceRoot: security.workspaceRoot,
        platform: process.platform,
        shell: resolveShell().label,
        ...(memory === undefined ? {} : { memory }),
      }),
      refund: false,
    }));
    if (parsed === undefined) return 1;
    const load = loadPolicy(cfg.workspace_root);
    const decision: PolicyDecision = load.status === 'invalid'
      ? { action: 'deny', ruleId: 'policy-invalid', message: 'policy.json is invalid (vigyl policy validate)' }
      : evaluatePolicy(load.policy, commandRequest(parsed, {
          role: 'owner',
          ...(load.policy.environment === undefined ? {} : { environment: load.policy.environment }),
        }));
    const catalog = loadCatalog(cfg.workspace_root);
    const report = buildDryRun({
      request,
      parsed,
      security,
      triggers: cfg.hitl.require_for,
      policy: decision,
      ...(catalog.ok ? { services: catalog.catalog.services.keys() } : {}),
    });
    console.log(formatCommandDryRun(report));
    return 0;
  } catch (err) {
    console.error(chalk.red('✗ The dry run failed: ' + (err instanceof Error ? err.message.split(String.fromCharCode(10))[0] : String(err))));
    return 1;
  } finally {
    logger.silent = wasSilent;
  }
}

/** `vigyl explain "<command>"`. The rating is from code; the text is the model's, labelled so. */
export async function explainCommandCli(command: string, deps: SmartDeps = {}): Promise<number> {
  if (command.trim() === '') {
    console.error('Usage: vigyl explain "<command>"');
    return 2;
  }
  const cfg = config(deps);
  if (cfg === undefined) return 1;
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    const security = new SecurityLayer(cfg.workspace_root);
    const rating = rateCommand(command, { security, triggers: cfg.hitl.require_for });
    let provider: LlmProvider | undefined = deps.provider;
    try {
      provider ??= createProvider(resolveLlm(cfg, 'supervisor'));
    } catch {
      // No usable model: the rating is still given, the explanation says unavailable.
      provider = undefined;
    }
    const explanation = await charged(cfg, async () => {
      const value = await explainWithModel(provider, command);
      return { value, refund: !value.ok };
    });
    if (explanation === undefined) return 1;
    console.log(formatExplanation(command, rating, explanation));
    return 0;
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof Error ? err.message.split(String.fromCharCode(10))[0] : String(err))));
    return 1;
  } finally {
    logger.silent = wasSilent;
  }
}
