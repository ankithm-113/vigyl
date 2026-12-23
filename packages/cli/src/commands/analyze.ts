import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import * as daemon from '@vigylx/daemon';
import {
  BillingManager, ConfigError, createProvider, loadConfig, logger, redactSecrets, resolveLlm,
  type LlmProvider, type VigylConfig,
} from '@vigylx/daemon';

// Temporary until the daemon exports the log analysis contract.
type LogSource = { kind: 'file'; path: string } | { kind: 'service'; name: string };

export interface LogAnalysisResult {
  source: string;
  linesRead: number;
  errorCount: number;
  warningCount: number;
  timeRange: { first: string; last: string } | null;
  summary: string;
  anomalies: Array<{
    severity: 'critical' | 'high' | 'medium' | 'low';
    description: string;
    lines: string[];
  }>;
  suggestions: Array<{ fix: string; command: string | null }>;
}

interface LogAnalysisError extends Error {
  code: 'not_found' | 'not_allowed' | 'unreadable' | 'bad_service' | 'no_logs' | 'model_failed' | 'limit_reached';
}

interface LogAnalyzerOptions {
  llm: LlmProvider;
  allowAnyPath: boolean;
  allowedPaths: string[];
  onProgress?: (stage: 'reading' | 'analysing', lines?: number) => void;
}

export type AnalyzeLogs = (source: LogSource, options: LogAnalyzerOptions) => Promise<LogAnalysisResult>;
const { analyzeLogs } = daemon as typeof daemon & { analyzeLogs?: AnalyzeLogs };

type AnalyzeConfig = Pick<VigylConfig, 'workspace_root' | 'billing' | 'provider' | 'openai' | 'anthropic'> & {
  analyze?: { paths: string[] };
};

interface Dependencies {
  analyzeLogs?: AnalyzeLogs;
  loadConfig?: () => AnalyzeConfig;
  stderrIsTTY?: boolean;
}

export interface AnalyzeOptions {
  file?: string;
  service?: string;
  json?: boolean;
}

const messages: Record<LogAnalysisError['code'], string> = {
  not_found: 'The log source was not found.',
  not_allowed: 'Access to this log source is not allowed.',
  unreadable: 'Vigyl could not read the log source.',
  bad_service: 'Enter a valid systemd unit or pm2 process name.',
  no_logs: 'The log source contains no log lines.',
  model_failed: 'The configured model could not analyse the logs.',
  limit_reached: 'The monthly free command limit has been reached.',
};

function errorMessage(error: unknown): string {
  if (error instanceof ConfigError) return 'Check your Vigyl configuration with vigyl doctor.';
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(messages, error.code)) {
    return messages[error.code as LogAnalysisError['code']];
  }
  return 'Vigyl could not complete the log analysis.';
}

const note = 'Not run. To run one, send it to Vigyl from your phone, Slack, Telegram or the dashboard terminal; destructive ones still need approval.';
const severityColor = { critical: chalk.red.bold, high: chalk.red, medium: chalk.yellow, low: chalk.cyan };

function render(result: LogAnalysisResult): string {
  const { source, summary, linesRead, errorCount, warningCount, timeRange, anomalies, suggestions } = result;
  const lines = [
    chalk.bold(`Log analysis · ${source}`),
    summary,
    `${linesRead} lines · ${errorCount} errors · ${warningCount} warnings`,
  ];
  if (timeRange) lines.push(`${timeRange.first} – ${timeRange.last}`);
  if (anomalies.length) {
    lines.push('', chalk.bold('Anomalies'));
    for (const anomaly of anomalies) {
      const tag = severityColor[anomaly.severity](`[${anomaly.severity}]`);
      lines.push(`${tag} ${anomaly.description}`);
      for (const line of anomaly.lines.slice(0, 2)) lines.push(chalk.dim(`  ${line}`));
    }
  }
  if (suggestions.length) {
    lines.push('', chalk.bold('Suggestions'));
    suggestions.forEach(({ fix, command }, index) => {
      lines.push(`${index + 1}. ${fix}`);
      if (command) lines.push(`$ ${command}`);
    });
    lines.push('', note);
  }
  return lines.join(String.fromCharCode(10));
}

function allowedPaths(config: AnalyzeConfig): string[] {
  const paths = [config.workspace_root];
  for (const entry of config.analyze?.paths ?? []) {
    try {
      paths.push(realpathSync.native(entry));
    } catch {
      // A missing remote allow-list entry should not block local analysis.
    }
  }
  return paths;
}

export async function analyze(options: AnalyzeOptions, deps: Dependencies = {}): Promise<number> {
  const { file, service } = options;
  let source: LogSource;
  if (file?.trim() && service === undefined) {
    source = { kind: 'file', path: file };
  } else if (service?.trim() && file === undefined) {
    source = { kind: 'service', name: service };
  } else {
    console.error('Usage: vigyl analyze (--file <path> | --service <name>) [--json]');
    return 2;
  }
  const run = deps.analyzeLogs ?? analyzeLogs;
  if (!run) {
    console.error('This version of the Vigyl daemon does not support log analysis.');
    return 1;
  }

  // loadConfig can send warnings and debug metadata to stdout, even in JSON mode.
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    const config = (deps.loadConfig ?? loadConfig)();
    const billing = new BillingManager({
      stateDir: path.join(config.workspace_root, '.vigyl'),
      billingUrl: config.billing.url,
      freeLimit: config.billing.free_command_limit,
    });
    await billing.init();
    if (!billing.checkCommandAllowed().allowed) {
      console.error(messages.limit_reached);
      return 1;
    }
    const settings: LogAnalyzerOptions = {
      llm: createProvider(resolveLlm(config)),
      allowAnyPath: true,
      allowedPaths: allowedPaths(config),
      onProgress(stage, count) {
        if (!(deps.stderrIsTTY ?? process.stderr.isTTY)) return;
        console.error(stage === 'reading' ? 'reading...' : `analysing ${count ?? 0} lines...`);
      },
    };
    billing.recordCommand();
    let result: LogAnalysisResult;
    try {
      result = await run(source, settings);
    } catch (error) {
      billing.refundCommand();
      throw error;
    }
    const safe = redactSecrets(result) as LogAnalysisResult;
    console.log(options.json ? JSON.stringify(safe) : render(safe));
    return 0;
  } catch (error) {
    console.error(errorMessage(error));
    return 1;
  } finally {
    logger.silent = wasSilent;
  }
}
