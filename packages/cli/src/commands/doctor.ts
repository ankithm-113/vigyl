/**
 * `vigyl doctor` — everything that must be true before the daemon can work,
 * checked in one pass with a readable verdict.
 *
 * Built to be run BEFORE the first real end-to-end session. Each check is
 * independent and none of them throw: a broken environment should produce a
 * list of problems, not a stack trace at the first one.
 *
 * The LLM (OpenAI or Anthropic) and Telegram checks hit the live services. The
 * structured-output check costs a few hundred tokens; everything else is free.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import chalk from 'chalk';
import {
  ConfigError,
  checkCommandParsing,
  checkLlmKey,
  resolveAllLlms,
  resolveLlm,
  checkTelegramToken,
  telegramEnabled,
  dashboardTokenPath,
  devicesPath,
  edgeReport,
  diskUsagePercent,
  loadConfig,
  nodePtyDir,
  nodePtyNativeDir,
  ptySelfTest,
  resolveConfigPath,
  resolveShell,
  spawnHelperPath,
  vaultDoctorOutcome,
  webhooksPath,
  type CheckResult,
  type LlmAgent,
  type LlmSettings,
  type PtySelfTestResult,
  type VigylConfig,
} from '@vigylx/daemon';
import { serviceState } from '../service';
import { slackDoctorOutcome } from './slack';
import { integrationsDoctorOutcome } from './integrations';

export type Verdict = 'pass' | 'warn' | 'fail';

export interface CheckOutcome {
  status: Verdict;
  detail: string;
  /** What to run to fix it, one line each, printed under the check. */
  fix?: string[];
}

export interface DoctorOptions {
  /** Skip the checks that cost tokens or need the network. */
  offline?: boolean;
  /** Run only the PTY self-test: no config needed, exit 0 or 1 (CI smoke test). */
  pty?: boolean;
  /** Part 3 feature 178: only the edge checks (arch, memory, a local model server, no cloud calls). */
  edge?: boolean;
}

const MIN_NODE_MAJOR = 20;
const NL = String.fromCharCode(10);

const ICON: Readonly<Record<Verdict, string>> = {
  pass: chalk.green('✓'),
  warn: chalk.yellow('!'),
  fail: chalk.red('✗'),
};

function nodeVersion(): CheckOutcome {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  if (major >= MIN_NODE_MAJOR) {
    return { status: 'pass', detail: `Node ${process.versions.node}` };
  }
  return {
    status: 'fail',
    detail: `Node ${process.versions.node} — Vigyl needs ${MIN_NODE_MAJOR} or newer.`,
  };
}

function shellAvailable(): CheckOutcome {
  try {
    const shell = resolveShell();
    return { status: 'pass', detail: `Commands will run through ${shell.label}` };
  } catch (err) {
    return { status: 'fail', detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Rebuilds node-pty inside the global install. Verified on npm 11.21.3, see docs/ARM.md. */
export const PTY_REBUILD = 'npm rebuild -g node-pty --allow-scripts=node-pty';
/** Reinstalls Vigyl, for when npm dropped node-pty altogether. */
export const PTY_REINSTALL = 'npm install -g @vigylx/cli --allow-scripts=node-pty';
export const APT_BUILD_TOOLS = 'sudo apt install -y build-essential python3';
export const DNF_BUILD_TOOLS = 'sudo dnf install -y gcc-c++ make python3';

export type LinuxFamily = 'debian' | 'rhel' | 'unknown';

/** Which package manager a Linux machine uses, from the text of /etc/os-release. */
export function linuxFamily(osRelease: string | undefined): LinuxFamily {
  if (osRelease === undefined) return 'unknown';
  const ids: string[] = [];
  for (const raw of osRelease.split(NL)) {
    const entry = raw.trim();
    for (const key of ['ID=', 'ID_LIKE=']) {
      if (entry.startsWith(key)) {
        ids.push(...entry.slice(key.length).replace(/["']/g, '').toLowerCase().split(' '));
      }
    }
  }
  if (ids.some((id) => ['debian', 'ubuntu', 'raspbian'].includes(id))) return 'debian';
  if (ids.some((id) => ['fedora', 'rhel', 'ol', 'centos', 'rocky', 'almalinux', 'amzn'].includes(id))) {
    return 'rhel';
  }
  return 'unknown';
}

export interface PtyContext {
  platform: NodeJS.Platform;
  /** Contents of /etc/os-release, Linux only. */
  osRelease?: string;
  /** Where node-pty is installed; undefined when npm never installed it. */
  packageDir?: string;
  /** Where its native binary is; undefined when it was never built. */
  nativeDir?: string;
  /** macOS spawn-helper, when there is one. */
  helperPath?: string;
}

function buildToolLines(osRelease: string | undefined): string[] {
  const family = linuxFamily(osRelease);
  if (family === 'debian') return [APT_BUILD_TOOLS];
  if (family === 'rhel') return [DNF_BUILD_TOOLS];
  return [
    `${APT_BUILD_TOOLS}   (Debian, Ubuntu, Raspberry Pi OS)`,
    `${DNF_BUILD_TOOLS}   (Oracle Linux, Fedora)`,
  ];
}

/**
 * The one platform-specific fix for a failed PTY self-test. Doctor only
 * prints these; it never runs anything, and never sudo.
 */
export function ptyFix(result: PtySelfTestResult, ctx: PtyContext): string[] {
  if (result.ok) return [];

  if (result.stage === 'load') {
    if (ctx.platform === 'linux') {
      if (ctx.packageDir === undefined) {
        // An optional dependency whose install script fails is removed by npm,
        // so a missing node-pty on Linux almost always means it failed to compile.
        return [
          'node-pty is not installed: npm drops it when it cannot compile it. Install the build tools, then reinstall:',
          ...buildToolLines(ctx.osRelease),
          PTY_REINSTALL,
        ];
      }
      if (ctx.nativeDir === undefined) {
        return [
          'node-pty was never compiled (there is no prebuilt binary for Linux). Install the build tools, then rebuild it:',
          ...buildToolLines(ctx.osRelease),
          PTY_REBUILD,
        ];
      }
      return ['node-pty was built for a different Node version. Rebuild it:', PTY_REBUILD];
    }
    if (ctx.packageDir === undefined) return ['node-pty is not installed. Reinstall:', PTY_REINSTALL];
    return ['Rebuild node-pty:', PTY_REBUILD];
  }

  if (result.stage === 'spawn') {
    if (ctx.platform === 'darwin' && ctx.helperPath !== undefined) {
      return [
        "node-pty's spawn-helper is not executable and Vigyl was not allowed to fix it. Run (with sudo if npm's global folder belongs to root):",
        `chmod +x ${ctx.helperPath}`,
      ];
    }
    return [
      'The shell would not start through node-pty. Rebuild it, or point VIGYL_SHELL at another shell:',
      PTY_REBUILD,
    ];
  }

  return [
    'The shell started but did not finish `echo`. Check that it runs without waiting for input, or set VIGYL_SHELL to another shell.',
  ];
}

function readOsRelease(): string | undefined {
  try {
    return fs.readFileSync('/etc/os-release', 'utf-8');
  } catch {
    return undefined;
  }
}

/** The PTY self-test, with what this machine looks like for the fix. */
async function ptyAvailable(selfTest: typeof ptySelfTest = ptySelfTest): Promise<CheckOutcome> {
  // Asked of the daemon package, which is the one that depends on node-pty.
  const result = await selfTest();
  if (result.ok) {
    return { status: 'pass', detail: `node-pty runs commands (${result.shell}, ${result.durationMs} ms)` };
  }
  const packageDir = nodePtyDir();
  const ctx: PtyContext = {
    platform: process.platform,
    ...(packageDir === undefined ? {} : { packageDir }),
  };
  const osRelease = process.platform === 'linux' ? readOsRelease() : undefined;
  if (osRelease !== undefined) ctx.osRelease = osRelease;
  const nativeDir = nodePtyNativeDir(packageDir);
  if (nativeDir !== undefined) ctx.nativeDir = nativeDir;
  const helperPath = spawnHelperPath(packageDir);
  if (helperPath !== undefined) ctx.helperPath = helperPath;
  return {
    status: 'fail',
    detail: `node-pty failed at ${result.stage}: ${result.reason}`,
    fix: ptyFix(result, ctx),
  };
}

function workspaceWritable(config: VigylConfig): CheckOutcome {
  const probe = path.join(config.workspace_root, `.vigyl-write-probe-${process.pid}`);
  try {
    fs.writeFileSync(probe, 'x');
    fs.rmSync(probe, { force: true });
    return { status: 'pass', detail: config.workspace_root };
  } catch (err) {
    return {
      status: 'fail',
      detail: `Cannot write to ${config.workspace_root}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function diskHeadroom(config: VigylConfig): CheckOutcome {
  const used = diskUsagePercent(config.workspace_root);
  if (used === undefined) return { status: 'warn', detail: 'Could not read disk usage.' };
  if (used >= 95) return { status: 'fail', detail: `Disk ${used}% full — logs will not fit.` };
  if (used >= 85) return { status: 'warn', detail: `Disk ${used}% full.` };
  return { status: 'pass', detail: `Disk ${used}% used` };
}

export function chatsAuthorized(config: VigylConfig): CheckOutcome {
  // Telegram off: there is no bot to refuse anyone.
  if (!telegramEnabled(config)) return { status: 'pass', detail: 'Telegram off (no bot token)' };
  const ids = config.telegram.allowed_chat_ids;
  if (ids.length === 0) {
    return {
      status: 'fail',
      detail: 'No authorized chats — the bot will refuse everyone. Run `vigyl init`.',
    };
  }
  const groups = ids.filter((id) => id < 0);
  if (groups.length > 0) {
    return {
      status: 'warn',
      detail: `${ids.length} authorized, of which ${groups.length} are GROUP chats — every member of those groups can run commands.`,
    };
  }
  return { status: 'pass', detail: `${ids.length} chat(s) authorized` };
}

/** Telegram is optional: no token is a pass, "off"; a token set is checked live with getMe. */
export async function telegramTokenOutcome(
  config: VigylConfig,
  check: (token: string) => Promise<CheckResult> = checkTelegramToken,
): Promise<CheckOutcome> {
  if (!telegramEnabled(config)) {
    return { status: 'pass', detail: config.telegram.bot_token === '' ? 'off (no token)' : 'off (telegram.enabled is false)' };
  }
  return fromCheck(await check(config.telegram.bot_token));
}

function daemonState(): CheckOutcome {
  const state = serviceState();
  if (state.state === 'running') {
    return { status: 'pass', detail: `Running (PID ${state.record.pid})` };
  }
  if (state.state === 'stale') {
    return { status: 'warn', detail: 'A stale PID file is present; `vigyl stop` will clear it.' };
  }
  return { status: 'warn', detail: 'Not running — start it with `vigyl start`.' };
}

export interface SecurityCheckContext {
  platform?: NodeJS.Platform;
  /** Where .env is read from (dotenv's default: the current directory). */
  cwd?: string;
  /** The config file in use. */
  configPath?: string;
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === 'localhost' || h === '::1' || h === '[::1]' || h.startsWith('127.');
}

/** A listener that is off, on loopback, or open to the network (a warning, never a change). */
function exposure(what: string, enabled: boolean, host: string, port: number, advice: string): CheckOutcome {
  if (!enabled) return { status: 'pass', detail: 'Off' };
  if (isLoopbackHost(host)) return { status: 'pass', detail: `On, ${host}:${port} (this machine only)` };
  return {
    status: 'warn',
    detail: `${what} listens on ${host}:${port}, reachable from other machines.`,
    fix: [advice],
  };
}

/**
 * Read-only security checks (Month 10). They print advice and never change a
 * file: the Month 10 guide's "hardening" step chmodded files silently at
 * start-up, which hides the problem and surprises whoever set the mode.
 */
export function securityChecks(
  config: VigylConfig,
  ctx: SecurityCheckContext = {},
): Array<{ name: string; outcome: CheckOutcome }> {
  const platform = ctx.platform ?? process.platform;
  const results: Array<{ name: string; outcome: CheckOutcome }> = [];
  const stateDir = path.join(config.workspace_root, '.vigyl');

  if (platform === 'win32') {
    results.push({ name: 'Secret file modes', outcome: { status: 'pass', detail: 'Not checked on Windows (no POSIX modes)' } });
  } else {
    const files = [
      ctx.configPath ?? resolveConfigPath(),
      path.join(ctx.cwd ?? process.cwd(), '.env'),
      devicesPath(config.workspace_root),
      webhooksPath(config.workspace_root),
      dashboardTokenPath(stateDir),
      ...['team.json', 'license.key', 'license.json', 'oncall.json', 'baselines.json'].map((name) => path.join(stateDir, name)),
    ];
    const open: string[] = [];
    for (const file of [...new Set(files)]) {
      try {
        const stat = fs.statSync(file);
        if (stat.isFile() && (stat.mode & 0o077) !== 0) open.push(file);
      } catch {
        // Not there: nothing to protect.
      }
    }
    results.push({
      name: 'Secret file modes',
      outcome:
        open.length === 0
          ? { status: 'pass', detail: 'Config, .env and state files are owner-only' }
          : {
              status: 'warn',
              detail: `${open.length} file(s) readable by other users`,
              fix: open.map((file) => `chmod 600 ${file}`),
            },
    });
    let dirOpen = false;
    try {
      dirOpen = (fs.statSync(stateDir).mode & 0o077) !== 0;
    } catch {
      dirOpen = false;
    }
    if (dirOpen) {
      results.push({
        name: 'State directory',
        outcome: { status: 'warn', detail: `${stateDir} is open to other users`, fix: [`chmod 700 ${stateDir}`] },
      });
    }
  }

  results.push({
    name: 'WebSocket (app)',
    outcome: exposure(
      'The WebSocket server',
      config.ws.enabled,
      config.ws.host,
      config.ws.port,
      'Set ws.host to 127.0.0.1 and reach it through a tunnel (SSH, Tailscale), or firewall the port to your devices.',
    ),
  });
  results.push({
    name: 'Dashboard',
    outcome: config.dashboard.enabled
      ? { status: 'pass', detail: `127.0.0.1:${config.dashboard.port} only${config.dashboard.terminal ? ', terminal on' : ''}` }
      : { status: 'pass', detail: 'Off' },
  });
  results.push({
    name: 'Webhooks',
    outcome: exposure(
      'The webhook server',
      config.webhooks.enabled,
      config.webhooks.host,
      config.webhooks.port,
      'Put it behind HTTPS (a reverse proxy) and a firewall, or set webhooks.host to 127.0.0.1 if callers are local.',
    ),
  });
  // An API listener, when this build has one (read defensively: older configs lack it).
  const api = (config as unknown as { api?: { enabled?: unknown; host?: unknown; port?: unknown } }).api;
  if (api !== undefined && api.enabled === true) {
    results.push({
      name: 'API',
      outcome: exposure(
        'The API server',
        true,
        typeof api.host === 'string' ? api.host : '127.0.0.1',
        typeof api.port === 'number' ? api.port : 0,
        'Put it behind HTTPS and a firewall, or bind it to 127.0.0.1.',
      ),
    });
  }
  return results;
}

/** Preflight reports ok/detail; doctor grades pass/warn/fail. */
const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  openai: 'OpenAI key',
  anthropic: 'Anthropic key',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  gemini: 'Gemini key',
  openai_compatible: 'OpenAI-compatible server',
};

/** "ollama:llama3.1 at http://127.0.0.1:11434": never the key. */
export function describeModel(settings: LlmSettings): string {
  return settings.provider + ':' + settings.model + (settings.base_url === undefined ? '' : ' at ' + settings.base_url);
}

/**
 * One line per agent (Month 16): which model each part of Vigyl uses, and
 * whether it is its own (llm.agents) or the default. Reads config only.
 */
export function modelLines(config: VigylConfig): Array<{ agent: LlmAgent; name: string; outcome: CheckOutcome }> {
  return resolveAllLlms(config).map(({ agent, settings, explicit }) => ({
    agent,
    name: 'Model: ' + agent,
    outcome: {
      status: 'pass' as const,
      detail: describeModel(settings) + (explicit ? '' : ' (default)') + (settings.offline === true ? ' [offline]' : ''),
    },
  }));
}

/** The distinct endpoints the agents use, so each is checked once. */
export function distinctModels(config: VigylConfig): LlmSettings[] {
  const seen = new Map<string, LlmSettings>();
  for (const { settings } of resolveAllLlms(config)) {
    const key = [settings.provider, settings.base_url ?? '', settings.model].join(' ');
    if (!seen.has(key)) seen.set(key, settings);
  }
  return [...seen.values()];
}

function fromCheck(result: CheckResult): CheckOutcome {
  return { status: result.ok ? 'pass' : 'fail', detail: result.detail };
}

function line(name: string, outcome: CheckOutcome): string {
  const colour = outcome.status === 'pass' ? chalk.gray : outcome.status === 'warn' ? chalk.yellow : chalk.red;
  const head = `  ${ICON[outcome.status]} ${name.padEnd(26)} ${colour(outcome.detail)}`;
  const fix = (outcome.fix ?? []).map((entry) => `      ${chalk.cyan(entry)}`);
  return [head, ...fix].join(NL);
}

/** Tests only: replace the PTY self-test, to check what doctor does when it fails. */
export interface DoctorDeps {
  ptySelfTest?: typeof ptySelfTest;
  edgeReport?: typeof edgeReport;
  loadConfig?: () => VigylConfig;
}

export async function doctor(options: DoctorOptions = {}, deps: DoctorDeps = {}): Promise<number> {
  console.log(chalk.white.bold(NL + 'Vigyl doctor' + NL));

  const results: Array<{ name: string; outcome: CheckOutcome }> = [];
  const add = (name: string, outcome: CheckOutcome): void => {
    results.push({ name, outcome });
    console.log(line(name, outcome));
  };

  if (options.pty === true) {
    add('Platform', { status: 'pass', detail: `${os.platform()} ${os.arch()}, Node ${process.versions.node}` });
    const outcome = await ptyAvailable(deps.ptySelfTest);
    add('PTY support', outcome);
    console.log('');
    return outcome.status === 'fail' ? 1 : 0;
  }

  if (options.edge === true) {
    // Part 3 feature 178: can this board run the Monitor/classifier path with no cloud?
    let edgeConfig: VigylConfig | undefined;
    try {
      edgeConfig = (deps.loadConfig ?? loadConfig)();
    } catch (err) {
      const detail = err instanceof ConfigError ? err.message.split(NL)[0] ?? err.message : String(err);
      add('Config file', { status: 'warn', detail: detail + ' (the edge checks run without it)' });
    }
    const report = await (deps.edgeReport ?? edgeReport)({ config: edgeConfig });
    for (const check of report.checks) add(check.name, { status: check.status, detail: check.detail });
    console.log('');
    return report.checks.some((check) => check.status === 'fail') ? 1 : 0;
  }

  // --- environment, no config needed ---------------------------------------
  add('Node version', nodeVersion());
  add('Shell', shellAvailable());
  add('PTY support', await ptyAvailable(deps.ptySelfTest));
  add('Platform', { status: 'pass', detail: `${os.platform()} ${os.arch()}` });

  // --- config ---------------------------------------------------------------
  let config: VigylConfig | undefined;
  try {
    config = loadConfig();
    add('Config file', { status: 'pass', detail: 'Loaded and valid' });
  } catch (err) {
    const detail = err instanceof ConfigError ? err.message.split('\n')[0] ?? err.message : String(err);
    add('Config file', { status: 'fail', detail });
  }

  if (config !== undefined) {
    add('Workspace writable', workspaceWritable(config));
    add('Disk headroom', diskHeadroom(config));
    add('Authorized chats', chatsAuthorized(config));
    add('Daemon', daemonState());
    for (const check of securityChecks(config)) add(check.name, check.outcome);
    // Read-only: config and .vigyl/integrations.json; `vigyl integrations --check` starts the servers.
    add('Integrations', integrationsDoctorOutcome(config));
    // Names only: is each referenced vault provider's CLI or variables there? No secret is read.
    add('Vault refs', vaultDoctorOutcome(config.mcp_servers ?? [], process.env));
    for (const model of modelLines(config)) add(model.name, model.outcome);

    if (options.offline === true) {
      add('Slack', await slackDoctorOutcome(config.slack, { offline: true }));
      console.log(chalk.gray('\n  Skipping live credential checks (--offline).'));
    } else {
      add('Slack', await slackDoctorOutcome(config.slack));
      // Each distinct model once: a key check for the clouds, a model listing for the rest.
      for (const settings of distinctModels(config)) {
        const label = PROVIDER_LABELS[settings.provider] ?? settings.provider;
        add(label + (settings.provider === 'openai' || settings.provider === 'anthropic' ? '' : ' (' + settings.model + ')'), fromCheck(await checkLlmKey(settings)));
      }
      const llm = resolveLlm(config, 'supervisor');
      add('Telegram token', await telegramTokenOutcome(config));

      // The only check that proves structured outputs work end to end. Costs
      // a few hundred tokens on a small model, which is why it is called out.
      console.log(chalk.gray('  … testing command parsing (uses a few tokens)'));
      add(
        'Command parsing',
        fromCheck(
          await checkCommandParsing(llm, config.workspace_root),
        ),
      );
    }
  }

  // --- verdict --------------------------------------------------------------
  const failures = results.filter((r) => r.outcome.status === 'fail').length;
  const warnings = results.filter((r) => r.outcome.status === 'warn').length;

  console.log('');
  if (failures > 0) {
    console.log(chalk.red.bold(`  ${failures} problem(s) must be fixed before Vigyl will work.`));
    if (warnings > 0) console.log(chalk.yellow(`  ${warnings} warning(s).`));
    console.log('');
    return 1;
  }
  if (warnings > 0) {
    console.log(chalk.yellow.bold(`  Ready, with ${warnings} warning(s).`));
    console.log('');
    return 0;
  }
  console.log(chalk.green.bold('  Everything checks out. Vigyl is ready.'));
  console.log('');
  return 0;
}
