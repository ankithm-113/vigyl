/**
 * `vigyl agent` — custom agents: an owner-written prompt plus the MCP tools it
 * may use, in <workspace>/.vigyl/agents/<name>.json (docs/AGENTS.md).
 *
 * `run` is the same runner the daemon uses for "/agent <name> <request>", in
 * this process: the same tool gate, one command against the plan. A call the
 * gate says needs approval is put to the person at this terminal, one call at
 * a time; with no terminal to ask, it is refused. Nothing in the file, and no
 * flag here, approves in advance. CLI runs are not added to the daemon's
 * history: the running daemon owns that file and would overwrite it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import {
  AGENT_LIMITS,
  BillingManager,
  ConfigError,
  McpHub,
  agentFilePath,
  agentTemplate,
  createProvider,
  ensureAgentsDir,
  handleAgentRequest,
  isAgentName,
  loadAgentFile,
  loadAgents,
  loadConfig,
  logger,
  resolveLlm,
  resultToText,
  type CommandResult,
  type LlmProvider,
  type McpServerConfig,
  type VigylConfig,
} from '@vigylx/daemon';

/** The parts of McpHub `validate` and `run` use; tests pass a fake. */
export type AgentHub = Pick<McpHub, 'init' | 'getToolManifest' | 'callTool' | 'close'>;

export interface AgentCommandOptions {
  loadConfig?: () => VigylConfig;
  hub?: (servers: readonly McpServerConfig[]) => AgentHub;
  llm?: LlmProvider;
  billing?: Pick<BillingManager, 'init' | 'checkCommandAllowed' | 'recordCommand'>;
  /** Ask the person at the terminal. Default: an inquirer prompt when stdin is a TTY. */
  confirm?: (question: string) => Promise<boolean>;
  isTTY?: boolean;
}

const NL = String.fromCharCode(10);

function withConfig(options: AgentCommandOptions): VigylConfig | undefined {
  try {
    return (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

function badName(name: string): number {
  console.error(chalk.red('✗ "' + name + '" is not an agent name: 1 to 40 of a-z, 0-9 and -.'));
  return 2;
}

function configuredModel(config: VigylConfig): string {
  return resolveLlm(config).model;
}

export function agentCreate(name: string, options: AgentCommandOptions = {}): number {
  if (!isAgentName(name)) return badName(name);
  const config = withConfig(options);
  if (config === undefined) return 1;

  ensureAgentsDir(config.workspace_root);
  const file = agentFilePath(config.workspace_root, name);
  try {
    // 'wx': never overwrite an agent someone has already written.
    fs.writeFileSync(file, agentTemplate(name), { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      console.error(chalk.red('✗ Agent ' + name + ' already exists: ' + file));
      return 1;
    }
    throw err;
  }
  console.log(chalk.green('✓ Created ' + file));
  console.log('  Edit the description, systemPrompt and tools, then check it:');
  console.log('    vigyl agent validate ' + name);
  console.log('  Call it from the app, Telegram, Slack or the dashboard terminal:');
  console.log('    /agent ' + name + ' <your request>');
  return 0;
}

export function agentList(options: AgentCommandOptions = {}): number {
  const config = withConfig(options);
  if (config === undefined) return 1;
  // Skipped files are printed below; the logger's own warning would repeat them.
  const wasSilent = logger.silent;
  logger.silent = true;
  const loaded = (() => {
    try {
      return loadAgents(config.workspace_root, { configuredModel: configuredModel(config) });
    } finally {
      logger.silent = wasSilent;
    }
  })();

  if (loaded.agents.size === 0 && loaded.skipped.length === 0) {
    console.log(chalk.gray('No agents yet. Create one: vigyl agent create my-agent'));
    return 0;
  }
  for (const agent of loaded.agents.values()) {
    console.log(chalk.bold(agent.name) + '  ' + agent.description);
    console.log(chalk.gray('  tools: ' + (agent.tools.length > 0 ? agent.tools.join(', ') : '(none)')));
  }
  for (const skipped of loaded.skipped) {
    console.log(chalk.yellow('! skipped ' + path.basename(skipped.file) + ': ' + skipped.reason));
  }
  console.log(chalk.gray('Tools are checked against the connected MCP servers by: vigyl agent validate <name>'));
  return 0;
}

export function agentShow(name: string, options: AgentCommandOptions = {}): number {
  if (!isAgentName(name)) return badName(name);
  const config = withConfig(options);
  if (config === undefined) return 1;
  const file = agentFilePath(config.workspace_root, name);
  const loaded = loadAgentFile(file, { configuredModel: configuredModel(config) });
  if (!loaded.ok) {
    console.error(chalk.red('✗ ' + name + ': ' + loaded.reason));
    return 1;
  }
  const agent = loaded.agent;
  console.log(chalk.bold(agent.name) + '  ' + agent.description);
  console.log('file:  ' + file);
  console.log('model: ' + (agent.model ?? configuredModel(config) + ' (configured)'));
  console.log('tools: ' + (agent.tools.length > 0 ? agent.tools.join(', ') : '(none)'));
  console.log('system prompt (' + agent.systemPrompt.length + '/' + AGENT_LIMITS.systemPrompt + ' characters):');
  console.log(agent.systemPrompt.split(NL).map((line) => '  ' + line).join(NL));
  return 0;
}

/** Connect the configured MCP servers, run `work`, always close them. */
async function withHub<T>(config: VigylConfig, options: AgentCommandOptions, work: (hub: AgentHub) => Promise<T>): Promise<T> {
  const hub = (options.hub ?? ((servers) => new McpHub(servers)))(config.mcp_servers ?? []);
  try {
    await hub.init();
    return await work(hub);
  } finally {
    await hub.close();
  }
}

/** Quiet the daemon's logger: its info lines are not for this terminal. */
async function quietly<T>(work: () => Promise<T>): Promise<T> {
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    return await work();
  } finally {
    logger.silent = wasSilent;
  }
}

export async function agentValidate(name: string, options: AgentCommandOptions = {}): Promise<number> {
  if (!isAgentName(name)) return badName(name);
  const config = withConfig(options);
  if (config === undefined) return 1;
  const file = agentFilePath(config.workspace_root, name);

  const shape = loadAgentFile(file, { configuredModel: configuredModel(config) });
  if (!shape.ok) {
    console.error(chalk.red('✗ ' + name + ': ' + shape.reason));
    return 1;
  }
  return quietly(() =>
    withHub(config, options, async (hub) => {
      const connected = hub.getToolManifest().map((tool) => tool.name);
      const full = loadAgentFile(file, { configuredModel: configuredModel(config), connectedTools: connected });
      if (!full.ok) {
        console.error(chalk.red('✗ ' + name + ': ' + full.reason));
        console.error(chalk.gray('  Connected tools: ' + (connected.length > 0 ? connected.join(', ') : '(none)')));
        return 1;
      }
      console.log(chalk.green('✓ ' + name + ' is valid (' + full.agent.tools.length + ' tool(s), all connected)'));
      return 0;
    }),
  );
}

async function defaultConfirm(question: string): Promise<boolean> {
  const answer = await inquirer.prompt<{ ok: boolean }>([{ type: 'confirm', name: 'ok', message: question, default: false }]);
  return answer.ok;
}

function render(result: CommandResult): { text: string; ok: boolean } {
  switch (result.status) {
    case 'tool_result':
      return { text: result.text, ok: !result.isError };
    case 'limit_reached':
      return { text: result.message, ok: false };
    case 'rejected':
    case 'busy':
    case 'error':
      return { text: result.reason, ok: false };
    case 'approval_required':
      return { text: 'Needs approval: ' + result.command, ok: false };
    default:
      return { text: 'The agent stopped (' + result.status + ').', ok: false };
  }
}

export async function agentRun(name: string, request: string, options: AgentCommandOptions = {}): Promise<number> {
  if (!isAgentName(name)) return badName(name);
  const config = withConfig(options);
  if (config === undefined) return 1;
  const interactive = options.isTTY ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const confirm = options.confirm ?? (interactive ? defaultConfirm : undefined);

  return quietly(async () => {
    const billing = options.billing ?? new BillingManager({
      stateDir: path.join(config.workspace_root, '.vigyl'),
      billingUrl: config.billing.url,
      freeLimit: config.billing.free_command_limit,
    });
    await billing.init();
    const allowance = billing.checkCommandAllowed();
    if (!allowance.allowed) {
      console.error(chalk.red('✗ ' + allowance.message));
      return 1;
    }

    const result = await withHub(config, options, (hub) =>
      handleAgentRequest(
        { name, request: request.trim() },
        {
          workspaceRoot: config.workspace_root,
          configuredModel: configuredModel(config),
          llm: options.llm ?? createProvider(resolveLlm(config)),
          tools: hub.getToolManifest(),
          triggers: config.hitl.require_for,
          charge: () => billing.recordCommand(),
          callTool: async (call) => {
            try {
              const raw = await hub.callTool(call.tool, call.args);
              return { text: resultToText(raw), isError: raw.isError === true };
            } catch (err) {
              return { text: 'That did not work: ' + (err instanceof Error ? err.message : String(err)), isError: true };
            }
          },
          onApprovalNeeded: async (call, reasons) => {
            console.error(chalk.yellow('! ' + call.description));
            console.error('  ' + call.tool + ' ' + JSON.stringify(call.args));
            for (const reason of reasons) console.error(chalk.gray('  - ' + reason));
            if (confirm === undefined) {
              return { status: 'rejected', reason: 'This tool call needs approval and there is no terminal to ask. Nothing was run.' };
            }
            if (await confirm('Run this tool call?')) return 'approved';
            return { status: 'rejected', reason: 'Denied. ' + call.tool + ' was not run.' };
          },
          onProgress: (line) => {
            if (interactive) console.error(chalk.gray(line));
          },
        },
      ),
    );

    const shown = render(result);
    if (shown.ok) console.log(shown.text);
    else console.error(chalk.red('✗ ' + shown.text));
    return shown.ok ? 0 : 1;
  });
}

export function agentRemove(name: string, options: AgentCommandOptions = {}): number {
  if (!isAgentName(name)) return badName(name);
  const config = withConfig(options);
  if (config === undefined) return 1;
  const file = agentFilePath(config.workspace_root, name);
  try {
    if (!fs.lstatSync(file).isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    fs.unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      console.error(chalk.red('✗ No agent called ' + name + '.'));
      return 1;
    }
    throw err;
  }
  console.log(chalk.green('✓ Removed ' + file));
  return 0;
}
