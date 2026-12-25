/**
 * `vigyl a2a call|card` and `vigyl delegations list|cancel` (part 3,
 * features 129, 130 and 134). docs/A2A.md and docs/DELEGATION.md.
 *
 * `a2a call` sends nothing until the person at this terminal says yes to the
 * card's summary. With no terminal to ask, it stops: there is no flag that
 * answers yes in advance. The token, if any, is read from an environment
 * variable named by --token-env and never printed.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import {
  A2aClientError,
  ConfigError,
  DEFAULT_DELEGATION_MINUTES,
  DelegationError,
  DelegationStore,
  VERSION,
  audit,
  buildAgentCard,
  callAgent,
  formatDelegation,
  loadConfig,
  normalisePublicUrl,
  type A2aTransport,
  type VigylConfig,
} from '@vigylx/daemon';

export interface A2aCommandOptions {
  loadConfig?: () => VigylConfig;
  confirm?: (question: string) => Promise<boolean>;
  isTTY?: boolean;
  transport?: A2aTransport;
  env?: NodeJS.ProcessEnv;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface A2aCallFlags {
  skill?: string[];
  timeLimit?: string;
  costCap?: string;
  tokenEnv?: string;
}

function withConfig(load?: () => VigylConfig): VigylConfig | undefined {
  try {
    return (load ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

function stateDir(config: VigylConfig): string {
  return path.join(config.workspace_root, '.vigyl');
}

async function askTerminal(question: string): Promise<boolean> {
  const answer = await inquirer.prompt<{ ok: boolean }>([{ type: 'confirm', name: 'ok', message: question, default: false }]);
  return answer.ok;
}

const ENV_NAME = new RegExp('^[A-Z_][A-Z0-9_]{0,63}$');

export async function a2aCall(cardUrl: string, task: string, flags: A2aCallFlags, options: A2aCommandOptions = {}): Promise<number> {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const minutes = flags.timeLimit === undefined ? DEFAULT_DELEGATION_MINUTES : Number(flags.timeLimit);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) {
    console.error(chalk.red('✗ --time-limit is whole minutes, 1 to 10080.'));
    return 1;
  }
  const cap = flags.costCap === undefined ? undefined : Number(flags.costCap);
  if (cap !== undefined && (!Number.isFinite(cap) || cap < 0 || cap > 10_000)) {
    console.error(chalk.red('✗ --cost-cap is dollars, 0 to 10000.'));
    return 1;
  }
  let token: string | undefined;
  if (flags.tokenEnv !== undefined) {
    if (!ENV_NAME.test(flags.tokenEnv)) {
      console.error(chalk.red('✗ --token-env takes the NAME of an environment variable, not the token itself.'));
      return 1;
    }
    token = (options.env ?? process.env)[flags.tokenEnv];
    if (token === undefined || token.trim() === '') {
      console.error(chalk.red('✗ ' + flags.tokenEnv + ' is not set.'));
      return 1;
    }
    token = token.trim();
  }
  const interactive = options.isTTY ?? process.stdin.isTTY === true;
  if (options.confirm === undefined && !interactive) {
    console.error(chalk.red('✗ vigyl a2a call asks before sending anything, and there is no terminal to ask. Run it in a terminal.'));
    return 1;
  }
  const confirm = options.confirm ?? askTerminal;
  const store = new DelegationStore({ stateDir: stateDir(config) });
  try {
    const result = await callAgent({
      cardUrl,
      task,
      ...(flags.skill === undefined ? {} : { skills: flags.skill }),
      timeLimitMinutes: minutes,
      ...(cap === undefined ? {} : { costCapUsd: cap }),
      ...(token === undefined ? {} : { token }),
      confirm: async (summary) => {
        console.log(summary);
        return confirm('Send this task to the agent?');
      },
      store,
      actor: 'cli',
      ...(options.transport === undefined ? {} : { transport: options.transport }),
      audit: (input) => audit(stateDir(config), input),
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
      onProgress: (line) => console.log(chalk.gray(line)),
    });
    if (result.status === 'declined') {
      console.log(chalk.yellow('Nothing was sent.'));
      return 1;
    }
    console.log(chalk.gray('Delegation ' + result.delegationId));
    if (result.status === 'stopped') {
      console.log(chalk.yellow('Stopped: ' + result.reason));
      if (result.output !== '') console.log(result.output);
      for (const flag of result.flags) console.log(chalk.red('⚑ ' + flag));
      return 1;
    }
    if (result.status === 'task') console.log(chalk.gray('Task ' + result.taskId + ': ' + result.state));
    console.log(result.output);
    for (const flag of result.flags) console.log(chalk.red('⚑ ' + flag));
    console.log(chalk.gray('Nothing above has run here. To act on it, ask Vigyl; its approvals apply.'));
    return result.flags.length === 0 && (result.status === 'message' || result.state === 'TASK_STATE_COMPLETED') ? 0 : 1;
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof A2aClientError || err instanceof DelegationError ? err.message : String(err))));
    return 1;
  }
}

/** Print the card this server would publish, so the operator can see exactly what is public. */
export function a2aCard(options: A2aCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const a2a = config.a2a;
  if (a2a?.enabled !== true) console.log(chalk.yellow('a2a.enabled is not set: no card is served and the A2A endpoint is off.'));
  if (config.api.enabled !== true) console.log(chalk.yellow('api.enabled is not set: the A2A endpoint lives on the API listener.'));
  const publicUrl = normalisePublicUrl(a2a?.public_url);
  if (publicUrl === undefined) {
    console.log(chalk.yellow('a2a.public_url is not set (an https URL), so there is no card to show.'));
    return a2a?.enabled === true ? 1 : 0;
  }
  const card = buildAgentCard({
    publicUrl,
    version: VERSION,
    ...(a2a?.name === undefined ? {} : { name: a2a.name }),
    ...(a2a?.description === undefined ? {} : { description: a2a.description }),
  });
  console.log(JSON.stringify(card, null, 2));
  return 0;
}

export function delegationsList(options: A2aCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  const list = new DelegationStore({ stateDir: stateDir(config) }).list();
  if (list.length === 0) {
    console.log(chalk.gray('No delegations yet.'));
    return 0;
  }
  for (const d of list.slice().reverse()) console.log(formatDelegation(d));
  return 0;
}

export function delegationsCancel(id: string, options: A2aCommandOptions = {}): number {
  const config = withConfig(options.loadConfig);
  if (config === undefined) return 1;
  try {
    const d = new DelegationStore({ stateDir: stateDir(config) }).cancel(id, 'cli');
    console.log(chalk.green('✓ Cancelled ' + d.id + '. Vigyl stops polling it and uses nothing more from it.'));
    return 0;
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof DelegationError ? err.message : String(err))));
    return 1;
  }
}
