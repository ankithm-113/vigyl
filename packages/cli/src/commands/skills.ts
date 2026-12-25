/**
 * `vigyl skills export <runbook-id> --out <dir>` and `vigyl skills import <dir>`
 * (part 3, feature 132). docs/SKILLS.md.
 *
 * An import is a draft: written to .vigyl/runbooks/<id>.md with
 * `reviewed: false`, it is skipped by every loader and refused by the runner
 * until a person edits the flag to true. No command here sets it.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import {
  ConfigError,
  SecurityLayer,
  SkillError,
  audit,
  exportSkill,
  importSkill,
  loadConfig,
  loadRunbooks,
  type McpTool,
  type VigylConfig,
} from '@vigylx/daemon';

export interface SkillsCommandOptions {
  loadConfig?: () => VigylConfig;
  /** The MCP tools a step may name; default none (offline), so every MCP step is at least write. */
  findTool?: (name: string) => McpTool | undefined;
}

function withConfig(load?: () => VigylConfig): VigylConfig | undefined {
  try {
    return (load ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

function riskContext(config: VigylConfig, options: SkillsCommandOptions) {
  return {
    findTool: options.findTool ?? (() => undefined),
    triggers: config.hitl.require_for,
    security: new SecurityLayer(config.workspace_root),
  };
}

export function skillsExport(id: string, flags: { out?: string }, options: SkillsCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  if (flags.out === undefined || flags.out.trim() === '') {
    console.error(chalk.red('✗ Give --out <dir>: the skill folder is written inside it.'));
    return 1;
  }
  const runbook = loadRunbooks(config.workspace_root).runbooks.get(id);
  if (runbook === undefined) {
    console.error(chalk.red('✗ No runbook "' + id + '" (vigyl runbook list).'));
    return 1;
  }
  try {
    const file = exportSkill(runbook, flags.out, riskContext(config, options));
    console.log(chalk.green('✓ Wrote ' + file));
    console.log(chalk.gray('  It says the steps run through Vigyl and its approvals; it carries no keys or paths of this server.'));
    return 0;
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof SkillError ? err.message : String(err))));
    return 1;
  }
}

export function skillsImport(dir: string, options: SkillsCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  try {
    const result = importSkill(dir, {
      workspaceRoot: config.workspace_root,
      context: riskContext(config, options),
      audit: (input) => audit(path.join(config.workspace_root, '.vigyl'), input),
      actor: 'cli',
    });
    console.log(chalk.green('✓ Draft runbook "' + result.id + '" with ' + result.steps + ' steps: ' + result.file));
    console.log(chalk.yellow('  UNREVIEWED. Vigyl will not run it until you read every step and change "reviewed: false" to "reviewed: true" by hand.'));
    return 0;
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof SkillError ? err.message : String(err))));
    return 1;
  }
}
