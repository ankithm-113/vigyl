/**
 * `vigyl plugin` — third-party MCP servers that add tools for Vigyl.
 *
 * The registry is the plugins/registry.json bundled with this CLI; nothing is
 * fetched to decide what to install. Installing shows exactly what will run
 * and needs a typed "yes"; npm runs with --ignore-scripts and the result is
 * checked against the registry's sha512 before anything is written to the
 * config. A plugin is installed disabled and `enable` asks again.
 *
 * Environment values are never asked for or stored here: the config names the
 * variables and the operator puts the values in .env.
 *
 * Paid plugins (Month 16): installing one needs this server's licence to list
 * it as bought, asked of the billing server at install time. `vigyl plugin
 * buy` only prints a Stripe Checkout link; nothing is charged from here.
 *
 * Permission manifests (part 2, feature 103): install shows the plugin's
 * declared tools, env, network and files before the typed yes and records the
 * approved manifest in its config entry. `upgrade` shows what changed and
 * asks again when anything did; `approve` records the registry's manifest for
 * a plugin installed before manifests existed. The daemon will not start a
 * plugin without an approved manifest.
 */
import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import {
  BillingManager,
  ConfigError,
  PluginError,
  addPluginServer,
  approvedPermissions,
  describePermissions,
  diffPermissions,
  findPlugin,
  needsReapproval,
  setPluginPermissions,
  upgradePlugin,
  findPluginServer,
  installPlugin,
  isPaidPlugin,
  listPluginServers,
  loadConfig,
  loadRegistry,
  payoutShare,
  pluginDir,
  readPluginRecord,
  removePluginDir,
  removePluginServer,
  resolveConfigPath,
  searchRegistry,
  setPluginEnabled,
  verifyInstalled,
  type NpmRunner,
  type PluginCheckout,
  type PluginEntry,
  type RefreshResult,
  type PluginRegistry,
  type VigylConfig,
} from '@vigylx/daemon';

export interface PluginCommandOptions {
  /** A registry file instead of the bundled one (tests, or a local review). */
  registry?: string;
  /** vigyl.config.json; defaults to the one the daemon would load. */
  configPath?: string;
  loadConfig?: () => VigylConfig;
  npm?: NpmRunner;
  /** Asks a question and returns the typed answer. */
  prompt?: (message: string) => Promise<string>;
  /** Skip the typed confirmation (for scripts). */
  yes?: boolean;
  /** Where missing variables are looked for; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** The licence check for paid plugins; defaults to the server's BillingManager. */
  billing?: (config: VigylConfig) => PluginBilling;
}

/** What a paid plugin's install and purchase need from billing. */
export interface PluginBilling {
  refresh(): Promise<RefreshResult>;
  purchasedPlugins(): string[];
  pluginCheckout(plugin: string): Promise<PluginCheckout>;
}

function billingOf(options: PluginCommandOptions, config: VigylConfig): PluginBilling {
  if (options.billing) return options.billing(config);
  return new BillingManager({
    stateDir: path.join(config.workspace_root, '.vigyl'),
    billingUrl: config.billing.url,
    freeLimit: config.billing.free_command_limit,
  });
}

function priceOf(entry: PluginEntry): string {
  return '$' + ((entry.price_cents ?? 0) / 100).toFixed(2);
}

const NL = String.fromCharCode(10);

/**
 * The registry shipped with this CLI: dist/plugins/registry.json in the
 * published package (copied there by prepack), or the repo's
 * plugins/registry.json in a checkout.
 */
export function bundledRegistryPath(): string {
  const candidates = [
    path.join(__dirname, '..', 'plugins', 'registry.json'),
    path.join(__dirname, '..', '..', '..', '..', 'plugins', 'registry.json'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? (candidates[0] as string);
}

async function inquirerPrompt(message: string): Promise<string> {
  const { value } = await inquirer.prompt<{ value: string }>([{ type: 'input', name: 'value', message }]);
  return value;
}

function fail(err: unknown): number {
  const message = err instanceof PluginError || err instanceof ConfigError || err instanceof Error ? err.message : String(err);
  console.error(chalk.red('✗ ' + message));
  return 1;
}

function registryOf(options: PluginCommandOptions): PluginRegistry {
  return loadRegistry(options.registry ?? bundledRegistryPath());
}

interface ConfigContext {
  config: VigylConfig;
  file: string;
  raw: Record<string, unknown>;
}

/** The validated config (for the workspace) and the raw file (to edit). */
function configContext(options: PluginCommandOptions): ConfigContext {
  const file = resolveConfigPath(options.configPath);
  const config = options.loadConfig ? options.loadConfig() : loadConfig(file);
  if (!fs.existsSync(file)) {
    throw new ConfigError(`Plugins are recorded in ${file}, which does not exist. Run 'vigyl init' first.`);
  }
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError(`${file} must contain a JSON object.`);
  }
  return { config, file, raw: raw as Record<string, unknown> };
}

/** Write the config atomically, keeping its permissions (it can hold keys). */
function writeConfig(file: string, raw: Record<string, unknown>): void {
  const mode = fs.statSync(file).mode & 0o777;
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(raw, null, 2) + NL, { encoding: 'utf-8', mode });
  fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

async function confirmed(options: PluginCommandOptions, question: string): Promise<boolean> {
  if (options.yes === true) return true;
  const answer = await (options.prompt ?? inquirerPrompt)(question);
  return answer.trim().toLowerCase() === 'yes';
}

function describeEntry(entry: PluginEntry): string[] {
  return [
    `${chalk.bold(entry.name)} — ${entry.description}`,
    `  Package:   ${entry.package}@${entry.version}`,
    `  Integrity: ${entry.integrity}`,
    `  Runs:      ${entry.command} ${entry.bin} (inside the package)`,
    `  Needs:     ${entry.env.length > 0 ? entry.env.join(', ') + ' (values go in .env; Vigyl never stores them)' : 'no environment variables'}`,
    `  Homepage:  ${entry.homepage}`,
    ...(isPaidPlugin(entry)
      ? [`  Price:     ${priceOf(entry)} once, per licence (${Math.round(payoutShare(entry) * 100)}% to ${entry.author})`]
      : []),
    '  Permissions (approved on install, enforced by the daemon):',
    ...describePermissions(entry.permissions).map((line) => '    ' + line),
  ];
}

function missingEnv(names: readonly string[], env: NodeJS.ProcessEnv): string[] {
  return names.filter((name) => (env[name] ?? '').trim() === '');
}

function envNamesOf(server: Record<string, unknown>): string[] {
  const env = server['env'];
  return env && typeof env === 'object' && !Array.isArray(env) ? Object.keys(env) : [];
}

// ---- search / info ---------------------------------------------------------

export function pluginSearch(query: string | undefined, options: PluginCommandOptions = {}): number {
  try {
    const found = searchRegistry(registryOf(options), query ?? '');
    if (found.length === 0) {
      console.log(chalk.gray(query ? `No plugin matches "${query}".` : 'The registry has no plugins yet.'));
      return 0;
    }
    for (const entry of found) console.log(`${chalk.bold(entry.name)}  ${entry.version}  ${entry.description}`);
    console.log(chalk.gray(NL + 'Details: vigyl plugin info <name>'));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function pluginInfo(name: string, options: PluginCommandOptions = {}): number {
  try {
    const entry = findPlugin(registryOf(options), name);
    for (const line of describeEntry(entry)) console.log(line);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

// ---- install ---------------------------------------------------------------

export async function pluginInstall(name: string, options: PluginCommandOptions = {}): Promise<number> {
  try {
    const entry = findPlugin(registryOf(options), name);
    const ctx = configContext(options);
    if (findPluginServer(ctx.raw, entry.name)) {
      throw new PluginError('already_installed', `${entry.name} is already installed. See: vigyl plugin list`);
    }
    if (fs.existsSync(pluginDir(ctx.config.workspace_root, entry.name))) {
      throw new PluginError(
        'already_installed',
        `${pluginDir(ctx.config.workspace_root, entry.name)} already exists. Run 'vigyl plugin remove ${entry.name}' first.`,
      );
    }

    // A paid plugin needs a licence that bought it, checked now with the
    // billing server. Unreachable means no: the install never guesses.
    if (isPaidPlugin(entry)) {
      const billing = billingOf(options, ctx.config);
      const state = await billing.refresh();
      if (state === 'unavailable' || state === 'malformed') {
        throw new PluginError('purchase_required',
          `${entry.name} is a paid plugin and the billing server could not confirm the purchase. Try again later.`);
      }
      if (!billing.purchasedPlugins().includes(entry.name)) {
        throw new PluginError('purchase_required', [
          `${entry.name} is a paid plugin (${priceOf(entry)}) and this server's licence has not bought it.`,
          ...(state === 'none' ? ['Activate a licence first: vigyl license activate <key>'] : []),
          `Buy it: vigyl plugin buy ${entry.name}  (prints a Stripe Checkout link), then run this install again.`,
        ].join(NL));
      }
    }

    for (const line of describeEntry(entry)) console.log(line);
    console.log('');
    console.log(chalk.yellow('⚠ This runs third-party code on this server.'));
    console.log(chalk.yellow('  Install scripts are not run, and the package is checked against the integrity above.'));
    console.log(chalk.yellow('  The plugin is installed disabled; every one of its tools will need your approval.'));
    console.log(chalk.yellow('  Tools not listed above are refused. Network is a best-effort proxy guard, files are advisory.'));
    if (!(await confirmed(options, 'Type yes to approve these permissions and install'))) {
      console.log('Not installed.');
      return 1;
    }

    console.log(chalk.gray(`Installing ${entry.package}@${entry.version} (npm, --ignore-scripts)...`));
    const installed = await installPlugin(entry, {
      workspaceRoot: ctx.config.workspace_root,
      ...(options.npm ? { npm: options.npm } : {}),
    });
    try {
      writeConfig(ctx.file, addPluginServer(ctx.raw, installed.server));
    } catch (err) {
      removePluginDir(ctx.config.workspace_root, entry.name);
      throw err;
    }

    console.log(chalk.green(`✓ ${entry.name} installed and verified (disabled).`));
    console.log(`  ${installed.dir}`);
    const missing = missingEnv(entry.env, options.env ?? process.env);
    if (missing.length > 0) console.log(`  Put these in .env before enabling: ${missing.join(', ')}`);
    console.log(`  Next: vigyl plugin enable ${entry.name}, then restart the daemon.`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

// ---- approve / upgrade -------------------------------------------------------

/**
 * Record the registry's manifest for an installed plugin, after showing what
 * changes. For a plugin installed before manifests existed, or one whose
 * registry manifest changed without a new version.
 */
export async function pluginApprove(name: string, options: PluginCommandOptions = {}): Promise<number> {
  try {
    const entry = findPlugin(registryOf(options), name);
    const ctx = configContext(options);
    const server = findPluginServer(ctx.raw, name);
    if (!server) throw new PluginError('not_installed', `${name} is not installed. See: vigyl plugin list`);
    const record = readPluginRecord(ctx.config.workspace_root, name);
    if (record && record.version !== entry.version) {
      throw new PluginError('needs_approval', `${name} ${record.version} is installed and the registry has ${entry.version}. Run: vigyl plugin upgrade ${name}`);
    }
    if (!needsReapproval(server, entry)) {
      console.log(`${name}'s permissions are already approved.`);
      return 0;
    }
    console.log(`${chalk.bold(name)}: permissions to approve`);
    for (const line of diffPermissions(approvedPermissions(server), entry.permissions)) console.log('  ' + line);
    if (!(await confirmed(options, 'Type yes to approve'))) {
      console.log('Not approved.');
      return 1;
    }
    writeConfig(ctx.file, setPluginPermissions(ctx.raw, name, entry.permissions));
    console.log(chalk.green(`✓ ${name}'s permissions approved.`) + ' Restart the daemon to apply them.');
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * Install the registry's version over the installed one. A manifest that
 * changed is shown line by line and needs a typed yes; the plugin is
 * disabled when it did, so turning it back on is a decision too.
 */
export async function pluginUpgrade(name: string, options: PluginCommandOptions = {}): Promise<number> {
  try {
    const entry = findPlugin(registryOf(options), name);
    const ctx = configContext(options);
    const server = findPluginServer(ctx.raw, name);
    if (!server) throw new PluginError('not_installed', `${name} is not installed. See: vigyl plugin list`);
    const record = readPluginRecord(ctx.config.workspace_root, name);
    if (record && record.version === entry.version && !needsReapproval(server, entry)) {
      console.log(`${name} is already at ${entry.version}.`);
      return 0;
    }
    if (isPaidPlugin(entry)) {
      const billing = billingOf(options, ctx.config);
      const state = await billing.refresh();
      if (state === 'unavailable' || state === 'malformed' || !billing.purchasedPlugins().includes(entry.name)) {
        throw new PluginError('purchase_required', `${entry.name} is a paid plugin and the purchase could not be confirmed.`);
      }
    }
    const changes = diffPermissions(approvedPermissions(server), entry.permissions);
    console.log(`${chalk.bold(name)}: ${record ? record.version : '?'} -> ${entry.version} (${entry.package}, ${entry.integrity})`);
    if (changes.length === 0) {
      console.log('  Permissions: unchanged.');
    } else {
      console.log(chalk.yellow('  The permission manifest changed and needs your approval again:'));
      for (const line of changes) console.log('    ' + line);
    }
    if (!(await confirmed(options, changes.length === 0 ? 'Type yes to upgrade' : 'Type yes to approve the new permissions and upgrade'))) {
      console.log('Not upgraded.');
      return 1;
    }
    const installed = await upgradePlugin(entry, {
      workspaceRoot: ctx.config.workspace_root,
      ...(options.npm ? { npm: options.npm } : {}),
    });
    let raw = setPluginPermissions(ctx.raw, name, entry.permissions, installed.server.args);
    if (changes.length > 0) raw = setPluginEnabled(raw, name, false);
    writeConfig(ctx.file, raw);
    console.log(chalk.green(`✓ ${name} upgraded to ${entry.version} and verified.`));
    if (changes.length > 0) console.log(`  It is disabled until you run: vigyl plugin enable ${name}`);
    console.log('  Restart the daemon to load it.');
    return 0;
  } catch (err) {
    return fail(err);
  }
}

// ---- buy --------------------------------------------------------------------

/** Prints a Stripe Checkout link for a paid plugin. Paying happens in the browser. */
export async function pluginBuy(name: string, options: PluginCommandOptions = {}): Promise<number> {
  try {
    const entry = findPlugin(registryOf(options), name);
    if (!isPaidPlugin(entry)) {
      console.log(`${entry.name} is free. Install it: vigyl plugin install ${entry.name}`);
      return 0;
    }
    const config = options.loadConfig ? options.loadConfig() : loadConfig(resolveConfigPath(options.configPath));
    const checkout = await billingOf(options, config).pluginCheckout(entry.name);
    if (!checkout.ok) throw new PluginError('purchase_required', checkout.message);
    console.log(`${entry.name}: ${priceOf(entry)} once, for this server's licence.`);
    console.log('Pay in your browser: ' + checkout.url);
    console.log(`Then: vigyl plugin install ${entry.name}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

// ---- list / enable / disable / remove --------------------------------------

export function pluginList(options: PluginCommandOptions = {}): number {
  try {
    const ctx = configContext(options);
    const servers = listPluginServers(ctx.raw);
    if (servers.length === 0) {
      console.log(chalk.gray('No plugins installed. See: vigyl plugin search'));
      return 0;
    }
    for (const server of servers) {
      const name = String(server['name']);
      const record = readPluginRecord(ctx.config.workspace_root, name);
      const state = server['enabled'] === true ? chalk.green('enabled') : 'disabled';
      const trusted = Array.isArray(server['trust_tools']) ? (server['trust_tools'] as unknown[]).map(String) : [];
      const approved = approvedPermissions(server) !== undefined;
      console.log(
        `${chalk.bold(name)}  ${record ? record.package + '@' + record.version : chalk.red('files missing')}  ${state}` +
          (trusted.length > 0 ? chalk.yellow(`  trusts: ${trusted.join(', ')}`) : '') +
          (approved ? '' : chalk.red(`  no approved permissions: vigyl plugin approve ${name}`)),
      );
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export async function pluginEnable(name: string, options: PluginCommandOptions = {}): Promise<number> {
  try {
    const ctx = configContext(options);
    const server = findPluginServer(ctx.raw, name);
    if (!server) throw new PluginError('not_installed', `${name} is not installed. See: vigyl plugin list`);

    if (approvedPermissions(server) === undefined) {
      throw new PluginError('needs_approval', `${name} has no approved permission manifest. Run: vigyl plugin approve ${name}`);
    }

    // The files may have changed since the install: check them again.
    const record = readPluginRecord(ctx.config.workspace_root, name);
    if (!record) throw new PluginError('not_installed', `${name}'s files are missing. Remove it and install it again.`);
    const verdict = verifyInstalled(pluginDir(ctx.config.workspace_root, name), record);
    if (!verdict.ok) throw new PluginError('integrity_mismatch', `Not enabled: ${verdict.reason}.`);

    console.log(chalk.yellow(`⚠ Enabling ${name} runs ${record.package}@${record.version}, third-party code, every time the daemon starts.`));
    console.log(chalk.yellow('  Every tool it offers needs your approval, whatever the plugin says about it,'));
    console.log(chalk.yellow('  unless you list the tool under trust_tools for this plugin in vigyl.config.json (your risk).'));
    const missing = missingEnv(envNamesOf(server), options.env ?? process.env);
    if (missing.length > 0) console.log(chalk.yellow(`  Not set yet: ${missing.join(', ')} (put them in .env)`));
    if (!(await confirmed(options, 'Type yes to enable'))) {
      console.log('Not enabled.');
      return 1;
    }

    writeConfig(ctx.file, setPluginEnabled(ctx.raw, name, true));
    console.log(chalk.green(`✓ ${name} enabled.`) + ' Restart the daemon to load it.');
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function pluginDisable(name: string, options: PluginCommandOptions = {}): number {
  try {
    const ctx = configContext(options);
    writeConfig(ctx.file, setPluginEnabled(ctx.raw, name, false));
    console.log(chalk.green(`✓ ${name} disabled.`) + ' Restart the daemon to unload it.');
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function pluginRemove(name: string, options: PluginCommandOptions = {}): number {
  try {
    const ctx = configContext(options);
    const server = findPluginServer(ctx.raw, name);
    const removedFiles = removePluginDir(ctx.config.workspace_root, name);
    if (!server && !removedFiles) throw new PluginError('not_installed', `${name} is not installed.`);
    if (server) writeConfig(ctx.file, removePluginServer(ctx.raw, name));
    console.log(chalk.green(`✓ ${name} removed.`) + (server ? ' Restart the daemon if it was enabled.' : ''));
    return 0;
  } catch (err) {
    return fail(err);
  }
}
