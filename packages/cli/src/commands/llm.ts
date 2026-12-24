/**
 * `vigyl llm spend [--json]` (part 2 feature 113): this month's estimated
 * model spend per agent, from <workspace>/.vigyl/llm-spend.json, against
 * llm.budget when one is set. Read-only; no model is called.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import { ConfigError, LlmSpendLedger, formatSpend, loadConfig, type VigylConfig } from '@vigylx/daemon';

export interface LlmCommandOptions {
  loadConfig?: () => VigylConfig;
  json?: boolean;
  write?: (text: string) => void;
}

export function llmSpend(options: LlmCommandOptions = {}): number {
  let config: VigylConfig;
  try {
    config = (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red(err instanceof ConfigError ? err.message : String(err)));
    return 1;
  }
  const ledger = new LlmSpendLedger({ stateDir: path.join(config.workspace_root, '.vigyl'), budget: config.llm?.budget });
  const report = ledger.report();
  const write = options.write ?? ((text: string) => console.log(text));
  write(options.json === true ? JSON.stringify({ ...report, estimate: true }, null, 2) : formatSpend(report));
  return 0;
}
