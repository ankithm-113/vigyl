/**
 * `vigyl template list|apply <name>` (part 2, feature 104): ready setups for
 * WordPress, Next.js, Django, Laravel, a Node API and a static site.
 *
 * The templates are data in packages/cli/templates/<name>/ (template.json and
 * runbooks/*.md), shipped with the CLI. `apply` always shows every file it
 * will write first; `--dry-run` stops there. Otherwise it asks for a typed
 * yes. Nothing that exists is overwritten without --force. Probe URLs are
 * asked for (or taken from --url name=URL); a URL nobody confirmed keeps the
 * template's default and is flagged. Alerts are only suggested, in the notes.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import { askText, confirmTypedYes } from '../prompt';
import {
  ConfigError,
  TemplateError,
  applyPlan,
  formatTemplatePlan,
  loadConfig,
  loadTemplates,
  planTemplate,
  resolveConfigPath,
  type LoadedTemplate,
  type VigylConfig,
} from '@vigylx/daemon';

/** packages/cli/templates, from dist/commands or test-dist/commands. */
export function bundledTemplatesDir(): string {
  return path.join(__dirname, '..', '..', 'templates');
}

export interface TemplateCommandOptions {
  templatesDir?: string;
  loadConfig?: () => VigylConfig;
  configPath?: string;
  /** Ask a question; undefined means no answer. */
  prompt?: (message: string, fallback: string) => Promise<string | undefined>;
  isTTY?: boolean;
}

async function terminalPrompt(message: string, fallback: string): Promise<string | undefined> {
  return askText(message, fallback === '' ? {} : { default: fallback });
}

function fail(err: unknown): number {
  const message = err instanceof Error ? err.message : String(err);
  console.error(chalk.red('✗ ' + message));
  return 1;
}

function templatesOf(options: TemplateCommandOptions): Map<string, LoadedTemplate> {
  return loadTemplates(options.templatesDir ?? bundledTemplatesDir());
}

export function templateList(options: TemplateCommandOptions = {}): number {
  try {
    const all = templatesOf(options);
    if (all.size === 0) {
      console.log(chalk.gray('No templates found.'));
      return 0;
    }
    for (const template of all.values()) {
      const { data } = template;
      console.log(`${chalk.bold(data.name.padEnd(12))} ${data.title}`);
      console.log(chalk.gray(`             ${data.catalog.length} catalog services, ${data.health.length} probes, ${data.runbooks.length} runbooks, ${data.alerts.length} suggested alerts`));
    }
    console.log(chalk.gray('Apply one: vigyl template apply <name> --dry-run'));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export interface TemplateApplyFlags {
  dryRun?: boolean;
  force?: boolean;
  yes?: boolean;
  url?: string[];
}

/** --url name=https://... pairs. */
export function parseUrlFlags(values: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const value of values) {
    const at = value.indexOf('=');
    if (at <= 0) throw new TemplateError(`--url takes name=URL, not "${value}"`);
    out[value.slice(0, at).trim()] = value.slice(at + 1).trim();
  }
  return out;
}

export async function templateApply(name: string, flags: TemplateApplyFlags = {}, options: TemplateCommandOptions = {}): Promise<number> {
  try {
    const template = templatesOf(options).get(name);
    if (template === undefined) throw new TemplateError(`No template called "${name}". See: vigyl template list`);
    let config: VigylConfig;
    try {
      config = (options.loadConfig ?? loadConfig)();
    } catch (err) {
      throw new ConfigError(err instanceof Error ? err.message : String(err));
    }
    const configFile = resolveConfigPath(options.configPath);
    const urls = parseUrlFlags(flags.url);

    // Ask for each probe URL nobody gave, unless this is a dry run or a script.
    const interactive = flags.dryRun !== true && flags.yes !== true && (options.prompt !== undefined || (options.isTTY ?? process.stdin.isTTY === true));
    if (interactive) {
      for (const probe of template.data.health) {
        if (probe.url === undefined || urls[probe.name] !== undefined) continue;
        // No answer: the same as not asking (a script); the URL stays unconfirmed.
        const answer = (await (options.prompt ?? terminalPrompt)(`URL for ${probe.name} (${probe.ask})`, probe.url))?.trim();
        if (answer === undefined) break;
        if (answer !== '') urls[probe.name] = answer;
      }
    }

    const plan = planTemplate(template, {
      workspaceRoot: config.workspace_root,
      configFile,
      urls,
      ...(flags.force === true ? { force: true } : {}),
    });
    console.log(formatTemplatePlan(plan));
    if (flags.dryRun === true) {
      console.log('');
      console.log(chalk.gray('Dry run: nothing was written.'));
      return 0;
    }
    if (plan.conflicts.length > 0 && flags.force !== true) {
      console.error(chalk.red('✗ Some of this is already set up; nothing was written. Use --force to replace those entries.'));
      return 1;
    }
    if (plan.writes.length === 0) {
      console.log('Nothing to write.');
      return 0;
    }
    if (flags.yes !== true) {
      const ask = options.prompt ?? terminalPrompt;
      if (!(await confirmTypedYes('Type yes to write these files', (message) => ask(message, '')))) {
        console.log('Nothing was written.');
        return 1;
      }
    }
    const written = applyPlan(plan, { ...(flags.force === true ? { force: true } : {}) });
    console.log(chalk.green(`✓ ${template.data.title}: wrote ${written.length} files.`));
    if (written.includes(configFile)) console.log('  Restart the daemon to start the new health probes.');
    console.log(`  Notes, suggested alerts and what to check: ${path.join(config.workspace_root, '.vigyl', 'templates', name + '.md')}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function templateDirExists(options: TemplateCommandOptions = {}): boolean {
  return fs.existsSync(options.templatesDir ?? bundledTemplatesDir());
}
