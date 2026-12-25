/**
 * Part 2 "Security and trust" on the command line (features 98-100):
 *
 *   vigyl bans list                 the ban list, with when each expires
 *   vigyl bans remove <ip>          lift a ban now
 *   vigyl drift add <live path> --repo <git url or local path> --ref <branch> --file <path in repo> [--clone <dir>]
 *   vigyl drift list                the watched config files
 *   vigyl drift check [id]          compare now and show the diff (secrets redacted)
 *   vigyl drift remove <id>         stop watching a file
 *   vigyl drift baseline firewall   approve the current firewall rules as the snapshot
 *
 * They act on this machine, run by the operator, with no daemon needed. A
 * ban and a config restore are never made from here: those are approvals in
 * the app (`/ban`, `/drift restore`), so the person who approves sees exactly
 * what will run. Lifting a ban and approving a snapshot are the operator's on
 * the server, like `vigyl ports baseline`.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import {
  AutoBanConfigSchema,
  BanAllowList,
  BanManager,
  ConfigDrift,
  ConfigError,
  formatBans,
  formatDriftCheck,
  loadConfig,
  logger,
  readFirewall,
  snapshotFrom,
  writeFirewallBaseline,
  type VigylConfig,
} from '@vigylx/daemon';

export interface SecurityCliOptions {
  json?: boolean;
  loadConfig?: () => VigylConfig;
  /** Tests inject these. */
  bans?: (config: VigylConfig) => BanManager;
  drift?: (config: VigylConfig) => ConfigDrift;
  platform?: NodeJS.Platform;
}

function load(options: SecurityCliOptions): VigylConfig | undefined {
  const wasSilent = logger.silent;
  logger.silent = true;
  try {
    return (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  } finally {
    logger.silent = wasSilent;
  }
}

function stateDir(config: VigylConfig): string {
  return path.join(config.workspace_root, '.vigyl');
}

export function buildBans(config: VigylConfig): BanManager {
  const banConfig = config.auto_ban ?? AutoBanConfigSchema.parse({});
  return new BanManager({ stateDir: stateDir(config), auditDir: stateDir(config), config: banConfig, allow: new BanAllowList({ config: banConfig }) });
}

export function buildDrift(config: VigylConfig): ConfigDrift {
  return new ConfigDrift({ stateDir: stateDir(config), paths: { workspaceRoot: config.workspace_root, analyzePaths: config.analyze?.paths ?? [] } });
}

export async function bansList(options: SecurityCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const list = (options.bans ?? buildBans)(config).list();
  console.log(options.json === true ? JSON.stringify(list, null, 2) : formatBans(list, Date.now()));
  return 0;
}

export async function bansRemove(ip: string, options: SecurityCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const result = await (options.bans ?? buildBans)(config).remove(ip, 'cli');
  if (!result.ok) {
    console.error(chalk.red('✗ ' + result.reason));
    return 1;
  }
  console.log(chalk.green('✓ Lifted the ban on ' + ip.trim()));
  return 0;
}

export interface DriftAddOptions extends SecurityCliOptions {
  repo?: string;
  ref?: string;
  file?: string;
  clone?: string;
}

export async function driftAdd(live: string, options: DriftAddOptions): Promise<number> {
  if (options.repo === undefined || options.ref === undefined || options.file === undefined) {
    console.error(chalk.red('✗ Usage: vigyl drift add <live path> --repo <git url or local path> --ref <branch> --file <path in repo> [--clone <dir>]'));
    return 1;
  }
  const config = load(options);
  if (config === undefined) return 1;
  const result = await (options.drift ?? buildDrift)(config).add({
    live,
    repo: options.repo,
    ref: options.ref,
    file: options.file,
    ...(options.clone === undefined ? {} : { clone: options.clone }),
  });
  if (!result.ok) {
    console.error(chalk.red('✗ ' + result.reason));
    return 1;
  }
  console.log(options.json === true ? JSON.stringify(result.entry, null, 2) : chalk.green('✓ Watching ' + result.entry.live + ' as ' + result.entry.id + ' (vs ' + result.entry.ref + ':' + result.entry.file + ')'));
  return 0;
}

export async function driftList(options: SecurityCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const entries = (options.drift ?? buildDrift)(config).list();
  if (options.json === true) console.log(JSON.stringify(entries, null, 2));
  else if (entries.length === 0) console.log('No config files are watched. Add one with: vigyl drift add <path> --repo <repo> --ref <branch> --file <path in repo>');
  else for (const entry of entries) console.log(entry.id.padEnd(5) + ' ' + entry.live + '  <-  ' + entry.repo + ' ' + entry.ref + ':' + entry.file);
  return 0;
}

export async function driftCheck(id: string | undefined, options: SecurityCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const drift = (options.drift ?? buildDrift)(config);
  const entries = drift.list().filter((entry) => id === undefined || entry.id === id);
  if (id !== undefined && entries.length === 0) {
    console.error(chalk.red('✗ No watched file has the id ' + id));
    return 1;
  }
  let differs = false;
  const out: unknown[] = [];
  for (const entry of entries) {
    const result = await drift.check(entry);
    if (!result.ok || !result.diff.inSync) differs = true;
    if (options.json === true) out.push(result);
    else console.log(formatDriftCheck(result));
  }
  if (options.json === true) console.log(JSON.stringify(out, null, 2));
  return differs ? 2 : 0;
}

export async function driftRemove(id: string, options: SecurityCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  if (!(options.drift ?? buildDrift)(config).remove(id)) {
    console.error(chalk.red('✗ No watched file has the id ' + id));
    return 1;
  }
  console.log(chalk.green('✓ Stopped watching ' + id));
  return 0;
}

export async function driftBaselineFirewall(options: SecurityCliOptions = {}): Promise<number> {
  const config = load(options);
  if (config === undefined) return 1;
  const platform = options.platform ?? process.platform;
  const read = await readFirewall(platform);
  if (!read.ok) {
    console.error(chalk.red('✗ Could not read the firewall rules: ' + read.reason));
    return 1;
  }
  const file = writeFirewallBaseline(stateDir(config), snapshotFrom(platform, read.lines));
  console.log(chalk.green('✓ Approved ' + read.lines.length + ' firewall rule lines as the snapshot: ' + file));
  return 0;
}
