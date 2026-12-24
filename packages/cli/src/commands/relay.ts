/**
 * `vigyl relay status | enable | disable` (Month 10).
 *
 * The relay lets the phone reach this machine from any network: the daemon
 * dials out to it, so no port is opened here. Every frame through it is
 * end-to-end encrypted with the device's own key; the relay cannot read
 * commands or output. It needs a paid licence (`vigyl license activate`).
 *
 * enable and disable only edit relay.* in vigyl.config.json; the daemon picks
 * the change up on restart. status reads the config and the state the running
 * daemon writes to .vigyl/relay-state.json (no secrets in it).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import {
  ConfigError,
  loadConfig,
  readRelayState,
  relayUrlProblem,
  resolveConfigPath,
  type VigylConfig,
} from '@vigylx/daemon';
import { writeConfig } from '../config-wizard';

export const DEFAULT_RELAY_URL = 'wss://relay.vigyl.dev';

export interface RelayCommandOptions {
  loadConfig?: () => VigylConfig;
  configPath?: string;
}

function readConfigJson(configPath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${configPath} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function relayBlockOf(config: Record<string, unknown>): Record<string, unknown> {
  const block = config['relay'];
  return typeof block === 'object' && block !== null && !Array.isArray(block) ? { ...(block as Record<string, unknown>) } : {};
}

function pidAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function relayStatus(options: RelayCommandOptions = {}): number {
  let config: VigylConfig;
  try {
    config = (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return 1;
  }
  const stateDir = path.join(config.workspace_root, '.vigyl');
  console.log('Relay: ' + (config.relay.enabled ? chalk.green('enabled') : chalk.gray('disabled')));
  console.log('  URL:      ' + (config.relay.url || chalk.gray('(not set)')));
  const licence = fs.existsSync(path.join(stateDir, 'license.key'));
  console.log('  Licence:  ' + (licence ? 'key on file' : chalk.yellow('none (the relay needs a paid plan: vigyl license activate <key>)')));

  const state = readRelayState(stateDir);
  if (!config.relay.enabled) {
    console.log(chalk.gray('  Turn it on with: vigyl relay enable'));
    return 0;
  }
  if (!state || !pidAlive(state.pid)) {
    console.log('  State:    ' + chalk.gray('daemon not running (vigyl start)'));
    return 0;
  }
  const colour = state.state === 'connected' ? chalk.green : chalk.yellow;
  console.log('  State:    ' + colour(state.state) + chalk.gray(' since ' + new Date(state.since).toISOString()));
  if (state.room) console.log('  Server id: ' + state.room + chalk.gray(' (what the app calls this server on the relay)'));
  if (state.lastError) console.log('  Last error: ' + state.lastError);
  console.log(chalk.gray('  Phones get their relay credential over a paired connection (the app asks with /relay).'));
  return 0;
}

function update(options: RelayCommandOptions, change: (block: Record<string, unknown>) => Record<string, unknown> | string): number {
  const configPath = options.configPath ?? resolveConfigPath();
  if (!fs.existsSync(configPath)) {
    console.error(chalk.red(`✗ No ${path.basename(configPath)} at ${configPath}. Run: vigyl init`));
    return 1;
  }
  try {
    const fileConfig = readConfigJson(configPath);
    const next = change(relayBlockOf(fileConfig));
    if (typeof next === 'string') {
      console.error(chalk.red('✗ ' + next));
      return 1;
    }
    writeConfig(configPath, { ...fileConfig, relay: next });
  } catch (err) {
    console.error(chalk.red(`✗ Could not update ${configPath}: ${err instanceof Error ? err.message : String(err)}`));
    return 1;
  }
  return 0;
}

export function relayEnable(url: string | undefined, options: RelayCommandOptions = {}): number {
  const code = update(options, (block) => {
    const chosen = (url ?? (typeof block['url'] === 'string' && block['url'] !== '' ? block['url'] : DEFAULT_RELAY_URL)).trim();
    const problem = relayUrlProblem(chosen);
    if (problem) return 'Relay URL ' + problem + '.';
    return { ...block, enabled: true, url: chosen };
  });
  if (code !== 0) return code;
  console.log(chalk.green('✓ Relay enabled.'));
  console.log(chalk.gray('  Frames through it are end-to-end encrypted; the relay cannot read commands or output.'));
  console.log('Restart the daemon to apply: vigyl stop && vigyl start');
  return 0;
}

export function relayDisable(options: RelayCommandOptions = {}): number {
  const code = update(options, (block) => ({ ...block, enabled: false, url: typeof block['url'] === 'string' ? block['url'] : '' }));
  if (code !== 0) return code;
  console.log('Relay disabled. Restart the daemon to apply: vigyl stop && vigyl start');
  return 0;
}
