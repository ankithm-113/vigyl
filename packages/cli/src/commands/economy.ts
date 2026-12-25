/**
 * Part 3 features 179, 180 and 182 on the command line.
 *
 *   vigyl purchases [--json]              budget, waiting purchases, receipts
 *   vigyl purchases budget --currency usd --monthly 50.00 --per-purchase 20.00
 *   vigyl usage [--period YYYY-MM] [--json] [--export <file>]
 *   vigyl agent package-info <file>       a packaged agent's listing and manifest
 *   vigyl agent install-package <file>    installs a reviewed package after a typed yes
 *
 * Nothing here pays, approves a purchase or makes a network call. A
 * purchase is approved only in the Vigyl app; the budget only ever limits.
 */
import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import {
  AgentPackageError,
  ConfigError,
  checkAgentPackage,
  defaultPurchasesConfig,
  describeAgentPackage,
  formatPurchases,
  formatUsageReport,
  installAgentPackage,
  loadConfig,
  loadPurchases,
  meterUsage,
  parseAgentPackage,
  parseAmount,
  resolveConfigPath,
  setPurchaseBudget,
  signUsageReport,
  type VigylConfig,
} from '@vigylx/daemon';

const NL = String.fromCharCode(10);
const CURRENCY = new RegExp('^[a-z]{3}$');

export interface EconomyOptions {
  loadConfig?: () => VigylConfig;
  configPath?: string;
  json?: boolean;
  write?: (text: string) => void;
  now?: () => Date;
  /** Skip the typed yes (scripts). */
  yes?: boolean;
  prompt?: (question: string) => Promise<string>;
}

function configOf(options: EconomyOptions): VigylConfig {
  return (options.loadConfig ?? loadConfig)();
}

function fail(err: unknown): number {
  const message = err instanceof ConfigError || err instanceof AgentPackageError || err instanceof Error ? err.message : String(err);
  console.error(chalk.red('✗ ' + message));
  return 1;
}

function stateDir(config: VigylConfig): string {
  return path.join(config.workspace_root, '.vigyl');
}

export function purchasesList(options: EconomyOptions = {}): number {
  try {
    const config = configOf(options);
    const loaded = loadPurchases(stateDir(config));
    if (!loaded.ok) throw new Error(loaded.reason);
    const write = options.write ?? ((text: string) => console.log(text));
    write(options.json === true ? JSON.stringify(loaded.file, null, 2) : formatPurchases(loaded.file, config.purchases ?? defaultPurchasesConfig(), (options.now ?? (() => new Date()))()));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function purchasesBudget(values: { currency?: string; monthly?: string; perPurchase?: string }, options: EconomyOptions = {}): number {
  try {
    const currency = (values.currency ?? '').toLowerCase();
    if (!CURRENCY.test(currency)) throw new Error('Give --currency as a three-letter code such as usd.');
    const monthly = parseAmount(values.monthly ?? '', currency);
    const perPurchase = parseAmount(values.perPurchase ?? '', currency);
    if (monthly === undefined || perPurchase === undefined) throw new Error('Give --monthly and --per-purchase as amounts such as 50.00 (0 means nothing can be bought).');
    const config = configOf(options);
    const file = setPurchaseBudget(stateDir(config), { currency, monthly_minor: monthly, per_purchase_minor: perPurchase });
    (options.write ?? ((text: string) => console.log(text)))(formatPurchases(file, config.purchases ?? defaultPurchasesConfig(), (options.now ?? (() => new Date()))()).split(NL).slice(0, 2).join(NL));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function usageCommand(values: { period?: string; export?: string }, options: EconomyOptions = {}): number {
  try {
    const config = configOf(options);
    const dir = stateDir(config);
    const report = meterUsage({
      stateDir: dir,
      workspaceRoot: config.workspace_root,
      ...(values.period === undefined ? {} : { period: values.period }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    const write = options.write ?? ((text: string) => console.log(text));
    if (values.export !== undefined) {
      let key: string;
      try {
        key = fs.readFileSync(path.join(dir, 'license.key'), 'utf8').trim();
      } catch {
        throw new Error('Signing needs the licence key of this server: vigyl license activate <key>.');
      }
      const signed = signUsageReport(report, key);
      const target = path.resolve(values.export);
      fs.writeFileSync(target, JSON.stringify(signed, null, 2) + NL, { mode: 0o600 });
      write('Signed usage report for ' + report.period + ' written to ' + target + '. Give it to the billing server: POST /usage/report.');
      return 0;
    }
    write(options.json === true ? JSON.stringify(report, null, 2) : formatUsageReport(report));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

function readPackage(file: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new AgentPackageError(file + ' is not a readable JSON file.');
  }
  return parseAgentPackage(raw);
}

function rawConfigOf(options: EconomyOptions): Record<string, unknown> {
  const file = resolveConfigPath(options.configPath);
  if (!fs.existsSync(file)) return {};
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export function agentPackageInfo(file: string, options: EconomyOptions = {}): number {
  try {
    const pkg = readPackage(file);
    const config = configOf(options);
    const check = checkAgentPackage(pkg, { workspaceRoot: config.workspace_root, rawConfig: rawConfigOf(options) });
    const write = options.write ?? ((text: string) => console.log(text));
    write([...describeAgentPackage(pkg), 'Permissions (approved on install):', ...check.manifest.map((line) => '  ' + line),
      check.ok ? 'Ready to install.' : 'Cannot install yet:', ...check.problems.map((line) => '  - ' + line)].join(NL));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

async function inquirerPrompt(message: string): Promise<string> {
  const { value } = await inquirer.prompt<{ value: string }>([{ type: 'input', name: 'value', message }]);
  return value;
}

export async function agentPackageInstall(file: string, options: EconomyOptions & { upgrade?: boolean } = {}): Promise<number> {
  try {
    const pkg = readPackage(file);
    const config = configOf(options);
    const rawConfig = rawConfigOf(options);
    const check = checkAgentPackage(pkg, { workspaceRoot: config.workspace_root, rawConfig, ...(options.upgrade === true ? { upgrade: true } : {}) });
    const write = options.write ?? ((text: string) => console.log(text));
    write(describeAgentPackage(pkg).join(NL));
    if (!check.ok) throw new AgentPackageError(check.problems.join(' '));
    write(['Permissions this package asks for (enforced through its plugins):', ...check.manifest.map((line) => '  ' + line)].join(NL));
    const approved = options.yes === true || (await (options.prompt ?? inquirerPrompt)('Type yes to approve these permissions and install')).trim().toLowerCase() === 'yes';
    if (!approved) {
      write('Not installed.');
      return 1;
    }
    installAgentPackage(pkg, { workspaceRoot: config.workspace_root, rawConfig, approved: true, ...(options.upgrade === true ? { upgrade: true } : {}) });
    write(chalk.green('✓ ' + pkg.name + ' installed.') + ' Run it with /agent ' + pkg.name + ' <request>.');
    return 0;
  } catch (err) {
    return fail(err);
  }
}
