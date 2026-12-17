/**
 * Config loading and validation.
 *
 * Precedence, highest first:
 *   1. environment variables (and .env, loaded here — not at import time)
 *   2. vigyl.config.json
 *   3. schema defaults
 *
 * Nothing else in the daemon is allowed to read process.env for config values;
 * this module is the single place raw input becomes a validated VigylConfig.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { z } from 'zod';
import { LOG_LEVELS, logger, setLogLevel } from './logger';

/**
 * Load .env into process.env.
 *
 * loadConfig() does this itself, but `vigyl init` runs BEFORE any config
 * exists and still needs the credentials, so the CLI calls this at startup.
 * dotenv never overwrites a variable that is already set, so a real
 * environment variable still wins over the file.
 */
export function loadDotenv(): void {
  dotenv.config();
}

export const CONFIG_FILENAME = 'vigyl.config.json';

/**
 * The licence key is sent to billing.url, so it must not travel in clear text:
 * https, or plain http only to this machine (a billing server run locally for
 * testing). Found in review of the Month 4 guide, which allowed any URL.
 */
function isSecureBillingUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}
/**
 * Where the app sends someone to see plans. Only https: the app opens it in
 * the browser, and refuses anything else (Days 19-21).
 */
function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Default Anthropic model. */
export const DEFAULT_MODEL = 'claude-haiku-4-5';
/** Default OpenAI model — the default provider. */
export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

export const PROVIDERS = ['openai', 'anthropic'] as const;
export type Provider = (typeof PROVIDERS)[number];

/** Thrown for every config failure. Message is already human-readable. */
export class ConfigError extends Error {
  public readonly problems: string[];

  constructor(message: string, problems: string[] = []) {
    super(message);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * workspace_root must be an existing directory, and we store its *canonical*
 * path — symlinks resolved, Windows casing normalized. Day 3's sandbox compares
 * resolved paths against this value, so canonicalizing once here is what makes
 * that comparison trustworthy.
 */
const WorkspaceRootSchema = z
  .string()
  .min(1, 'must not be empty')
  .transform((raw, ctx) => {
    const resolved = path.resolve(raw);
    let real: string;
    try {
      real = fs.realpathSync.native(resolved);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `directory does not exist: ${resolved}`,
      });
      return z.NEVER;
    }
    if (!fs.statSync(real).isDirectory()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `not a directory: ${real}` });
      return z.NEVER;
    }
    return real;
  });

/** Telegram chat IDs arrive as numbers from the API and strings from env/JSON. */
const ChatIdSchema = z.union([z.number(), z.string()]).transform((raw, ctx) => {
  const parsed = typeof raw === 'string' ? Number(raw.trim()) : raw;
  if (!Number.isInteger(parsed)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `"${String(raw)}" is not a valid Telegram chat ID (expected an integer)`,
    });
    return z.NEVER;
  }
  return parsed;
});

// Object prefaults are parsed so that omitted sections still receive every field default.
export const VigylConfigSchema = z
  .object({
    workspace_root: WorkspaceRootSchema,

    telegram: z
      .object({
        bot_token: z.string().min(1, 'required — get one from @BotFather'),
        allowed_chat_ids: z.array(ChatIdSchema).default([]),
      })
      .strict(),

    /**
     * Which LLM vendor the Supervisor talks to. Only the matching block below
     * needs to be present; the other is ignored.
     */
    provider: z.enum(PROVIDERS).default('openai'),

    openai: z
      .object({
        api_key: z.string().min(1, 'required — create one at platform.openai.com'),
        model: z.string().min(1).default(DEFAULT_OPENAI_MODEL),
      })
      .strict()
      .optional(),

    anthropic: z
      .object({
        api_key: z.string().min(1, 'required — create one at console.anthropic.com'),
        model: z.string().min(1).default(DEFAULT_MODEL),
      })
      .strict()
      .optional(),

    hitl: z
      .object({
        require_for: z
          .array(z.string().min(1))
          .default(['production', 'env', 'delete', 'migrate', 'push']),
        timeout_seconds: z.number().int().positive('must be greater than 0').default(300),
      })
      .strict()
      .prefault({}),

    /**
     * MCP servers to spawn and ask questions of.
     *
     * Empty by default: a daemon that has not been told about a cloud service
     * should not try to start one. Each entry is a command the daemon spawns
     * and speaks MCP to over stdio.
     */
    /**
     * The WebSocket interface the Month 3 app will use.
     *
     * Off by default, and bound to loopback when on: a daemon that runs shell
     * commands should not start listening because a field was left unset.
     * Turning it on with no authorized devices refuses every connection, which
     * is the right failure.
     */
    ws: z
      .object({
        enabled: z.boolean().default(false),
        port: z.number().int().min(1).max(65535).default(8472),
        host: z.string().min(1).default('127.0.0.1'),
      })
      .strict()
      .prefault({}),

    billing: z
      .object({
        url: z
          .string()
          .url()
          .refine(isSecureBillingUrl, 'must use https (plain http only for localhost, for a local billing server)')
          .default('https://billing.vigyl.dev'),
        free_command_limit: z.number().int().min(1).default(100),
        upgrade_url: z.string().url().refine(isHttpsUrl, 'must use https').default('https://vigyl.dev/pricing'),
      })
      .strict()
      .prefault({}),

    /**
     * The local read-only dashboard (Month 5). Always bound to 127.0.0.1;
     * the host is deliberately not a setting. Remote use is an SSH tunnel.
     */
    dashboard: z
      .object({
        enabled: z.boolean().default(true),
        port: z.number().int().min(1024).max(65535).default(8473),
      })
      .strict()
      .prefault({}),

    mcp_servers: z
      .array(
        z
          .object({
            name: z.string().min(1, 'needs a name'),
            command: z.string().min(1, 'needs a command to run'),
            args: z.array(z.string()).default([]),
            // Values may reference the daemon's own environment as ${VAR};
            // credentials are passed to the child this way rather than on the
            // command line, where they would appear in a process listing.
            env: z.record(z.string(), z.string()).default({}),
          })
          .strict(),
      )
      .default([]),

    self_heal: z
      .object({
        enabled: z.boolean().default(true),
        max_retries: z.number().int().min(0, 'must not be negative').default(3),
        context_lines: z.number().int().positive('must be greater than 0').default(80),
      })
      .strict()
      .prefault({}),

    monitor: z
      .object({
        enabled: z.boolean().default(true),
        interval_seconds: z.number().int().positive('must be greater than 0').default(300),
        /** How long a firing metric stays quiet before it is reported again. */
        cooldown_seconds: z.number().int().min(0, 'must not be negative').default(3600),
        cpu_percent: z.number().min(1).max(100).default(90),
        memory_percent: z.number().min(1).max(100).default(90),
        disk_percent: z.number().min(1).max(100).default(85),
        /**
         * Services to alert on when they stop answering. Each needs a name and
         * either a url or a port; nothing is checked by default.
         */
        services: z
          .array(
            z
              .object({
                name: z.string().min(1, 'needs a name'),
                url: z.string().min(1).optional(),
                port: z.number().int().min(1).max(65535).optional(),
                host: z.string().min(1).optional(),
              })
              .strict()
              .refine((service) => service.url !== undefined || service.port !== undefined, {
                error: 'needs either a url or a port',
              }),
          )
          .default([]),
      })
      .strict()
      .prefault({}),

    daemon: z
      .object({
        log_level: z.enum(LOG_LEVELS).default('info'),
        log_retention_days: z.number().int().positive('must be greater than 0').default(7),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .superRefine((config, ctx) => {
    if (config[config.provider] === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [config.provider, 'api_key'],
        message: `required — provider is "${config.provider}"`,
      });
    }
  });

export type VigylConfig = z.infer<typeof VigylConfigSchema>;

/** The active provider's settings, flattened for the Supervisor. */
export interface LlmSettings {
  provider: Provider;
  api_key: string;
  model: string;
}

export function resolveLlm(config: Pick<VigylConfig, 'provider' | 'openai' | 'anthropic'>): LlmSettings {
  const block = config[config.provider];
  if (block === undefined) {
    throw new ConfigError(`No ${config.provider} block configured for provider "${config.provider}".`);
  }
  return { provider: config.provider, api_key: block.api_key, model: block.model };
}

/** Which env var sets each field — used to make validation errors actionable. */
const ENV_HINTS: Readonly<Record<string, string>> = {
  workspace_root: 'VIGYL_WORKSPACE',
  'telegram.bot_token': 'TELEGRAM_BOT_TOKEN',
  'telegram.allowed_chat_ids': 'VIGYL_ALLOWED_CHAT_IDS',
  provider: 'VIGYL_PROVIDER',
  'openai.api_key': 'OPENAI_API_KEY',
  'openai.model': 'VIGYL_MODEL',
  'anthropic.api_key': 'ANTHROPIC_API_KEY',
  'anthropic.model': 'VIGYL_MODEL',
  'daemon.log_level': 'VIGYL_LOG_LEVEL',
  'billing.url': 'VIGYL_BILLING_URL',
  'hitl.timeout_seconds': 'VIGYL_HITL_TIMEOUT_SECONDS',
  'monitor.interval_seconds': 'VIGYL_MONITOR_INTERVAL_SECONDS',
  'dashboard.port': 'VIGYL_DASHBOARD_PORT',
};

/**
 * Keep the Zod 3 wording in CLI config diagnostics. Schema-specific messages
 * take precedence over this per-parse map; other Zod consumers are unaffected.
 */
const configIssueMessage: z.core.$ZodErrorMap = (issue) => {
  const received = z.util.parsedType(issue.input);
  switch (issue.code) {
    case 'invalid_type':
      if (issue.input === undefined) return 'Required';
      if (issue.expected === 'int') return 'Expected integer, received float';
      return `Expected ${issue.expected === 'record' ? 'object' : issue.expected}, received ${received}`;
    case 'invalid_value': {
      const options = issue.values.map((value) => `'${String(value)}'`).join(' | ');
      if (issue.input === undefined) return 'Required';
      return typeof issue.input === 'string'
        ? `Invalid enum value. Expected ${options}, received '${issue.input}'`
        : `Expected ${options}, received ${received}`;
    }
    case 'unrecognized_keys':
      return `Unrecognized key(s) in object: ${issue.keys.map((key) => `'${key}'`).join(', ')}`;
    case 'too_small':
      if (issue.origin === 'string') {
        return `String must contain ${issue.inclusive ? 'at least' : 'over'} ${issue.minimum} character(s)`;
      }
      if (issue.origin === 'number') {
        return `Number must be greater than ${issue.inclusive ? 'or equal to ' : ''}${issue.minimum}`;
      }
      return undefined;
    case 'too_big':
      if (issue.origin === 'number') {
        return `Number must be less than ${issue.inclusive ? 'or equal to ' : ''}${issue.maximum}`;
      }
      return undefined;
    default:
      return undefined;
  }
};

function formatIssues(error: z.ZodError, source: string): ConfigError {
  const problems = error.issues.map((issue) => {
    const field = issue.path.join('.') || '(root)';
    const hint = ENV_HINTS[field];
    const suffix = hint === undefined ? '' : ` (or set ${hint})`;
    return `${field}: ${issue.message}${suffix}`;
  });

  const header =
    problems.length === 1
      ? `Invalid Vigyl config — ${source}`
      : `Invalid Vigyl config (${problems.length} problems) — ${source}`;

  const body = problems.map((p) => `  • ${p}`).join('\n');
  return new ConfigError(
    `${header}\n\n${body}\n\nFix ${CONFIG_FILENAME}, or run \`vigyl init\` to regenerate it.`,
    problems,
  );
}

function splitChatIds(raw: string): string[] {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read the config file. Returns {} when absent — env alone may be sufficient. */
function readConfigFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Could not read ${filePath}: ${reason}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `${filePath} is not valid JSON: ${reason}\n\n` +
        `Fix the syntax, or delete the file and run \`vigyl init\`.`,
    );
  }

  if (!isRecord(parsed)) {
    throw new ConfigError(`${filePath} must contain a JSON object, got ${typeof parsed}.`);
  }
  return parsed;
}

/**
 * Overlay env vars onto the file contents. Explicit rather than a generic deep
 * merge: the set of overridable fields is small, and enumerating them keeps
 * attacker-controlled keys from reaching the merge.
 */
function applyEnvOverrides(base: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };

  const telegram = isRecord(base['telegram']) ? { ...base['telegram'] } : {};
  const openai = isRecord(base['openai']) ? { ...base['openai'] } : {};
  const anthropic = isRecord(base['anthropic']) ? { ...base['anthropic'] } : {};
  const hitl = isRecord(base['hitl']) ? { ...base['hitl'] } : {};
  const daemonSection = isRecord(base['daemon']) ? { ...base['daemon'] } : {};
  const billing = isRecord(base['billing']) ? { ...base['billing'] } : {};
  const dashboard = isRecord(base['dashboard']) ? { ...base['dashboard'] } : {};

  const workspace = process.env['VIGYL_WORKSPACE'];
  if (workspace !== undefined && workspace !== '') merged['workspace_root'] = workspace;

  const botToken = process.env['TELEGRAM_BOT_TOKEN'];
  if (botToken !== undefined && botToken !== '') telegram['bot_token'] = botToken;

  const chatIds = process.env['VIGYL_ALLOWED_CHAT_IDS'];
  if (chatIds !== undefined && chatIds !== '') telegram['allowed_chat_ids'] = splitChatIds(chatIds);

  const openaiKey = process.env['OPENAI_API_KEY'];
  if (openaiKey !== undefined && openaiKey !== '') openai['api_key'] = openaiKey;

  const anthropicKey = process.env['ANTHROPIC_API_KEY'];
  if (anthropicKey !== undefined && anthropicKey !== '') anthropic['api_key'] = anthropicKey;

  // Provider: explicit env > explicit file > OpenAI if it has a key >
  // Anthropic if it has a key > OpenAI. OpenAI wins a tie on purpose.
  const envProvider = process.env['VIGYL_PROVIDER'];
  if (envProvider !== undefined && envProvider !== '') {
    merged['provider'] = envProvider;
  } else if (merged['provider'] === undefined) {
    if (openai['api_key'] !== undefined) merged['provider'] = 'openai';
    else if (anthropic['api_key'] !== undefined) merged['provider'] = 'anthropic';
  }

  // VIGYL_MODEL applies to whichever provider is active.
  const model = process.env['VIGYL_MODEL'];
  if (model !== undefined && model !== '') {
    if (merged['provider'] === 'anthropic') anthropic['model'] = model;
    else openai['model'] = model;
  }

  const logLevel = process.env['VIGYL_LOG_LEVEL'];
  if (logLevel !== undefined && logLevel !== '') daemonSection['log_level'] = logLevel;

  const billingUrl = process.env['VIGYL_BILLING_URL'];
  if (billingUrl !== undefined && billingUrl !== '') billing['url'] = billingUrl;

  const hitlTimeout = process.env['VIGYL_HITL_TIMEOUT_SECONDS'];
  if (hitlTimeout !== undefined && hitlTimeout !== '') {
    hitl['timeout_seconds'] = Number(hitlTimeout);
  }

  const dashboardPort = process.env['VIGYL_DASHBOARD_PORT'];
  if (dashboardPort !== undefined && dashboardPort !== '') {
    dashboard['port'] = Number(dashboardPort);
  }

  if (Object.keys(telegram).length > 0) merged['telegram'] = telegram;
  if (Object.keys(openai).length > 0) merged['openai'] = openai;
  if (Object.keys(anthropic).length > 0) merged['anthropic'] = anthropic;
  if (Object.keys(hitl).length > 0) merged['hitl'] = hitl;
  if (Object.keys(daemonSection).length > 0) merged['daemon'] = daemonSection;
  if (Object.keys(billing).length > 0) merged['billing'] = billing;
  if (Object.keys(dashboard).length > 0) merged['dashboard'] = dashboard;

  return merged;
}

/** Non-fatal shape checks. Wrong-looking credentials are worth saying out loud. */
function warnOnSuspiciousValues(config: VigylConfig): void {
  if (config.telegram.allowed_chat_ids.length === 0) {
    logger.warn(
      'No allowed_chat_ids configured — every Telegram message will be rejected. ' +
        'Message the bot and add the chat ID it reports.',
    );
  }
  if (config.provider === 'anthropic' && config.anthropic?.api_key.startsWith('sk-ant-') === false) {
    logger.warn('anthropic.api_key does not look like an Anthropic key (expected sk-ant-…).');
  }
  if (config.provider === 'openai' && config.openai?.api_key.startsWith('sk-') === false) {
    logger.warn('openai.api_key does not look like an OpenAI key (expected sk-…).');
  }
  if (!/^\d+:/.test(config.telegram.bot_token)) {
    logger.warn('telegram.bot_token does not look like a BotFather token (expected 123456:ABC…).');
  }
}

let current: VigylConfig | undefined;

export function resolveConfigPath(configPath?: string): string {
  if (configPath !== undefined && configPath !== '') return path.resolve(configPath);
  const fromEnv = process.env['VIGYL_CONFIG'];
  if (fromEnv !== undefined && fromEnv !== '') return path.resolve(fromEnv);
  return path.join(process.cwd(), CONFIG_FILENAME);
}

/**
 * Load, validate, and memoize the config. Also applies daemon.log_level to the
 * logger. Throws ConfigError with a readable message on any failure.
 */
export function loadConfig(configPath?: string): VigylConfig {
  dotenv.config();

  const filePath = resolveConfigPath(configPath);
  const fromFile = readConfigFile(filePath);
  const fileExists = Object.keys(fromFile).length > 0;
  const merged = applyEnvOverrides(fromFile);

  if (!fileExists && Object.keys(merged).length === 0) {
    throw new ConfigError(
      `No Vigyl config found at ${filePath}, and no config environment variables are set.\n\n` +
        `Run \`vigyl init\` to create one.`,
    );
  }

  const source = fileExists ? filePath : 'environment variables';
  const result = VigylConfigSchema.safeParse(merged, { error: configIssueMessage });
  if (!result.success) throw formatIssues(result.error, source);

  current = result.data;
  setLogLevel(current.daemon.log_level);

  logger.debug('Config loaded', {
    source,
    workspace_root: current.workspace_root,
    provider: current.provider,
    model: resolveLlm(current).model,
    allowed_chat_ids: current.telegram.allowed_chat_ids.length,
  });
  warnOnSuspiciousValues(current);

  return current;
}

/** The config loaded earlier in this process. Throws if loadConfig() hasn't run. */
export function getConfig(): VigylConfig {
  if (current === undefined) {
    throw new ConfigError('Config has not been loaded yet — call loadConfig() first.');
  }
  return current;
}

export function isConfigLoaded(): boolean {
  return current !== undefined;
}

/** Drop the memoized config. For tests and for `vigyl init` re-reading the file. */
export function resetConfig(): void {
  current = undefined;
}

/** Skeleton written by the `vigyl init` wizard (Day 9-10). Not yet validated. */
export function getDefaultConfig(workspaceRoot: string): Record<string, unknown> {
  return {
    workspace_root: workspaceRoot,
    telegram: { bot_token: '', allowed_chat_ids: [] },
    provider: 'openai',
    openai: { api_key: '', model: DEFAULT_OPENAI_MODEL },
    hitl: {
      require_for: ['production', 'env', 'delete', 'migrate', 'push'],
      timeout_seconds: 300,
    },
    billing: { url: 'https://billing.vigyl.dev', free_command_limit: 100 },
    mcp_servers: [],
    ws: { enabled: false, port: 8472, host: '127.0.0.1' },
    dashboard: { enabled: true, port: 8473 },
    self_heal: { enabled: true, max_retries: 3, context_lines: 80 },
    monitor: {
      enabled: true,
      services: [],
      interval_seconds: 300,
      cooldown_seconds: 3600,
      cpu_percent: 90,
      memory_percent: 90,
      disk_percent: 85,
    },
    daemon: { log_level: 'info', log_retention_days: 7 },
  };
}
