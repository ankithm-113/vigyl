import * as path from 'node:path';
import chalk from 'chalk';
import {
  BillingManager, ConfigError, InvestigateConfigSchema, McpHub, buildInvestigateDeps, createProvider, isValidServiceName,
  loadConfig, logger, redactSecrets, resolveLlm, runInvestigation,
  type InvestigationResult, type LlmProvider, type McpClientFactory, type VigylConfig,
} from '@vigylx/daemon';

type InvestigateConfig = Pick<VigylConfig, 'workspace_root' | 'billing' | 'provider' | 'openai' | 'anthropic' | 'mcp_servers' | 'investigate'> & {
  analyze?: { paths: string[] };
};

interface Dependencies {
  loadConfig?: () => InvestigateConfig;
  llm?: LlmProvider;
  mcpFactory?: McpClientFactory;
  now?: () => number;
}

export interface InvestigateOptions {
  service?: string;
  json?: boolean;
}

export const USAGE = 'Usage: vigyl investigate "<incident title>" [--service <name>] [--json]';

const verdictColor = { validated: chalk.red.bold, inconclusive: chalk.yellow, invalidated: chalk.gray };

function render(result: InvestigationResult): string {
  const lines = [chalk.bold(`Investigation · ${result.incident.title}`)];
  const changes = result.correlation?.changes ?? [];
  if (changes.length > 0) {
    lines.push('', chalk.bold('Changes just before'));
    for (const change of changes.slice(0, 5)) {
      lines.push(`${change.minutesBefore} min before · ${change.kind} · ${change.title} ${chalk.dim(`[${change.source.tool} ${change.source.id}]`)}`);
    }
  }
  lines.push('', chalk.bold('Hypotheses'));
  if (result.hypotheses.length === 0) lines.push('none');
  for (const h of result.hypotheses) {
    lines.push(`${h.rank}. ${h.title} ${verdictColor[h.verdict](`[${h.verdict}]`)} ${Math.round(h.confidence * 100)}%`);
    if (h.explanation !== '') lines.push(chalk.dim(`   ${h.explanation}`));
    for (const citation of h.citations.slice(0, 3)) lines.push(chalk.dim(`   ${citation.check}: ${citation.line}`));
    const refused = h.checks.filter((check) => check.status === 'refused').map((check) => check.name);
    if (refused.length > 0) lines.push(chalk.dim(`   refused (not read-only): ${refused.join(', ')}`));
  }
  if (result.timedOut) lines.push('', 'Some checks did not run: the time limit was reached.');
  lines.push('', 'Investigation only reads; nothing was changed.');
  return lines.join(String.fromCharCode(10));
}

/** `vigyl investigate "<title>"`: the same read-only investigation the app runs, from this machine. */
export async function investigateCommand(title: string, options: InvestigateOptions, deps: Dependencies = {}): Promise<number> {
  if (typeof title !== 'string' || title.trim() === '') {
    console.error(USAGE);
    return 2;
  }
  if (options.service !== undefined && !isValidServiceName(options.service)) {
    console.error('The service must be a name: letters, digits, @ . _ and -.');
    return 2;
  }
  // loadConfig and the MCP hub can log to stdout, even in JSON mode.
  const wasSilent = logger.silent;
  logger.silent = true;
  let hub: McpHub | undefined;
  try {
    const config = (deps.loadConfig ?? loadConfig)();
    const settings = config.investigate ?? InvestigateConfigSchema.parse({});
    const billing = new BillingManager({
      stateDir: path.join(config.workspace_root, '.vigyl'),
      billingUrl: config.billing.url,
      freeLimit: config.billing.free_command_limit,
    });
    await billing.init();
    hub = new McpHub(config.mcp_servers ?? [], deps.mcpFactory ? { factory: deps.mcpFactory } : {});
    await hub.init();
    const investigateDeps = buildInvestigateDeps({
      workspaceRoot: config.workspace_root,
      analyzePaths: config.analyze?.paths ?? [],
      settings,
      llm: deps.llm ?? createProvider(resolveLlm(config as VigylConfig, 'investigate')),
      mcp: hub,
      actor: 'cli',
    });
    const incident = {
      title: title.trim(),
      startedAt: (deps.now ?? Date.now)(),
      ...(options.service ? { service: options.service } : {}),
      symptoms: [],
    };
    const outcome = await runInvestigation(incident, investigateDeps, { enabled: settings.enabled, billing });
    if (outcome.status !== 'investigation') {
      console.error(outcome.message);
      return 1;
    }
    const safe = redactSecrets(outcome.result) as InvestigationResult;
    console.log(options.json ? JSON.stringify(safe) : render(safe));
    return 0;
  } catch (error) {
    console.error(error instanceof ConfigError ? 'Check your Vigyl configuration with vigyl doctor.' : 'Vigyl could not complete the investigation.');
    return 1;
  } finally {
    await hub?.close().catch(() => undefined);
    logger.silent = wasSilent;
  }
}
