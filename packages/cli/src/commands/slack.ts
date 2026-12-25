/**
 * `vigyl slack status|connect|disconnect` — set up the Slack interface.
 *
 * The Slack connection itself lives in the daemon; this command only writes
 * and checks its settings. Two rules from the review of the Month 5 guide,
 * whose version was unsafe:
 *   - the tokens go in the repo-root .env (0600), never in vigyl.config.json
 *     or a file under ~/.vigyl that Vigyl never reads;
 *   - an operator-owned allow-list (slack.allowed_user_ids) decides who may
 *     command, like telegram.allowed_chat_ids. Connect refuses to finish
 *     without one.
 *
 * Every Slack HTTP call goes through slackApi(), which takes an injectable
 * fetch, so the tests never touch the network. A token is never printed: at
 * most its prefix and last four characters.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import { askText, askYesNo } from '../prompt';
import {
  ConfigError,
  SlackConfigSchema,
  isSlackAppToken,
  isSlackBotToken,
  isSlackChannelId,
  isSlackUserId,
  loadConfig,
  redactSecrets,
  resolveConfigPath,
  type SlackConfig,
  type VigylConfig,
} from '@vigylx/daemon';
import { writeConfig } from '../config-wizard';

export type FetchLike = typeof globalThis.fetch;

const SLACK_API = 'https://slack.com/api/';
const TIMEOUT_MS = 10_000;
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const ENV_BOT = 'SLACK_BOT_TOKEN';
const ENV_APP = 'SLACK_APP_TOKEN';
const MAX_ATTEMPTS = 5;
const TOKEN_KIND = new RegExp('^(xox[a-z]|xapp)-');

// ---- tokens ----------------------------------------------------------------

/** "xoxb-…ab12": the kind of token and its last four characters, nothing more. */
export function maskToken(token: string): string {
  const value = token.trim();
  if (value === '') return 'not set';
  const prefix = TOKEN_KIND.test(value) ? value.slice(0, 5) : '';
  // A short value would be mostly revealed by its last four; show none of it.
  return value.length < 16 ? `${prefix}…` : `${prefix}…${value.slice(-4)}`;
}

// ---- the one Slack HTTP function -------------------------------------------

export interface SlackApiResult {
  ok: boolean;
  /** Slack's error code (invalid_auth, not_allowed_token_type, …), or ours. */
  error?: string;
  body?: Record<string, unknown>;
}

/**
 * POST one Slack Web API method with a bearer token. Never throws. The token
 * travels only in the Authorization header and is never part of the result.
 */
export async function slackApi(
  method: string,
  token: string,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<SlackApiResult> {
  let response: Response;
  try {
    response = await fetchImpl(SLACK_API + method, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') return { ok: false, error: 'timeout' };
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `network_error (${String(redactSecrets(reason))})` };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, error: `http_${response.status}` };
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: `http_${response.status}` };
  }
  const record = body as Record<string, unknown>;
  if (record['ok'] === true) return { ok: true, body: record };
  const error = typeof record['error'] === 'string' ? record['error'] : `http_${response.status}`;
  return { ok: false, error, body: record };
}

export interface BotCheck {
  ok: boolean;
  error?: string;
  teamId?: string;
  team?: string;
  botUserId?: string;
  botName?: string;
}

/** auth.test with the bot token: proves it and says which workspace it is for. */
export async function checkBotToken(token: string, fetchImpl?: FetchLike): Promise<BotCheck> {
  const result = await slackApi('auth.test', token, fetchImpl);
  if (!result.ok) return { ok: false, error: result.error ?? 'unknown_error' };
  const text = (key: string): string | undefined => {
    const value = result.body?.[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const check: BotCheck = { ok: true };
  const teamId = text('team_id');
  const team = text('team');
  const botUserId = text('user_id');
  const botName = text('user');
  if (teamId !== undefined) check.teamId = teamId;
  if (team !== undefined) check.team = team;
  if (botUserId !== undefined) check.botUserId = botUserId;
  if (botName !== undefined) check.botName = botName;
  return check;
}

/**
 * apps.connections.open with the app-level token. It only hands back a
 * Socket Mode URL; this never connects to it, so nothing is left open.
 */
export async function checkAppToken(token: string, fetchImpl?: FetchLike): Promise<{ ok: boolean; error?: string }> {
  const result = await slackApi('apps.connections.open', token, fetchImpl);
  return result.ok ? { ok: true } : { ok: false, error: result.error ?? 'unknown_error' };
}

/** A plain-words hint for the Slack error codes people actually hit. */
function hint(error: string | undefined): string {
  switch (error) {
    case 'invalid_auth':
    case 'not_authed':
      return ' — the token is wrong or was revoked';
    case 'not_allowed_token_type':
      return ' — wrong kind of token (bot token xoxb-, app-level token xapp-)';
    case 'account_inactive':
    case 'token_revoked':
      return ' — the app was uninstalled or the token revoked';
    case 'missing_scope':
      return ' — the app-level token needs the connections:write scope';
    default:
      return '';
  }
}

// ---- .env and config files -------------------------------------------------

function envKeyOf(line: string): string | undefined {
  let body = line.endsWith(CR) ? line.slice(0, -1) : line;
  body = body.trimStart();
  if (body === '' || body.startsWith('#')) return undefined;
  if (body.startsWith('export ')) body = body.slice('export '.length).trimStart();
  const eq = body.indexOf('=');
  if (eq <= 0) return undefined;
  return body.slice(0, eq).trim();
}

function writePrivate(filePath: string, text: string): void {
  fs.writeFileSync(filePath, text, { encoding: 'utf-8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600); // the mode above applies only to a new file
  } catch {
    // Windows: no POSIX modes.
  }
}

/**
 * Set KEY=value lines in a .env file: an existing line is replaced where it
 * is, a later duplicate of it is dropped, a missing key is appended, and every
 * other line is kept byte for byte. The file ends up 0600.
 */
export function upsertEnvFile(filePath: string, values: Readonly<Record<string, string>>): void {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
  const eol = existing.includes(CR + LF) ? CR + LF : LF;
  const lines = existing === '' ? [] : existing.split(LF);
  // split leaves one empty string after a trailing newline; put it back last.
  const trailing = lines.length > 0 && lines[lines.length - 1] === '';
  if (trailing) lines.pop();

  const done = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const key = envKeyOf(line);
    if (key !== undefined && Object.prototype.hasOwnProperty.call(values, key)) {
      if (done.has(key)) continue;
      done.add(key);
      out.push(`${key}=${values[key]}` + (line.endsWith(CR) ? CR : ''));
      continue;
    }
    out.push(line);
  }
  for (const [key, value] of Object.entries(values)) {
    if (!done.has(key)) out.push(`${key}=${value}` + (eol === CR + LF ? CR : ''));
  }
  writePrivate(filePath, out.join(LF) + LF);
}

/** Remove every line setting one of these keys. Returns how many went. */
export function removeEnvKeys(filePath: string, keys: readonly string[]): number {
  if (!fs.existsSync(filePath)) return 0;
  const lines = fs.readFileSync(filePath, 'utf-8').split(LF);
  const kept = lines.filter((line) => {
    const key = envKeyOf(line);
    return key === undefined || !keys.includes(key);
  });
  const removed = lines.length - kept.length;
  if (removed > 0) writePrivate(filePath, kept.join(LF));
  return removed;
}

function readConfigJson(configPath: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${configPath} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function slackBlockOf(config: Record<string, unknown>): Record<string, unknown> {
  const block = config['slack'];
  return typeof block === 'object' && block !== null && !Array.isArray(block)
    ? { ...(block as Record<string, unknown>) }
    : {};
}

// ---- prompts ---------------------------------------------------------------

/** Each resolves undefined when there was no answer (no terminal, stdin closed, Ctrl-C). */
export interface SlackPrompts {
  /** Hidden input, for tokens. */
  secret(message: string): Promise<string | undefined>;
  input(message: string): Promise<string | undefined>;
  confirm(message: string, defaultValue: boolean): Promise<boolean | undefined>;
}

const terminalPrompts: SlackPrompts = {
  secret: (message) => askText(message, { secret: true }),
  input: (message) => askText(message),
  confirm: (message, defaultValue) => askYesNo(message, defaultValue),
};

export interface SlackCommandOptions {
  fetch?: FetchLike;
  prompts?: SlackPrompts;
  /** Directory holding the .env the CLI loads (the repo root). */
  cwd?: string;
  /** vigyl.config.json; defaults to the one the daemon would load. */
  configPath?: string;
  loadConfig?: () => VigylConfig;
}

function splitIds(raw: string): string[] {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

// ---- status ----------------------------------------------------------------

export async function slackStatus(options: SlackCommandOptions & { check?: boolean } = {}): Promise<number> {
  let slack: SlackConfig;
  try {
    slack = (options.loadConfig ?? loadConfig)().slack;
  } catch (err) {
    console.error(chalk.red(err instanceof ConfigError ? err.message : String(err)));
    return 1;
  }

  console.log(`Slack: ${slack.enabled ? chalk.green('enabled') : 'disabled'}`);
  console.log(`  Bot token:         ${maskToken(slack.bot_token)}`);
  console.log(`  App token:         ${maskToken(slack.app_token)}`);
  console.log(`  Allowed users:     ${slack.allowed_user_ids.length}`);
  console.log(
    `  Allowed channels:  ${slack.allowed_channel_ids.length === 0 ? 'any the bot is in' : slack.allowed_channel_ids.length}`,
  );
  console.log(`  Workspace (team):  ${slack.team_id === '' ? 'not pinned' : slack.team_id}`);
  console.log(`  Trigger prefix:    ${slack.trigger_prefix}`);
  if (slack.notify_channel_id !== '') console.log(`  Notify channel:    ${slack.notify_channel_id}`);

  if (options.check !== true) return 0;

  console.log('');
  let failed = false;
  if (slack.bot_token === '') {
    console.log(chalk.red('  ✗ Bot token: not set (SLACK_BOT_TOKEN in .env)'));
    failed = true;
  } else {
    const bot = await checkBotToken(slack.bot_token, options.fetch);
    if (bot.ok) {
      console.log(chalk.green(`  ✓ Bot token: ok (workspace ${bot.team ?? '?'} ${bot.teamId ?? ''}, bot user ${bot.botUserId ?? '?'})`));
      if (slack.team_id !== '' && bot.teamId !== undefined && bot.teamId !== slack.team_id) {
        console.log(chalk.red(`  ✗ team_id is ${slack.team_id}, but this token belongs to ${bot.teamId}`));
        failed = true;
      }
    } else {
      console.log(chalk.red(`  ✗ Bot token: ${bot.error ?? 'unknown_error'}${hint(bot.error)}`));
      failed = true;
    }
  }
  if (slack.app_token === '') {
    console.log(chalk.red('  ✗ App token: not set (SLACK_APP_TOKEN in .env)'));
    failed = true;
  } else {
    const app = await checkAppToken(slack.app_token, options.fetch);
    if (app.ok) console.log(chalk.green('  ✓ App token: ok (Socket Mode available)'));
    else {
      console.log(chalk.red(`  ✗ App token: ${app.error ?? 'unknown_error'}${hint(app.error)}`));
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

// ---- connect ---------------------------------------------------------------

const SETUP_STEPS = [
  'Set up a Slack app for Vigyl (about five minutes):',
  '',
  '  1. Go to https://api.slack.com/apps and choose Create New App > From scratch.',
  '  2. Socket Mode: turn it on. Create an app-level token with the',
  '     connections:write scope. It starts with xapp-.',
  '  3. OAuth & Permissions > Bot Token Scopes: add channels:history,',
  '     groups:history, im:history and chat:write.',
  '  4. Event Subscriptions: turn on, and subscribe to the bot events',
  '     message.channels, message.groups and message.im.',
  '  5. Interactivity & Shortcuts: turn it on (no URL needed with Socket Mode).',
  '  6. Install App: install it to your workspace, then copy the',
  '     Bot User OAuth Token. It starts with xoxb-.',
  '',
  'Only the Slack members you list next can command Vigyl. Everyone else is ignored.',
];

async function askToken(
  prompts: SlackPrompts,
  label: string,
  isShaped: (value: string) => boolean,
  shapeHelp: string,
  check: (token: string) => Promise<{ ok: boolean; error?: string }>,
): Promise<string | undefined> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const answer = await prompts.secret(label);
    if (answer === undefined) return undefined;
    const value = answer.trim();
    if (!isShaped(value)) {
      console.log(chalk.red(`  ${shapeHelp}`));
    } else {
      const result = await check(value);
      if (result.ok) return value;
      console.log(chalk.red(`  Slack said ${result.error ?? 'unknown_error'}${hint(result.error)}`));
    }
    // No answer to "Try again?" is a no.
    if (attempt === MAX_ATTEMPTS || (await prompts.confirm('Try again?', true)) !== true) return undefined;
  }
  return undefined;
}

export async function slackConnect(options: SlackCommandOptions = {}): Promise<number> {
  const prompts = options.prompts ?? terminalPrompts;
  const cwd = options.cwd ?? process.cwd();
  const configPath = options.configPath ?? resolveConfigPath();
  const envPath = path.join(cwd, '.env');

  let fileConfig: Record<string, unknown>;
  try {
    if (!fs.existsSync(configPath)) {
      console.error(chalk.red(`No ${path.basename(configPath)} at ${configPath}. Run 'vigyl init' first.`));
      return 1;
    }
    fileConfig = readConfigJson(configPath);
  } catch (err) {
    console.error(chalk.red(`Could not read ${configPath}: ${err instanceof Error ? err.message : String(err)}`));
    return 1;
  }

  for (const line of SETUP_STEPS) console.log(line === '' ? '' : chalk.gray(line));
  console.log('');

  let bot: BotCheck = { ok: false };
  const botToken = await askToken(
    prompts,
    'Bot User OAuth Token (xoxb-…):',
    isSlackBotToken,
    'A bot token starts with xoxb- (not xoxp-, which is a user token).',
    async (token) => {
      bot = await checkBotToken(token, options.fetch);
      return bot;
    },
  );
  if (botToken === undefined) {
    console.log(chalk.yellow('Nothing was changed.'));
    return 1;
  }
  console.log(chalk.green(`  Bot token works: workspace ${bot.team ?? '?'} (${bot.teamId ?? '?'}), bot user ${bot.botUserId ?? '?'}.`));

  const appToken = await askToken(
    prompts,
    'App-level token (xapp-…):',
    isSlackAppToken,
    'An app-level token starts with xapp- (Basic Information > App-Level Tokens).',
    (token) => checkAppToken(token, options.fetch),
  );
  if (appToken === undefined) {
    console.log(chalk.yellow('Nothing was changed.'));
    return 1;
  }
  console.log(chalk.green('  App token works: Socket Mode is available.'));

  console.log('');
  console.log(chalk.gray('  Your Slack member id: click your profile picture > Profile >'));
  console.log(chalk.gray('  the three-dot (More) button > Copy member ID. It starts with U.'));
  let allowedUsers: string[] | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && allowedUsers === undefined; attempt++) {
    const answer = await prompts.input('Slack member ids allowed to command Vigyl (comma-separated, required):');
    if (answer === undefined) break;
    const ids = splitIds(answer);
    const bad = ids.filter((id) => !isSlackUserId(id));
    if (ids.length === 0) console.log(chalk.red('  At least one is required: otherwise nobody can use it.'));
    else if (bad.length > 0) console.log(chalk.red(`  Not a member id: ${bad.join(', ')} (U… or W…, capital letters and digits).`));
    else if (bot.botUserId !== undefined && ids.includes(bot.botUserId)) {
      console.log(chalk.red(`  ${bot.botUserId} is the bot itself. Enter your own member id.`));
    } else allowedUsers = ids;
  }
  if (allowedUsers === undefined) {
    console.log(chalk.yellow('Nothing was changed.'));
    return 1;
  }

  console.log(chalk.gray('  Optional: limit commands to some channels. A channel id is under the channel'));
  console.log(chalk.gray('  name > About (bottom of the panel); it starts with C, G or D. Blank: anywhere the bot is.'));
  let allowedChannels: string[] | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && allowedChannels === undefined; attempt++) {
    const answer = await prompts.input('Channel ids (comma-separated, optional):');
    if (answer === undefined) break;
    const ids = splitIds(answer);
    const bad = ids.filter((id) => !isSlackChannelId(id));
    if (bad.length > 0) console.log(chalk.red(`  Not a channel id: ${bad.join(', ')}.`));
    else allowedChannels = ids;
  }
  if (allowedChannels === undefined) {
    console.log(chalk.yellow('Nothing was changed.'));
    return 1;
  }

  const previous = slackBlockOf(fileConfig);
  const hadTokensInJson = 'bot_token' in previous || 'app_token' in previous;
  // Tokens never live in the JSON; an old one there would only confuse.
  delete previous['bot_token'];
  delete previous['app_token'];
  const block: Record<string, unknown> = {
    ...previous,
    enabled: true,
    allowed_user_ids: allowedUsers,
    allowed_channel_ids: allowedChannels,
    team_id: bot.teamId ?? '',
    trigger_prefix: typeof previous['trigger_prefix'] === 'string' ? previous['trigger_prefix'] : '!vigyl',
  };

  // Check the result exactly as the daemon will on restart, before writing.
  const parsed = SlackConfigSchema.safeParse({ ...block, bot_token: botToken, app_token: appToken });
  if (!parsed.success) {
    console.error(chalk.red('These settings would not load:'));
    for (const issue of parsed.error.issues) console.error(chalk.red(`  slack.${issue.path.join('.')}: ${issue.message}`));
    return 1;
  }

  try {
    upsertEnvFile(envPath, { [ENV_BOT]: botToken, [ENV_APP]: appToken });
    writeConfig(configPath, { ...fileConfig, slack: block });
  } catch (err) {
    console.error(chalk.red(`Could not save: ${err instanceof Error ? err.message : String(err)}`));
    return 1;
  }

  console.log('');
  console.log(chalk.green(`Saved ${ENV_BOT} and ${ENV_APP} to ${envPath} (owner-only).`));
  console.log(chalk.green(`Saved the Slack settings to ${configPath}.`));
  if (hadTokensInJson) console.log(chalk.yellow('  Removed old Slack tokens from the config file: they belong in .env.'));
  console.log(`  ${allowedUsers.length} member(s) may command Vigyl; workspace pinned to ${bot.teamId ?? '?'}.`);
  console.log('');
  console.log('Restart the daemon to connect: vigyl stop && vigyl start');
  return 0;
}

// ---- disconnect ------------------------------------------------------------

export async function slackDisconnect(
  options: SlackCommandOptions & { removeTokens?: boolean } = {},
): Promise<number> {
  const prompts = options.prompts ?? terminalPrompts;
  const cwd = options.cwd ?? process.cwd();
  const configPath = options.configPath ?? resolveConfigPath();
  const envPath = path.join(cwd, '.env');

  try {
    if (fs.existsSync(configPath)) {
      const fileConfig = readConfigJson(configPath);
      writeConfig(configPath, { ...fileConfig, slack: { ...slackBlockOf(fileConfig), enabled: false } });
      console.log(`Slack disabled in ${configPath}.`);
    } else {
      console.log(chalk.gray(`No ${path.basename(configPath)} at ${configPath}; nothing to disable.`));
    }
  } catch (err) {
    console.error(chalk.red(`Could not update ${configPath}: ${err instanceof Error ? err.message : String(err)}`));
    return 1;
  }

  const remove =
    options.removeTokens === true ||
    (await prompts.confirm(`Also remove ${ENV_BOT} and ${ENV_APP} from ${envPath}?`, false));
  if (remove === undefined) {
    // No answer is a no: Slack is off, the tokens stay.
    console.error(chalk.yellow(`Not confirmed: the Slack tokens stay in ${envPath} (Slack itself is disabled; use --remove-tokens in scripts).`));
    console.log('Restart the daemon to apply: vigyl stop && vigyl start');
    return 1;
  }
  if (remove) {
    const removed = removeEnvKeys(envPath, [ENV_BOT, ENV_APP]);
    console.log(removed > 0 ? `Removed ${removed} token line(s) from ${envPath}.` : chalk.gray('No Slack token lines in .env.'));
    console.log(chalk.gray('  To stop them working entirely, uninstall the app or revoke the tokens at api.slack.com/apps.'));
  }
  console.log('Restart the daemon to apply: vigyl stop && vigyl start');
  return 0;
}

// ---- doctor ----------------------------------------------------------------

/** One `vigyl doctor` line for Slack. Off is fine; on must be usable. */
export async function slackDoctorOutcome(
  slack: SlackConfig,
  options: { offline?: boolean; fetch?: FetchLike } = {},
): Promise<{ status: 'pass' | 'warn' | 'fail'; detail: string }> {
  if (!slack.enabled) return { status: 'pass', detail: 'off' };
  const problems: string[] = [];
  if (!isSlackBotToken(slack.bot_token)) problems.push('bot token missing or not xoxb-');
  if (!isSlackAppToken(slack.app_token)) problems.push('app token missing or not xapp-');
  if (slack.allowed_user_ids.length === 0) problems.push('no allowed users');
  if (problems.length > 0) return { status: 'fail', detail: `${problems.join('; ')}. Run 'vigyl slack connect'.` };

  const scope = `${slack.allowed_user_ids.length} user(s)`;
  if (options.offline === true) return { status: 'pass', detail: `${scope}; live check skipped` };

  const bot = await checkBotToken(slack.bot_token, options.fetch);
  if (!bot.ok) return { status: 'fail', detail: `bot token: ${bot.error ?? 'unknown_error'}${hint(bot.error)}` };
  if (slack.team_id !== '' && bot.teamId !== undefined && bot.teamId !== slack.team_id) {
    return { status: 'fail', detail: `team_id is ${slack.team_id}, but the bot token belongs to ${bot.teamId}` };
  }
  const app = await checkAppToken(slack.app_token, options.fetch);
  if (!app.ok) return { status: 'fail', detail: `app token: ${app.error ?? 'unknown_error'}${hint(app.error)}` };
  const pinned = slack.team_id === '' ? ' (team_id not pinned)' : '';
  return {
    status: slack.team_id === '' ? 'warn' : 'pass',
    detail: `Connected to ${bot.team ?? bot.teamId ?? 'workspace'}, ${scope}${pinned}`,
  };
}
