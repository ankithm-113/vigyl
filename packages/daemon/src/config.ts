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
import { PluginPermissionsSchema } from './plugin-permissions';
import { DEFAULT_GEMINI_URL, DEFAULT_LMSTUDIO_URL, DEFAULT_OLLAMA_URL, isLoopbackUrl, modelEndpointProblem } from './llm-endpoints';
import { LOG_LEVELS, logger, setLogLevel } from './logger';
import { SecretsGateConfigSchema } from './secrets-gate';
import { DevWorkflowConfigSchema } from './dev-workflow-config';
import { LlmAppsConfigSchema, ModelRolloutConfigSchema } from './ai-ops-config';
import {
  BrowserAgentConfigSchema,
  ComputerUseConfigSchema,
  ImagesConfigSchema,
  InboxConfigSchema,
  PanelsConfigSchema,
} from './interfaces-config';
import { CertWatchConfigSchema } from './cert-watch';
import { BuiltinHealthConfigSchema } from './builtin-health-config';
import { AutoBanConfigSchema, DriftConfigSchema, LoginWatchConfigSchema, SafeModeConfigSchema } from './security-trust-config';
import { BackupVerifyConfigSchema } from './backup-verify';
import { DataMaskConfigSchema } from './data-mask';
import { GovernanceConfigSchema } from './governance-config';
import { configureGovernance } from './governance';
import { RedTeamConfigSchema, RESERVED_TELEMETRY_HEADERS, TelemetryConfigSchema, TracesConfigSchema } from './observability-config';
import { vaultRefError } from './vault-refs';
import { McpAccessConfigSchema } from './mcp-access';
import { McpGatewayConfigSchema } from './mcp-gateway-config';
import { checkRemoteUrl } from './mcp-remote';
import { TwoPersonConfigSchema } from './two-person';
import { StepUpConfigSchema } from './step-up';
import { SloConfigSchema } from './slo';
import { AutonomyConfigSchema, GameDayConfigSchema } from './autonomy-config';
import { HandoverConfigSchema, ImpactConfigSchema } from './team-process-config';
import { GuardConfigSchema, LimitsConfigSchema, SandboxConfigSchema } from './safe-config';
import { PURCHASES_STRIPE_KEY_ENV, PurchasesConfigSchema } from './purchases-config';

/**
 * Load .env into process.env.
 *
 * loadConfig() does this itself, but `vigyl init` runs BEFORE any config
 * exists and still needs the credentials, so the CLI calls this at startup.
 * dotenv never overwrites a variable that is already set, so a real
 * environment variable still wins over the file.
 */
/**
 * Part 3 feature 151: the knowledge connectors' credentials, read from .env by
 * the names knowledge.* gives (config.ts is the only place process.env is read).
 * A name that is unset or empty gives undefined.
 */
export function knowledgeCredentials(config: Pick<VigylConfig, 'knowledge'>): {
  notion?: string;
  confluence?: { baseUrl: string; email: string; token: string };
  google?: string;
} {
  const read = (name: string): string | undefined => {
    const value = process.env[name];
    return value === undefined || value.trim() === '' ? undefined : value.trim();
  };
  const knowledge = config.knowledge;
  const notion = read(knowledge?.notion_token_env ?? 'NOTION_TOKEN');
  const google = read(knowledge?.google_token_env ?? 'GOOGLE_DRIVE_TOKEN');
  const confluence = knowledge?.confluence;
  const email = confluence === undefined ? undefined : read(confluence.email_env);
  const token = confluence === undefined ? undefined : read(confluence.token_env);
  return {
    ...(notion === undefined ? {} : { notion }),
    ...(google === undefined ? {} : { google }),
    ...(confluence === undefined || email === undefined || token === undefined ? {} : { confluence: { baseUrl: confluence.base_url, email, token } }),
  };
}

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
 * The relay's base URL: a wss:// origin, or ws:// to 127.0.0.1 only (a relay on
 * this machine). Same rule as relay-client.ts relayUrlProblem; kept here so
 * config.ts imports nothing from the server modules.
 */
function isRelayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.pathname !== '/' && url.pathname !== '') return false;
    return url.protocol === 'wss:' || (url.protocol === 'ws:' && url.hostname === '127.0.0.1');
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

export const PROVIDERS = ['openai', 'anthropic', 'ollama', 'lmstudio', 'gemini', 'openai_compatible'] as const;
export type Provider = (typeof PROVIDERS)[number];

/** Default Ollama model (any model pulled with `ollama pull` works). */
export const DEFAULT_OLLAMA_MODEL = 'llama3.1';
/** Default Gemini model. */
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

/** The parts of Vigyl that call a model; each can have its own (llm.agents, Month 16). */
export const LLM_AGENTS = ['supervisor', 'monitor', 'analyzer', 'investigate', 'reviewer'] as const;
export type LlmAgent = (typeof LLM_AGENTS)[number];

/** The only providers llm.offline allows, and only when their URL is on this machine. */
export const LOCAL_PROVIDERS: readonly Provider[] = ['ollama', 'lmstudio', 'openai_compatible'];

const MAX_MODEL_NAME = 200;

/**
 * "provider:model" (llm.agents). The model may itself contain colons
 * ("ollama:llama3.1:8b"), so only the first one splits. "provider" alone
 * means that provider's configured model.
 */
export function parseModelSpec(spec: string): { provider: Provider; model?: string } | undefined {
  const at = spec.indexOf(':');
  const name = (at < 0 ? spec : spec.slice(0, at)).trim();
  const model = at < 0 ? '' : spec.slice(at + 1).trim();
  if (!(PROVIDERS as readonly string[]).includes(name)) return undefined;
  if (at >= 0 && model === '') return undefined;
  if (model.length > MAX_MODEL_NAME || !isPrintableText(model)) return undefined;
  return model === '' ? { provider: name as Provider } : { provider: name as Provider, model };
}

/** An environment variable name: A-Z, 0-9 and _, starting with a letter. */
function isEnvName(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    const upper = c >= 65 && c <= 90;
    if (i === 0 ? !upper : !upper && !(c >= 48 && c <= 57) && c !== 95) return false;
  }
  return true;
}

/**
 * Variables openai_compatible.api_key_env may not name: each holds a secret
 * for another service, and the key is sent to whatever base_url says.
 */
const FOREIGN_SECRET_ENVS: readonly string[] = [
  'TELEGRAM_BOT_TOKEN',
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  'PAGERDUTY_ROUTING_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
];

const ModelUrlSchema = z
  .string()
  .refine(
    (value) => modelEndpointProblem(value) === '',
    'must use https (plain http only for 127.0.0.1, localhost or [::1]), with no user name, password or query',
  );

const ModelSpecSchema = z
  .string()
  .refine((value) => parseModelSpec(value) !== undefined, 'must be "provider:model", provider one of ' + PROVIDERS.join(', '));

/** Part 3 feature 148: one "provider:model", or a list tried in order on provider errors. */
export const MAX_MODEL_CHAIN = 4;
const ModelChainSchema = z.union([ModelSpecSchema, z.array(ModelSpecSchema).min(1).max(MAX_MODEL_CHAIN)]);

/** The specs of llm.agents.<agent> in order: [] when unset. */
export function modelChainSpecs(spec: string | readonly string[] | undefined): string[] {
  if (spec === undefined) return [];
  return typeof spec === 'string' ? [spec] : [...spec];
}

/**
 * Part 3 feature 148: llm.routing. `sensitive` routes a request whose text the
 * data mask would change to the agent's local models only ("local_only"
 * refuses when there is none; "prefer_local" falls back to the list). `ab`
 * sends a share of an agent's eligible calls (read-only text features, never
 * a decision about a command, patch or approval) to a candidate model.
 */
/** Part 3 feature 175: how an OpenAI-compatible server is asked for JSON (llm.ts SCHEMA_MODES). */
const SchemaModeSchema = z.enum(['auto', 'json_schema', 'json_object', 'prompt']);

/**
 * Part 3 feature 176: llm.routing.cost. Off by default (today's behaviour).
 * When on, an easy, read-only text feature (a summary, an explanation, a
 * draft: model-routing.ts COST_EASY_FEATURES, whatever `features` says) goes
 * to `cheap` (or llm.ops_model) first; a parse failure, an empty answer, a
 * provider error or a confidence below min_confidence falls back to the
 * agent's own model. A command, a patch, a tool call, a second opinion, a
 * confidence score or a schedule never goes to the cheap model.
 */
const LlmCostRoutingSchema = z
  .object({
    enabled: z.boolean().default(false),
    cheap: ModelSpecSchema.optional(),
    /** Narrow it to these schema names; names outside COST_EASY_FEATURES are ignored. */
    features: z.array(z.string().min(1).max(64)).max(20).optional(),
    /** An answer carrying a numeric `confidence` below this falls back. */
    min_confidence: z.number().min(0).max(1).default(0.5),
  })
  .strict();

/**
 * Part 3 feature 177: llm.ops_model, the slot for an ops-tuned small model the
 * operator downloads and serves (docs/OPS-MODEL.md). It is an
 * openai_compatible endpoint: https, or http only to this machine; its key,
 * when it needs one, comes from the .env variable api_key_env names.
 */
const OpsModelSchema = z
  .object({
    base_url: ModelUrlSchema,
    model: z.string().min(1).max(200),
    api_key_env: z.string().refine(isEnvName, 'must be an environment variable name such as MY_LLM_KEY').optional(),
    api_key: z.string().default(''),
    schema_mode: SchemaModeSchema.optional(),
  })
  .strict();

const LlmRoutingSchema = z
  .object({
    sensitive: z.enum(['off', 'prefer_local', 'local_only']).default('off'),
    cost: LlmCostRoutingSchema.optional(),
    ab: z
      .array(
        z
          .object({
            agent: z.enum(['supervisor', 'monitor', 'analyzer', 'investigate', 'reviewer', 'default']),
            candidate: ModelSpecSchema,
            percent: z.number().min(0).max(50),
            /** Narrow it further to these schema names; they must still be eligible. */
            features: z.array(z.string().min(1).max(64)).max(20).optional(),
          })
          .strict(),
      )
      .max(10)
      .default([]),
  })
  .strict();

/**
 * Part 2 feature 113: llm.budget. Estimated USD per calendar month; at
 * warn_at one alert; at the cap, the local model (on_cap "local", from
 * `local` or the ollama block) or no model calls at all ("stop").
 */
const LlmBudgetSchema = z
  .object({
    monthly_usd: z.number().positive('must be greater than 0').max(1_000_000),
    warn_at: z.number().gt(0).max(1).default(0.8),
    on_cap: z.enum(['local', 'stop']).default('stop'),
    /** "ollama:<model>" or "lmstudio:<model>": the model used once the cap is reached. */
    local: ModelSpecSchema.refine((value) => {
      const parsed = parseModelSpec(value);
      return parsed !== undefined && (parsed.provider === 'ollama' || parsed.provider === 'lmstudio');
    }, 'must be "ollama:<model>" or "lmstudio:<model>"').optional(),
    /** USD per million tokens by exact model name, overriding the built-in estimates. */
    prices: z.record(z.string().min(1).max(200), z.number().nonnegative().max(10_000)).optional(),
  })
  .strict();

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

/**
 * Slack ids: one prefix letter, then uppercase letters and digits. Slack says
 * not to rely on a fixed length (ids grew from 9 to 11 characters), so 9-15 in
 * all is accepted. Users are U (or W in Enterprise Grid), conversations C
 * (public), G (private) or D (direct message), workspaces T. Built from string
 * pieces: escape sequences do not survive saving in this repo.
 */
const SLACK_ID_TAIL = '[A-Z0-9]{8,14}';
const SLACK_USER_ID = new RegExp('^[UW]' + SLACK_ID_TAIL + '$');
const SLACK_CHANNEL_ID = new RegExp('^[CGD]' + SLACK_ID_TAIL + '$');
const SLACK_TEAM_ID = new RegExp('^T' + SLACK_ID_TAIL + '$');
const SLACK_BOT_TOKEN = new RegExp('^xoxb-[A-Za-z0-9-]+$');
const SLACK_APP_TOKEN = new RegExp('^xapp-[A-Za-z0-9-]+$');

export function isSlackUserId(value: string): boolean {
  return SLACK_USER_ID.test(value);
}
export function isSlackChannelId(value: string): boolean {
  return SLACK_CHANNEL_ID.test(value);
}
export function isSlackTeamId(value: string): boolean {
  return SLACK_TEAM_ID.test(value);
}
/** A bot token's shape: xoxb- and token characters only (no spaces, quotes or newlines). */
export function isSlackBotToken(value: string): boolean {
  return SLACK_BOT_TOKEN.test(value);
}
/** An app-level token's shape (Socket Mode): xapp- and token characters only. */
export function isSlackAppToken(value: string): boolean {
  return SLACK_APP_TOKEN.test(value);
}

/**
 * The Slack interface. Off by default, and when on, an operator-owned
 * allow-list decides who may command, like telegram.allowed_chat_ids: the
 * Month 5 guide's version let anyone in the workspace run and approve commands,
 * and wrote the tokens in plain text into a file Vigyl does not read. Tokens
 * belong in .env (SLACK_BOT_TOKEN, SLACK_APP_TOKEN); nothing here is required
 * while enabled is false.
 */
export const SlackConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    bot_token: z.string().default(''),
    app_token: z.string().default(''),
    /** Slack member ids allowed to command. Nobody else is answered. */
    allowed_user_ids: z.array(z.string()).default([]),
    /** When non-empty, commands are accepted only in these conversations. */
    allowed_channel_ids: z.array(z.string()).default([]),
    /** The workspace id; when set, events from any other workspace are ignored. */
    team_id: z.string().default(''),
    trigger_prefix: z.string().min(1, 'must not be empty').max(32).default('!vigyl'),
    /** Optional conversation for self-heal and health notices. */
    notify_channel_id: z.string().default(''),
  })
  .strict()
  .superRefine((slack, ctx) => {
    if (!slack.enabled) return;
    const problem = (field: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    };
    if (!isSlackBotToken(slack.bot_token)) {
      problem(
        'bot_token',
        slack.bot_token === ''
          ? 'required when slack is enabled — the Bot User OAuth Token, xoxb-…'
          : 'must be a bot token starting with xoxb-',
      );
    }
    if (!isSlackAppToken(slack.app_token)) {
      problem(
        'app_token',
        slack.app_token === ''
          ? 'required when slack is enabled — an app-level token with connections:write, xapp-…'
          : 'must be an app-level token starting with xapp-',
      );
    }
    if (slack.allowed_user_ids.length === 0) {
      problem(
        'allowed_user_ids',
        'slack is enabled but nobody is allowed to use it — add your Slack member id (U…), or set enabled to false',
      );
    }
    for (const id of slack.allowed_user_ids) {
      if (!isSlackUserId(id)) problem('allowed_user_ids', `"${id}" is not a Slack member id (U… or W…)`);
    }
    for (const id of slack.allowed_channel_ids) {
      if (!isSlackChannelId(id)) problem('allowed_channel_ids', `"${id}" is not a Slack channel id (C…, G… or D…)`);
    }
    if (slack.team_id !== '' && !isSlackTeamId(slack.team_id)) {
      problem('team_id', `"${slack.team_id}" is not a Slack workspace id (T…)`);
    }
    if (slack.notify_channel_id !== '' && !isSlackChannelId(slack.notify_channel_id)) {
      problem('notify_channel_id', `"${slack.notify_channel_id}" is not a Slack channel id (C…, G… or D…)`);
    }
  });

export type SlackConfig = z.infer<typeof SlackConfigSchema>;

/** A Discord snowflake id (users, channels, servers, applications). */
const DISCORD_SNOWFLAKE = new RegExp('^[0-9]{15,21}$');
/** A Microsoft Entra (AAD) object id or tenant id: a GUID. */
const AAD_GUID = new RegExp('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$');

/**
 * Chat channels (Month 14). A channel without a biometric check (Discord,
 * Teams, Slack) may approve only write-risk requests; destructive ones go to
 * the Vigyl app. chat_destructive_approval lifts that for chat, as an
 * explicit Enterprise policy. Off by default.
 */
export const ChannelsConfigSchema = z
  .object({
    chat_destructive_approval: z.boolean().default(false),
  })
  .strict();

/**
 * Discord (Month 14). Off by default. The bot token is a secret and lives in
 * .env as DISCORD_BOT_TOKEN only; a copy in the config file is refused.
 */
export const DiscordConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Filled from DISCORD_BOT_TOKEN; never from the file. */
    bot_token: z.string().default(''),
    application_id: z.string().default(''),
    /** Register /vigyl in this server only (instant). '' registers it globally. */
    guild_id: z.string().default(''),
    allowed_user_ids: z.array(z.string()).default([]),
    /** When non-empty, commands are accepted only in these channels. */
    allowed_channel_ids: z.array(z.string()).default([]),
  })
  .strict()
  .superRefine((discord, ctx) => {
    if (!discord.enabled) return;
    const problem = (field: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    };
    if (discord.bot_token === '') problem('bot_token', 'required when discord is enabled: put DISCORD_BOT_TOKEN in .env');
    if (!DISCORD_SNOWFLAKE.test(discord.application_id)) problem('application_id', 'must be the Discord application id (digits)');
    if (discord.guild_id !== '' && !DISCORD_SNOWFLAKE.test(discord.guild_id)) problem('guild_id', 'must be a Discord server id (digits)');
    if (discord.allowed_user_ids.length === 0) {
      problem('allowed_user_ids', 'discord is enabled but nobody is allowed to use it: add your Discord user id, or set enabled to false');
    }
    for (const id of discord.allowed_user_ids) {
      if (!DISCORD_SNOWFLAKE.test(id)) problem('allowed_user_ids', '"' + id + '" is not a Discord user id (digits)');
    }
    for (const id of discord.allowed_channel_ids) {
      if (!DISCORD_SNOWFLAKE.test(id)) problem('allowed_channel_ids', '"' + id + '" is not a Discord channel id (digits)');
    }
  });

export type DiscordConfig = z.infer<typeof DiscordConfigSchema>;

/**
 * Microsoft Teams (Month 14). Off by default; a route on the webhook
 * listener (POST /teams/messages), so webhooks.enabled must be on too, behind
 * a public HTTPS URL. MICROSOFT_APP_ID and MICROSOFT_APP_PASSWORD live in
 * .env only; copies in the config file are refused.
 */
export const TeamsConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Filled from MICROSOFT_APP_ID; never from the file. */
    app_id: z.string().default(''),
    /** Filled from MICROSOFT_APP_PASSWORD; never from the file. */
    app_password: z.string().default(''),
    /** The Entra tenant to accept; '' accepts any (a multi-tenant bot). */
    tenant_id: z.string().default(''),
    allowed_aad_object_ids: z.array(z.string()).default([]),
  })
  .strict()
  .superRefine((teams, ctx) => {
    if (!teams.enabled) return;
    const problem = (field: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    };
    if (teams.app_id === '') problem('app_id', 'required when teams is enabled: put MICROSOFT_APP_ID in .env');
    if (teams.app_password === '') problem('app_password', 'required when teams is enabled: put MICROSOFT_APP_PASSWORD in .env');
    if (teams.tenant_id !== '' && !AAD_GUID.test(teams.tenant_id)) problem('tenant_id', 'must be an Entra tenant id (a GUID)');
    if (teams.allowed_aad_object_ids.length === 0) {
      problem('allowed_aad_object_ids', 'teams is enabled but nobody is allowed to use it: add your Entra object id, or set enabled to false');
    }
    for (const id of teams.allowed_aad_object_ids) {
      if (!AAD_GUID.test(id)) problem('allowed_aad_object_ids', '"' + id + '" is not an Entra object id (a GUID)');
    }
  });

export type TeamsConfig = z.infer<typeof TeamsConfigSchema>;

/** An absolute path, as the analyze section requires: relative ones would depend on the cwd. */
const AbsolutePathSchema = z
  .string()
  .min(1, 'must not be empty')
  .refine((value) => path.isAbsolute(value), 'must be an absolute path');

/**
 * Log analysis (Month 7). `paths` widens what a REMOTE /analyze may read
 * beyond the workspace root (files or directories, resolved with realpath when
 * used); the local `vigyl analyze` reads any file its user can. The watcher is
 * off by default and only this file turns it on: no remote command changes it.
 */
export const AnalyzeConfigSchema = z
  .object({
    paths: z.array(AbsolutePathSchema).default([]),
    watch: z
      .object({
        enabled: z.boolean().default(false),
        files: z
          .array(
            z
              .object({
                path: AbsolutePathSchema,
                name: z.string().min(1, 'needs a name').max(64),
                level: z.enum(['error', 'warning']).default('error'),
              })
              .strict(),
          )
          .default([]),
        max_alerts_per_minute: z.number().int().min(1).max(60).default(3),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type AnalyzeConfig = z.infer<typeof AnalyzeConfigSchema>;

/**
 * Root-cause investigation (Month 13). Only read tools and the fixed command
 * list ever run (read-only.ts); these settings bound how much and how long.
 * change_sources are the deploy and commit list calls the change correlator
 * makes (empty: GitHub recent_commits only). A source naming a write tool is
 * refused at run time, not here, so the refusal lands in the audit log.
 */
export const InvestigateConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    max_hypotheses: z.number().int().min(1).max(5).default(5),
    max_checks_per_hypothesis: z.number().int().min(1).max(5).default(3),
    max_parallel_checks: z.number().int().min(1).max(4).default(4),
    check_timeout_seconds: z.number().int().min(2).max(120).default(20),
    total_timeout_seconds: z.number().int().min(10).max(600).default(120),
    window_minutes: z.number().int().min(5).max(1440).default(30),
    /** Run the log analyzer on the incident's service (one more model call). */
    analyze_logs: z.boolean().default(true),
    change_sources: z
      .array(
        z
          .object({
            tool: z.string().min(1).max(128),
            args: z.record(z.string(), z.unknown()).default({}),
            kind: z.enum(['deploy', 'commit', 'config', 'scale']).optional(),
          })
          .strict(),
      )
      .max(20)
      .default([]),
  })
  .strict();

export type InvestigateConfig = z.infer<typeof InvestigateConfigSchema>;

/**
 * PagerDuty escalation (Month 7). Off by default. The routing key is a secret
 * and comes only from PAGERDUTY_ROUTING_KEY in .env: a routing_key in the
 * config file is refused, so it never sits in vigyl.config.json. The events
 * host is fixed in pagerduty-escalation.ts and is deliberately not a setting.
 */
export const EscalationConfigSchema = z
  .object({
    pagerduty: z
      .object({
        enabled: z.boolean().default(false),
        max_per_hour: z.number().int().min(1).max(60).default(10),
        routing_key: z.string().default(''),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type EscalationConfig = z.infer<typeof EscalationConfigSchema>;

/**
 * Anomaly detection on the health monitor's readings (Month 10), under
 * monitor.anomaly. Off by default. See anomaly.ts for how a reading is judged.
 */
export const AnomalyConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Readings kept per metric. */
    window_samples: z.number().int().min(10).max(1000).default(100),
    /** Readings needed before anything is judged. */
    min_samples: z.number().int().min(5).max(1000).default(20),
    warn_sigma: z.number().min(1).max(20).default(3),
    critical_sigma: z.number().min(1).max(20).default(4),
    /** High readings in a row before an alert. */
    consecutive: z.number().int().min(1).max(20).default(2),
    /** Quiet time per metric after an anomaly alert. */
    cooldown_minutes: z.number().int().min(1).max(1440).default(30),
  })
  .strict()
  .refine((anomaly) => anomaly.critical_sigma >= anomaly.warn_sigma, {
    error: 'critical_sigma must be at least warn_sigma',
    path: ['critical_sigma'],
  })
  .refine((anomaly) => anomaly.min_samples <= anomaly.window_samples, {
    error: 'min_samples must not exceed window_samples',
    path: ['min_samples'],
  });

export type AnomalyConfig = z.infer<typeof AnomalyConfigSchema>;

/**
 * The audit log (Month 10): <workspace>/.vigyl/audit. Always on; month files
 * older than retention_days are deleted when the daemon starts.
 */
export const AuditConfigSchema = z
  .object({
    retention_days: z.number().int().min(1).max(3650).default(365),
  })
  .strict();

export type AuditConfig = z.infer<typeof AuditConfigSchema>;

/**
 * Month 16: session recordings (recordings.ts). Off by default: a recording
 * holds every byte of command output, redacted before it is written.
 */
export const RecordingsConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    retention_days: z.number().int().min(1).max(3650).default(30),
    max_mb: z.number().int().min(1).max(100_000).default(500),
    /** Also record dashboard terminal sessions (one .cast per browser session). */
    terminal: z.boolean().default(true),
  })
  .strict();

export type RecordingsConfig = z.infer<typeof RecordingsConfigSchema>;

/**
 * Month 16: team analytics (analytics.ts). minutes_per_heal is the operator's
 * own assumption for "estimated time saved"; 0 (the default) hides it.
 */
export const AnalyticsConfigSchema = z
  .object({
    minutes_per_heal: z.number().min(0).max(1440).default(0),
  })
  .strict();

export type AnalyticsConfig = z.infer<typeof AnalyticsConfigSchema>;

/** A Kubernetes DNS label: lowercase letters, digits and hyphens, 1-63, no hyphen at either end. */
const K8S_LABEL = new RegExp('^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$');

/**
 * Kubernetes self-heal playbooks (Month 11, feature 10). `/k8s heal` works
 * whenever the Kubernetes MCP server is connected; this section only turns on
 * the monitor hook, which reads pods in `namespaces` on the health interval
 * and asks a person before starting a playbook. Off by default.
 */
export const KubernetesConfigSchema = z
  .object({
    playbooks: z
      .object({
        enabled: z.boolean().default(false),
        namespaces: z
          .array(z.string().regex(K8S_LABEL, 'must be a Kubernetes namespace name'))
          .max(20, 'at most 20 namespaces')
          .default([]),
        /** How much the OOMKilled playbook proposes to raise a memory limit. */
        memory_increase_percent: z.number().int().min(1).max(100).default(25),
      })
      .strict()
      .refine((p) => !p.enabled || p.namespaces.length > 0, {
        error: 'needs at least one namespace when enabled',
        path: ['namespaces'],
      })
      .prefault({}),
  })
  .strict();

export type KubernetesConfig = z.infer<typeof KubernetesConfigSchema>;

/** "owner/repo", "github:owner/repo" or "gitlab:group/project": 2-20 path segments of letters, digits, . _ -. */
function isCiHealRepoEntry(value: string): boolean {
  let rest = value.trim();
  for (const prefix of ['github:', 'gitlab:']) if (rest.toLowerCase().startsWith(prefix)) rest = rest.slice(prefix.length);
  const parts = rest.split('/');
  if (parts.length < 2 || parts.length > 20) return false;
  return parts.every((part) => part !== '' && part !== '.' && part !== '..' && part.length <= 100 &&
    [...part].every((c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '.' || c === '_' || c === '-'));
}

/**
 * CI failure self-heal (Month 12, ci-heal.ts). Off by default; only the config
 * file turns it on. A repository must be in `repos` before Vigyl reads its
 * logs or proposes anything, every retry and pull request is approved by a
 * person, each commit is healed once, and at most max_open_prs Vigyl pull
 * requests may be open per repository.
 */
export const CiHealConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    repos: z
      .array(z.string().min(1).max(300).refine(isCiHealRepoEntry, { error: 'must be owner/repo, github:owner/repo or gitlab:group/project' }))
      .default([]),
    max_open_prs: z.number().int().min(1).max(20).default(3),
  })
  .strict();

export type CiHealConfig = z.infer<typeof CiHealConfigSchema>;

/**
 * Runbooks (Month 13): <workspace>/.vigyl/runbooks/*.md. `suggest` lets an
 * alert whose text matches a runbook's triggers offer a Run button; a person
 * still presses it, and every write step still asks.
 */
export const RunbooksConfigSchema = z
  .object({
    suggest: z.boolean().default(true),
  })
  .strict();

/**
 * Schedules and workflows (Month 16): .vigyl/schedules.json and
 * .vigyl/workflows/*.json. Neither can ever run anything destructive; these
 * settings only change timing. `timezone` is the default zone for a schedule
 * whose text names none ('' means this machine's zone). A run missed while
 * the daemon was down runs once on start if it is at most grace_minutes old.
 */
export const SchedulesConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    timezone: z.string().max(64).default(''),
    grace_minutes: z.number().int().min(0).max(1440).default(10),
    tick_seconds: z.number().int().min(5).max(300).default(30),
  })
  .strict();

export const WorkflowsConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** One alert-triggered run per workflow per this many seconds. */
    alert_cooldown_seconds: z.number().int().min(0).max(86400).default(300),
  })
  .strict();

/**
 * Triage (Month 13): SEV1-SEV4 for every alert, from the catalog's tier and
 * blast radius, the alert level, repeats and the time of day. Working hours
 * are local time; outside them a SEV3 is marked as able to wait.
 */
export const TriageConfigSchema = z
  .object({
    work_hours_start: z.number().int().min(0).max(23).default(8),
    work_hours_end: z.number().int().min(1).max(24).default(20),
    weekends_off: z.boolean().default(true),
  })
  .strict()
  .refine((t) => t.work_hours_end > t.work_hours_start, {
    message: 'work_hours_end must be after work_hours_start',
    path: ['work_hours_end'],
  });

/**
 * Incidents (Month 13): <workspace>/.vigyl/incidents. The two status-update
 * URLs let anyone who holds them post to that channel, so, like the PagerDuty
 * routing key, they come only from .env (VIGYL_STATUS_SLACK_WEBHOOK_URL,
 * VIGYL_STATUS_WEBHOOK_URL); a copy in the config file is refused.
 */
export const IncidentsConfigSchema = z
  .object({
    default_severity: z.enum(['SEV1', 'SEV2', 'SEV3', 'SEV4']).default('SEV3'),
    /** How far before an incident's start the timeline looks for commands, alerts and messages. */
    timeline_lead_minutes: z.number().int().min(0).max(1440).default(30),
    memory: z
      .object({
        /** Off by default: with it off, search is BM25 on this machine and nothing is sent anywhere. */
        embeddings: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
    status_updates: z
      .object({
        slack_webhook_url: z
          .string()
          .default('')
          .refine((url) => url === '' || url.startsWith('https://hooks.slack.com/'), {
            error: 'must be a Slack incoming webhook (https://hooks.slack.com/...)',
          }),
        webhook_url: z
          .string()
          .default('')
          .refine((url) => url === '' || url.startsWith('https://'), { error: 'must be an https:// URL' }),
        /** The "next update within" promise in the Investigating and Identified drafts. */
        next_update_minutes: z.number().int().min(5).max(1440).default(30),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type IncidentsConfig = z.infer<typeof IncidentsConfigSchema>;

/**
 * The generated status page (Month 13): `vigyl status-page build`. Only the
 * services listed here appear on it, under their public names; an incident
 * whose service is not listed is left off. Hosting at status.vigyl.dev comes
 * with the billing server.
 */
export const StatusPageConfigSchema = z
  .object({
    title: z
      .string()
      .min(1)
      .max(80)
      .refine((value) => isPrintableText(value), { error: 'must be printable text' })
      .default('Service status'),
    history_days: z.number().int().min(7).max(365).default(90),
    services: z
      .array(
        z
          .object({
            /** The public name shown on the page. */
            name: z
              .string()
              .min(1)
              .max(64)
              .refine((value) => isPrintableText(value), { error: 'must be printable text' }),
            /** Incident service names that count for it (never shown). Empty: the public name itself. */
            incident_services: z.array(z.string().min(1).max(64)).default([]),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

export type StatusPageConfig = z.infer<typeof StatusPageConfigSchema>;

/** Printable text only: no control characters, line separators or lone surrogates. */
function isPrintableText(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff)) {
      return false;
    }
  }
  return true;
}

/**
 * Deploy watch (Month 11, feature 9): after a deploy, watch health for
 * `minutes` and propose a rollback (never run one) when the error rate reaches
 * `ratio` times the pre-deploy baseline or a healthy probe fails twice. Off by
 * default. `error_rate` is optional: a Prometheus or Datadog query, read
 * through that MCP server.
 */
export const DeployWatchConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    minutes: z.number().int().min(1).max(60).default(5),
    ratio: z.number().min(1.5).max(100).default(3),
    interval_seconds: z.number().int().min(5).max(300).default(30),
    error_rate: z
      .object({
        source: z.enum(['prometheus', 'datadog']),
        query: z.string().min(1).max(500).refine(isPrintableText, 'must be printable text'),
      })
      .strict()
      .optional(),
  })
  .strict();

export type DeployWatchConfig = z.infer<typeof DeployWatchConfigSchema>;

const E164_NUMBER = new RegExp('^[+][1-9][0-9]{7,14}$');

/**
 * WhatsApp (Month 14, whatsapp.ts). Off by default; a route on the webhook
 * listener, so webhooks.enabled must be on too, behind a public HTTPS URL.
 * WHATSAPP_TOKEN, WHATSAPP_APP_SECRET and WHATSAPP_VERIFY_TOKEN live in .env
 * only; copies in the config file are refused. alert_template is an approved
 * template with one body parameter, used for alerts outside Meta's 24-hour
 * customer-service window ('' sends none there).
 */
export const WhatsappConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    phone_number_id: z.string().default(''),
    allowed_numbers: z.array(z.string()).default([]),
    alert_template: z.string().default(''),
    alert_template_language: z.string().default('en'),
    max_alerts_per_hour: z.number().int().min(0).max(100).default(10),
    /** Filled from WHATSAPP_TOKEN; never from the file. */
    token: z.string().default(''),
    /** Filled from WHATSAPP_APP_SECRET; never from the file. */
    app_secret: z.string().default(''),
    /** Filled from WHATSAPP_VERIFY_TOKEN; never from the file. */
    verify_token: z.string().default(''),
  })
  .strict()
  .superRefine((whatsapp, ctx) => {
    const problem = (field: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    };
    if (whatsapp.alert_template !== '' && !new RegExp('^[a-z0-9_]{1,512}$').test(whatsapp.alert_template)) {
      problem('alert_template', 'must be a template name: lower-case letters, digits and _');
    }
    if (!new RegExp('^[a-z]{2,3}([_-][A-Za-z0-9]{2,8})?$').test(whatsapp.alert_template_language)) {
      problem('alert_template_language', 'must be a language code such as en or en_US');
    }
    if (!whatsapp.enabled) return;
    if (!new RegExp('^[0-9]{5,32}$').test(whatsapp.phone_number_id)) {
      problem('phone_number_id', 'required when whatsapp is enabled: the numeric phone number id from Meta (not the phone number)');
    }
    if (whatsapp.allowed_numbers.length === 0) {
      problem('allowed_numbers', 'whatsapp is enabled but nobody is allowed to use it: add your number as +<country><number>, or set enabled to false');
    }
    for (const number of whatsapp.allowed_numbers) {
      if (!E164_NUMBER.test(number)) problem('allowed_numbers', '"' + number + '" is not an E.164 number (+ and 8 to 15 digits, no spaces)');
    }
    if (whatsapp.token === '') problem('token', 'required when whatsapp is enabled: put WHATSAPP_TOKEN in .env');
    if (whatsapp.app_secret === '') problem('app_secret', 'required when whatsapp is enabled: put WHATSAPP_APP_SECRET in .env');
    if (whatsapp.verify_token.length < 16) {
      problem('verify_token', 'required when whatsapp is enabled: put WHATSAPP_VERIFY_TOKEN (16 characters or more) in .env');
    }
  });

export type WhatsappConfig = z.infer<typeof WhatsappConfigSchema>;

/**
 * Email-to-command (Month 14, email-intake.ts). Off by default; a route on
 * the webhook listener. VIGYL_EMAIL_TOKEN (and MAILGUN_SIGNING_KEY for
 * Mailgun) live in .env only. An allowed mail opens an incident; with
 * run_requests on, its subject also runs as a read-only investigation. Email
 * never runs a write.
 */
export const EmailIntakeConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    provider: z.enum(['generic', 'mailgun', 'sendgrid']).default('generic'),
    /** Addresses, or "@example.com" for a whole domain. */
    allowed_senders: z.array(z.string()).default([]),
    run_requests: z.boolean().default(false),
    /** Filled from VIGYL_EMAIL_TOKEN; never from the file. */
    token: z.string().default(''),
    /** Filled from MAILGUN_SIGNING_KEY; never from the file. */
    mailgun_signing_key: z.string().default(''),
  })
  .strict()
  .superRefine((email, ctx) => {
    if (!email.enabled) return;
    const problem = (field: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    };
    if (email.allowed_senders.length === 0) {
      problem('allowed_senders', 'email_intake is enabled but no sender is allowed: add an address or @domain, or set enabled to false');
    }
    for (const sender of email.allowed_senders) {
      const value = sender.trim().toLowerCase();
      const ok = value.startsWith('@') ? isEmailDomain(value.slice(1)) : isEmailAddress(value);
      if (!ok) problem('allowed_senders', '"' + sender + '" is not an email address or @domain');
    }
    if (!new RegExp('^[A-Za-z0-9_-]{16,256}$').test(email.token)) {
      problem('token', 'required when email_intake is enabled: put VIGYL_EMAIL_TOKEN in .env (16 or more letters, digits, - or _)');
    }
    if (email.provider === 'mailgun' && email.mailgun_signing_key === '') {
      problem('mailgun_signing_key', 'provider mailgun needs MAILGUN_SIGNING_KEY in .env');
    }
  });

export type EmailIntakeConfig = z.infer<typeof EmailIntakeConfigSchema>;

/**
 * One Datadog metric for the app's metrics widget (Month 7). The name and
 * unit are shown on the phone as written here; the query goes to Datadog's
 * metric query API through the Datadog MCP server, never to the model.
 */
export const MetricQuerySchema = z
  .object({
    name: z.string().min(1, 'needs a name').max(32).refine(isPrintableText, 'must be printable text'),
    query: z.string().min(1, 'needs a Datadog query').max(500).refine(isPrintableText, 'must be printable text'),
    unit: z.string().max(8).refine(isPrintableText, 'must be printable text').default(''),
    warn: z.number().optional(),
    critical: z.number().optional(),
    lower_is_worse: z.boolean().default(false),
  })
  .strict()
  .refine(
    (q) =>
      q.warn === undefined ||
      q.critical === undefined ||
      (q.lower_is_worse ? q.warn >= q.critical : q.warn <= q.critical),
    { error: 'warn must come before critical (below it, or above it with lower_is_worse)' },
  );

export type MetricQuery = z.infer<typeof MetricQuerySchema>;

export const DEFAULT_METRIC_QUERIES: readonly MetricQuery[] = [
  { name: 'CPU', query: 'avg:system.cpu.user{*}', unit: '%', warn: 80, critical: 95, lower_is_worse: false },
  // Datadog reports pct_usable as a fraction from 0 to 1; scale it so the % unit and thresholds hold.
  { name: 'Memory', query: 'avg:system.mem.pct_usable{*} * 100', unit: '%', warn: 20, critical: 10, lower_is_worse: true },
  { name: 'Load', query: 'avg:system.load.1{*}', unit: '', warn: 4, critical: 8, lower_is_worse: false },
];

/**
 * The app's metrics widget (Month 7). Used only when a Datadog MCP server is
 * in mcp_servers; one snapshot is shared by every device for cache_seconds.
 */
export const MetricsConfigSchema = z
  .object({
    datadog: z
      .object({
        enabled: z.boolean().default(true),
        cache_seconds: z.number().int().min(10).max(3600).default(60),
        queries: z
          .array(MetricQuerySchema)
          .min(1, 'needs at least one query')
          .max(8, 'at most 8 queries')
          .refine((list) => new Set(list.map((q) => q.name)).size === list.length, 'query names must be unique')
          .default(() => DEFAULT_METRIC_QUERIES.map((q) => ({ ...q }))),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type MetricsConfig = z.infer<typeof MetricsConfigSchema>;

/**
 * Where the dashboard sends someone to sign in with SAML. https, or plain
 * http only to 127.0.0.1 (a test IdP on this machine). No credentials in it.
 */
export function isSamlEntryPoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') return false;
  if (url.protocol === 'https:') return url.hostname !== '';
  return url.protocol === 'http:' && url.hostname === '127.0.0.1';
}

const DOMAIN_LABEL = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
const EMAIL_DOMAIN = new RegExp('^' + DOMAIN_LABEL + '([.]' + DOMAIN_LABEL + ')+$');

/** A domain as it appears after the @ of an email address: two labels or more, lower case. */
export function isEmailDomain(value: string): boolean {
  return value.length <= 253 && EMAIL_DOMAIN.test(value);
}

const EMAIL_LOCAL_PART = new RegExp("^[a-z0-9._%+'-]{1,64}$");

/**
 * A lower-case email address the way saml.ts normalizes a signed-in one: one
 * @, a plain local part (no leading, trailing or double dot), a real domain.
 */
export function isEmailAddress(value: string): boolean {
  if (value.length > 254) return false;
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, at);
  if (!EMAIL_LOCAL_PART.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return isEmailDomain(value.slice(at + 1));
}

const AbsoluteFileSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => path.isAbsolute(value), 'must be an absolute path (vigyl saml configure writes one)');

/**
 * SAML sign-in for the local dashboard (Month 8). Enterprise licences only,
 * off by default. The IdP is described either by its metadata XML
 * (metadata_file) or by entry_point + issuer + cert_file; the files are read
 * when the daemon starts. Nothing here is a secret: the IdP certificate is
 * public, and there is no SP private key (requests are unsigned).
 */
export const SamlConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    idp: z
      .object({
        entry_point: z
          .string()
          .refine(isSamlEntryPoint, 'must be an https URL (plain http only for a test IdP on 127.0.0.1)')
          .optional(),
        issuer: z.string().trim().min(1).max(1024).optional(),
        cert_file: AbsoluteFileSchema.optional(),
        metadata_file: AbsoluteFileSchema.optional(),
      })
      .strict()
      .prefault({}),
    allowed_email_domains: z
      .array(z.string().trim().toLowerCase().refine(isEmailDomain, 'must be a domain such as example.com'))
      .default([]),
    /**
     * SAML users who may open the dashboard's Team usage page (/team). The
     * token login (the machine owner) always may; nobody else does.
     */
    admin_emails: z
      .array(z.string().trim().toLowerCase().refine(isEmailAddress, 'must be an email address such as alice@example.com'))
      .max(100)
      .default([]),
    /**
     * true: a visit without a session goes straight to the IdP. The token
     * login (`vigyl dashboard`, for whoever can read this machine's .vigyl
     * directory) still works; see docs/SAML.md.
     */
    required: z.boolean().default(false),
    session_hours: z.number().int().min(1).max(24).default(8),
  })
  .strict()
  .superRefine((saml, ctx) => {
    const idp = saml.idp;
    const direct = idp.entry_point !== undefined || idp.issuer !== undefined || idp.cert_file !== undefined;
    if (idp.metadata_file !== undefined && direct) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['idp'],
        message: 'use either metadata_file or entry_point + issuer + cert_file, not both',
      });
    }
    if (!saml.enabled) return;
    if (idp.metadata_file === undefined) {
      for (const key of ['entry_point', 'issuer', 'cert_file'] as const) {
        if (idp[key] === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['idp', key],
            message: 'required while saml is enabled (or give idp.metadata_file instead)',
          });
        }
      }
    }
    if (saml.allowed_email_domains.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowed_email_domains'],
        message: 'name at least one email domain while saml is enabled',
      });
    }
    // An admin who could never sign in is a typo, not a setting.
    saml.admin_emails.forEach((email, index) => {
      const domain = email.slice(email.indexOf('@') + 1);
      if (saml.allowed_email_domains.length > 0 && !saml.allowed_email_domains.includes(domain)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['admin_emails', index],
          message: 'its domain ' + domain + ' is not in allowed_email_domains, so it could never sign in',
        });
      }
    });
  });

export type SamlConfig = z.infer<typeof SamlConfigSchema>;

// Object prefaults are parsed so that omitted sections still receive every field default.
export const VigylConfigSchema = z
  .object({
    workspace_root: WorkspaceRootSchema,

    /**
     * Optional since the app became the main interface: an empty bot_token
     * means Telegram is off (no bot is built, nothing polls). `enabled`
     * defaults to "a token is set", so a config with a token behaves exactly
     * as before; enabled: false turns a configured bot off without deleting
     * the token. Read it through telegramEnabled(), never the fields directly.
     */
    telegram: z
      .object({
        enabled: z.boolean().optional(),
        bot_token: z.string().default(''),
        allowed_chat_ids: z.array(ChatIdSchema).default([]),
      })
      .strict()
      .superRefine((telegram, ctx) => {
        if (telegram.enabled === true && telegram.bot_token === '') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['bot_token'],
            message: 'required when telegram is enabled — get one from @BotFather, or leave it empty to turn Telegram off',
          });
        }
      })
      .prefault({}),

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

    /** Bring-your-own and local models (Month 16, docs/MODELS.md). */
    ollama: z
      .object({
        base_url: ModelUrlSchema.default(DEFAULT_OLLAMA_URL),
        model: z.string().min(1).default(DEFAULT_OLLAMA_MODEL),
      })
      .strict()
      .optional(),

    lmstudio: z
      .object({
        base_url: ModelUrlSchema.default(DEFAULT_LMSTUDIO_URL),
        model: z.string().min(1).optional(),
      })
      .strict()
      .optional(),

    /** The key is GEMINI_API_KEY in .env only; one in the config file is refused. */
    gemini: z
      .object({
        api_key: z.string().default(''),
        model: z.string().min(1).default(DEFAULT_GEMINI_MODEL),
        base_url: ModelUrlSchema.default(DEFAULT_GEMINI_URL),
      })
      .strict()
      .optional(),

    /** Any OpenAI-compatible server; its key comes from the .env variable api_key_env names. */
    openai_compatible: z
      .object({
        base_url: ModelUrlSchema,
        model: z.string().min(1),
        api_key_env: z.string().refine(isEnvName, 'must be an environment variable name such as MY_LLM_KEY').optional(),
        api_key: z.string().default(''),
        /** Part 3 feature 175: auto (default), json_schema, json_object or prompt. */
        schema_mode: SchemaModeSchema.optional(),
      })
      .strict()
      .optional(),

    llm: z
      .object({
        /** Refuse every provider that is not on this machine, at load and at call time. */
        offline: z.boolean().default(false),
        /** Part 2 feature 113: an estimated monthly spend cap (llm-budget.ts). */
        budget: LlmBudgetSchema.optional(),
        /** Part 3 feature 154: mark the stable system prompt for Anthropic prompt caching. */
        prompt_cache: z.boolean().default(true),
        /** Per-agent "provider:model"; an agent left out uses `provider` and its block. */
        agents: z
          .object({
            supervisor: ModelChainSchema.optional(),
            monitor: ModelChainSchema.optional(),
            analyzer: ModelChainSchema.optional(),
            investigate: ModelChainSchema.optional(),
            /** Part 2, feature 66: the second-opinion pass; the supervisor's model when unset. */
            reviewer: ModelChainSchema.optional(),
          })
          .strict()
          .optional(),
        /** Part 3 feature 148: sensitivity routing and A/B (model-routing.ts); 176: cost routing. */
        routing: LlmRoutingSchema.optional(),
        /** Part 3 feature 177: an ops-tuned small model the operator serves (docs/OPS-MODEL.md). */
        ops_model: OpsModelSchema.optional(),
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

    /**
     * The hosted relay (Month 10): the daemon dials OUT to it so a phone can
     * reach this machine from any network. Off by default. wss:// only (plain
     * ws:// only to 127.0.0.1). Frames through it are end-to-end encrypted
     * (e2e.ts); it needs a paid licence, which the billing server checks
     * before issuing the relay credential.
     */
    relay: z
      .object({
        enabled: z.boolean().default(false),
        url: z
          .string()
          .default('')
          .refine((value) => value === '' || isRelayUrl(value), {
            message: 'must be a wss:// origin, e.g. wss://relay.vigyl.dev (plain ws:// only to 127.0.0.1)',
          }),
      })
      .strict()
      .refine((relay) => !relay.enabled || relay.url !== '', {
        message: 'relay.url is required when relay.enabled is true',
        path: ['url'],
      })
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
     * The local dashboard (Month 5). Always bound to 127.0.0.1; the host is
     * deliberately not a setting. Remote use is an SSH tunnel.
     *
     * `terminal` (Month 6) lets the dashboard RUN commands, so it is off until
     * the operator turns it on: an upgrade must not quietly add a new way to
     * run commands. History and output pages need nothing extra.
     */
    dashboard: z
      .object({
        enabled: z.boolean().default(true),
        port: z.number().int().min(1024).max(65535).default(8473),
        terminal: z.boolean().default(false),
      })
      .strict()
      .prefault({}),

    slack: SlackConfigSchema.prefault({}),

    /** Month 14. Optional: a config built by hand (tests, embedders) may lack these. */
    channels: ChannelsConfigSchema.optional(),

    discord: DiscordConfigSchema.optional(),

    teams: TeamsConfigSchema.optional(),

    /** Month 14. Optional: a config built by hand (tests, embedders) may lack these. */

    /**
     * Incoming webhooks (Month 6): POST /webhook/<id> lets Zapier, n8n or Make
     * run a request. Off by default, a listener of its own (the dashboard stays
     * 127.0.0.1-only), and the host is a setting because a cloud caller needs
     * an address it can reach. Webhooks themselves live in
     * .vigyl/webhooks.json, managed with `vigyl webhook`.
     */
    webhooks: z
      .object({
        enabled: z.boolean().default(false),
        host: z.string().min(1).default('127.0.0.1'),
        port: z.number().int().min(1).max(65535).default(8474),
      })
      .strict()
      .prefault({}),

    /**
     * The public REST API (Month 9): /v1/commands, /v1/status, /v1/metrics for
     * CI pipelines and scripts, with API keys from `vigyl api-key create`
     * (stored hashed in .vigyl/api-keys.json). Off by default, its own
     * listener on 8475 (8474 is the webhooks'), loopback unless set otherwise:
     * expose it through a TLS reverse proxy, never as plain HTTP.
     */
    api: z
      .object({
        enabled: z.boolean().default(false),
        host: z.string().min(1).default('127.0.0.1'),
        port: z.number().int().min(1).max(65535).default(8475),
        /** Accepted requests per key per minute. */
        requests_per_minute: z.number().int().min(1).max(10_000).default(60),
      })
      .strict()
      .prefault({}),

    /**
     * Part 3, features 129-130: the A2A endpoint (POST /a2a) and agent card
     * (/.well-known/agent-card.json) on the API listener. Off by default and
     * needs api.enabled too. public_url is what the card advertises (https,
     * through your TLS proxy); without it no card is served. Optional: a
     * config built in code needs no block.
     */
    a2a: z
      .object({
        enabled: z.boolean().default(false),
        public_url: z.string().url().refine((value) => value.startsWith('https://'), 'a2a.public_url must be https').optional(),
        name: z.string().min(1).max(64).optional(),
        description: z.string().min(1).max(500).optional(),
      })
      .strict()
      .optional(),

    /**
     * Part 3, feature 133: /handoff. repo is where incident hand-offs open an
     * issue (owner/name); a CI hand-off uses its own repo. labels are the ones
     * /handoff --label may use, the first being the default. time_limit_minutes
     * is the delegation contract's: Vigyl stops watching for the PR after it.
     */
    handoff: z
      .object({
        repo: z.string().regex(new RegExp('^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$')).optional(),
        labels: z.array(z.string().regex(new RegExp('^[A-Za-z0-9][A-Za-z0-9 ._-]{0,49}$'))).min(1).max(10).default(['claude-code', 'codex', 'copilot']),
        time_limit_minutes: z.number().int().min(1).max(7 * 24 * 60).default(24 * 60),
        cost_cap_usd: z.number().min(0).max(10_000).optional(),
      })
      .strict()
      .optional(),

    /**
     * Part 3 feature 179: agent purchases. Off by default; every purchase
     * needs the app's approval and there is no threshold (purchases-config.ts).
     */
    purchases: PurchasesConfigSchema.optional(),

    analyze: AnalyzeConfigSchema.prefault({}),

    // Optional (not prefault): configs built in code predate it; readers use the schema defaults when absent.
    investigate: InvestigateConfigSchema.optional(),

    escalation: EscalationConfigSchema.prefault({}),

    // Optional rather than prefaulted: hand-built configs (tests, embedders) need not name it; readers use the defaults.
    ci_heal: CiHealConfigSchema.optional(),

    metrics: MetricsConfigSchema.prefault({}),

    saml: SamlConfigSchema.prefault({}),

    // Optional rather than defaulted, so a config built by hand (embedders,
    // tests) needs no new block; the daemon uses these defaults when absent.
    runbooks: RunbooksConfigSchema.optional(),

    triage: TriageConfigSchema.optional(),

    // Month 16. Optional like runbooks: the daemon uses the schema defaults when absent.
    schedules: SchedulesConfigSchema.optional(),

    workflows: WorkflowsConfigSchema.optional(),

    mcp_servers: z
      .array(
        z
          .object({
            name: z.string().min(1, 'needs a name'),
            // Empty only for a remote server (url below): exactly one of the two is given.
            command: z.string().default(''),
            args: z.array(z.string()).default([]),
            // Part 3 feature 124: a remote server over Streamable HTTP. https,
            // or http on loopback only (mcp-remote.ts checkRemoteUrl).
            url: z
              .string()
              .superRefine((value, ctx) => {
                const checked = checkRemoteUrl(value);
                if (!checked.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: checked.error });
              })
              .optional(),
            // OAuth 2.1 for a remote server; tokens are stored by `vigyl mcp login`, never here.
            oauth: z
              .object({
                client_id: z.string().min(1).optional(),
                client_metadata_url: z
                  .string()
                  .refine((value) => value.startsWith('https://'), { error: 'client_metadata_url must be an https URL' })
                  .optional(),
                scopes: z.array(z.string().min(1)).default([]),
                redirect_port: z.number().int().min(1024).max(65535).default(8477),
              })
              .strict()
              .optional(),
            // Values may reference the daemon's own environment as ${VAR};
            // credentials are passed to the child this way rather than on the
            // command line, where they would appear in a process listing.
            // Month 15: or ${vault:<provider>:<ref>}, checked strictly here so
            // an unknown provider stops startup (vault-refs.ts).
            env: z
              .record(
                z.string(),
                z.string().superRefine((value, ctx) => {
                  const problem = vaultRefError(value);
                  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
                }),
              )
              .default({}),
            // Month 9: a third-party plugin, written here by `vigyl plugin
            // install`. Every tool of a plugin needs approval, whatever it
            // declares, except the ones named in trust_tools (the operator's
            // own risk). A plugin is installed disabled.
            plugin: z.boolean().default(false),
            enabled: z.boolean().default(true),
            trust_tools: z.array(z.string().min(1)).default([]),
            // Part 2 feature 103: the plugin's approved permission manifest,
            // written by `vigyl plugin install` / `approve`. A plugin without
            // one is not started.
            permissions: PluginPermissionsSchema.optional(),
            // Part 3 feature 135: send agent:<name> (and a delegation token after
            // a human approval) in each tools/call _meta. Off by default.
            agent_identity: z.boolean().default(false),
            // Part 3 feature 192: where this server processes what it is sent (governance.residency).
            region: z.string().regex(new RegExp('^[a-z0-9][a-z0-9-]{0,39}$'), 'a region name: lowercase letters, digits and -').optional(),
          })
          .strict()
          .refine((server) => (server.url === undefined) !== (server.command.trim() === ''), {
            error: 'give either a command (a local server) or a url (a remote server), not both',
            path: ['command'],
          })
          .refine((server) => server.url !== undefined || server.oauth === undefined, {
            error: 'oauth applies only to a remote server (url)',
            path: ['oauth'],
          })
          .refine((server) => server.plugin || server.url !== undefined || server.trust_tools.length === 0, {
            error: 'trust_tools applies only to a plugin (plugin: true) or a remote server (url)',
            path: ['trust_tools'],
          })
          .refine((server) => server.plugin || server.permissions === undefined, {
            error: 'permissions applies only to a plugin (plugin: true)',
            path: ['permissions'],
          }),
      )
      .default([]),

    // Part 3 feature 125: which roles may use which MCP server. Optional: off when absent.
    mcp_access: McpAccessConfigSchema.optional(),

    // Part 3 feature 128: the local MCP gateway. Optional: off when absent.
    mcp_gateway: McpGatewayConfigSchema.optional(),

    self_heal: z
      .object({
        enabled: z.boolean().default(true),
        max_retries: z.number().int().min(0, 'must not be negative').default(3),
        context_lines: z.number().int().positive('must be greater than 0').default(80),
        /** Part 3 feature 155: test each patch in docker or a copy before it is written (safe-config.ts). */
        sandbox: SandboxConfigSchema.optional(),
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
        anomaly: AnomalyConfigSchema.prefault({}),
      })
      .strict()
      .prefault({}),

    audit: AuditConfigSchema.prefault({}),

    /** Month 16: optional, read with defaults (recordings off, time saved hidden). */
    recordings: RecordingsConfigSchema.optional(),
    analytics: AnalyticsConfigSchema.optional(),

    /** Part 3 features 141, 142, 147: OTLP export (off), trace records (on), red-team runs (off). */
    telemetry: TelemetryConfigSchema.optional(),
    traces: TracesConfigSchema.optional(),
    red_team: RedTeamConfigSchema.optional(),

    /** Month 11: optional, so a config written by hand keeps working; read with defaults. */
    kubernetes: KubernetesConfigSchema.optional(),

    deploy_watch: DeployWatchConfigSchema.optional(),

    /** Month 14: WhatsApp and email intake, routes on the webhook listener. Optional, read with defaults. */
    whatsapp: WhatsappConfigSchema.optional(),

    email_intake: EmailIntakeConfigSchema.optional(),

    incidents: IncidentsConfigSchema.prefault({}),
    status_page: StatusPageConfigSchema.prefault({}),

    /** Part 2 (features 61, 62, 66): optional, read with defaults (all on). */
    memory: z
      .object({
        enabled: z.boolean().default(true),
        /** Learn facts from successful commands and fixes; /remember works either way. */
        learn: z.boolean().default(true),
        /**
         * Part 3 feature 149: memory scoped per team. A member sees and changes
         * their team's memory only; a caller in no team gets a private scope.
         * Left out: one server-wide scope, as before.
         */
        teams: z
          .array(
            z
              .object({
                id: z.string().regex(new RegExp('^[a-z0-9][a-z0-9_-]{0,39}$'), 'lower-case letters, digits, - and _ (up to 40)'),
                /** Owner ids: a Telegram chat id, "app:<device id>", "slack:<user id>". */
                members: z.array(z.string().min(1).max(200)).max(500),
                /** Incidents for these services also go into this team's episodic memory. */
                services: z.array(z.string().min(1).max(200)).max(200).optional(),
              })
              .strict(),
          )
          .max(50)
          .refine((teams) => new Set(teams.map((team) => team.id)).size === teams.length, 'team ids must be unique')
          .optional(),
      })
      .strict()
      .optional(),
    /** Part 3 feature 150: compact long output before it reaches a model. Optional, read with defaults (on). */
    context: z
      .object({
        compaction: z.boolean().default(true),
      })
      .strict()
      .optional(),
    /** Part 3 feature 151: knowledge ingestion. Tokens are read from .env by the names given here. */
    knowledge: z
      .object({
        /** Use ingested knowledge in answers (vigyl knowledge ask, investigate). */
        enabled: z.boolean().default(true),
        notion_token_env: z.string().refine(isEnvName, 'must be an environment variable name').default('NOTION_TOKEN'),
        confluence: z
          .object({
            /** https://your-site.atlassian.net/wiki */
            base_url: z.string().url().refine((value) => value.startsWith('https://'), 'must be https'),
            email_env: z.string().refine(isEnvName, 'must be an environment variable name').default('CONFLUENCE_EMAIL'),
            token_env: z.string().refine(isEnvName, 'must be an environment variable name').default('CONFLUENCE_TOKEN'),
          })
          .strict()
          .optional(),
        google_token_env: z.string().refine(isEnvName, 'must be an environment variable name').default('GOOGLE_DRIVE_TOKEN'),
      })
      .strict()
      .optional(),
    approval_learning: z
      .object({
        enabled: z.boolean().default(true),
        /** Consistent decisions before one suggestion. */
        suggest_after: z.number().int().min(2).max(100).default(5),
      })
      .strict()
      .optional(),
    second_opinion: z
      .object({
        /** Review every destructive action before it is put to a person. It can block, never approve. */
        enabled: z.boolean().default(true),
        timeout_seconds: z.number().int().min(1).max(300).default(30),
      })
      .strict()
      .optional(),

    /** Month 15: optional, read with defaults (all off). */
    secrets_gate: SecretsGateConfigSchema.optional(),
    cert_watch: CertWatchConfigSchema.optional(),
    backup_verify: BackupVerifyConfigSchema.optional(),
    /** Part 2: built-in health (uptime + health history, log search units, forecasts). Optional, read with defaults. */
    builtin_health: BuiltinHealthConfigSchema.optional(),
    /** Part 2 feature 84: masking personal data in tool results, alerts and prompts (on by default). */
    data_mask: DataMaskConfigSchema.optional(),
    /** Part 3 features 191-193: the reasoning trail (on), data residency and the approved-model list (both off). */
    governance: GovernanceConfigSchema.optional(),
    /** Part 3 feature 159: the guard's optional topic list (guard.ts). */
    guard: GuardConfigSchema.optional(),
    /** Part 3 feature 160: per-task caps (task-limits.ts); defaults apply when absent. */
    limits: LimitsConfigSchema.optional(),

    /** Part 2 (91-96): optional, read with defaults. */
    two_person: TwoPersonConfigSchema.optional(),
    /** Part 3 feature 139: approvals that need a TOTP code or a second approver (docs/STEP-UP.md). */
    step_up: StepUpConfigSchema.optional(),
    /** Part 3 feature 138: issuer keys (raw Ed25519, base64url) whose passports this server accepts besides its own. */
    passports: z
      .object({ trusted_issuers: z.array(z.string().regex(new RegExp('^[A-Za-z0-9_-]{43}$'), 'a raw Ed25519 public key, base64url')).max(20).default([]) })
      .strict()
      .optional(),
    handover: HandoverConfigSchema.optional(),
    impact: ImpactConfigSchema.optional(),
    slo: SloConfigSchema.optional(),
    /** Part 3 (168-173): autonomy levels' limits, earned trust, investigators, predictions, change risk; game days. Optional, read with defaults. */
    autonomy: AutonomyConfigSchema.optional(),
    gameday: GameDayConfigSchema.optional(),

    /** Part 2, features 85-90: previews, deploy freezes, canary, dependency upgrades. Optional, read with defaults. */
    dev_workflow: DevWorkflowConfigSchema.optional(),

    /** Part 3 features 184 and 187: the LLM app receiver (off) and model rollouts. Read with defaults. */
    llm_apps: LlmAppsConfigSchema.optional(),
    model_rollout: ModelRolloutConfigSchema.optional(),

    /** Part 3 (161-167): images, panels, the inbox, and the off-by-default computer-use and browser agents. Read with defaults. */
    images: ImagesConfigSchema.optional(),
    panels: PanelsConfigSchema.optional(),
    inbox: InboxConfigSchema.optional(),
    computer_use: ComputerUseConfigSchema.optional(),
    browser_agent: BrowserAgentConfigSchema.optional(),

    /** Part 2 (97-101): optional, read with defaults; login watch, bans and drift checks are off. */
    login_watch: LoginWatchConfigSchema.optional(),
    auto_ban: AutoBanConfigSchema.optional(),
    drift: DriftConfigSchema.optional(),
    safe_mode: SafeModeConfigSchema.optional(),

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
    const uses: Array<{ where: string; provider: Provider; model?: string }> = [{ where: 'provider', provider: config.provider }];
    for (const agent of LLM_AGENTS) {
      for (const spec of modelChainSpecs(config.llm?.agents?.[agent])) {
        const parsed = parseModelSpec(spec);
        if (parsed !== undefined) uses.push({ where: 'llm.agents.' + agent, ...parsed });
      }
    }
    for (const entry of config.llm?.routing?.ab ?? []) {
      const parsed = parseModelSpec(entry.candidate);
      if (parsed !== undefined) uses.push({ where: 'llm.routing.ab', ...parsed });
    }
    const cost = config.llm?.routing?.cost;
    if (cost?.cheap !== undefined) {
      const parsed = parseModelSpec(cost.cheap);
      if (parsed !== undefined) uses.push({ where: 'llm.routing.cost', ...parsed });
    }
    if (cost?.enabled === true && cost.cheap === undefined && config.llm?.ops_model === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['llm', 'routing', 'cost', 'cheap'],
        message: 'required when cost routing is on: a "provider:model" for the easy tasks, or set llm.ops_model',
      });
    }
    const ops = config.llm?.ops_model;
    if (ops !== undefined && ops.api_key_env !== undefined && ops.api_key === '') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['llm', 'ops_model', 'api_key_env'], message: ops.api_key_env + ' is not set in .env' });
    }
    if (ops !== undefined && config.llm?.offline === true && !isLoopbackUrl(ops.base_url)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['llm', 'offline'],
        message: 'llm.ops_model is not on this machine; offline mode allows only a 127.0.0.1, localhost or [::1] base_url',
      });
    }
    const reported = new Set<string>();
    for (const use of uses) {
      const settings = settingsFor(config, use.provider, use.model);
      if ('message' in settings) {
        const key = settings.path.join('.');
        if (reported.has(key)) continue;
        reported.add(key);
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: settings.path,
          message: use.where === 'provider' ? settings.message : settings.message + ' (' + use.where + ' uses it)',
        });
      } else if (config.llm?.offline === true && !offlineAllowed(settings)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['llm', 'offline'],
          message: use.where + ' uses ' + use.provider + ', which is not on this machine; offline mode allows only ' +
            'ollama, lmstudio or openai_compatible with a 127.0.0.1, localhost or [::1] base_url',
        });
      }
    }
  });

export type VigylConfig = z.infer<typeof VigylConfigSchema>;

/** One model's settings, flattened for the Supervisor and the other agents. */
export interface LlmSettings {
  provider: Provider;
  api_key: string;
  model: string;
  /** Ollama, LM Studio, Gemini and OpenAI-compatible servers. */
  base_url?: string;
  /** The .env variable the key came from (openai_compatible), for error messages. */
  api_key_env?: string;
  /** llm.offline: the provider refuses any URL that is not on this machine. */
  offline?: boolean;
  /** Part 3 feature 175: openai_compatible only; absent means auto. */
  schema_mode?: 'auto' | 'json_schema' | 'json_object' | 'prompt';
}

/** The parts of the config resolveLlm reads; a structural type so the schema can use it too. */
export interface LlmConfigView {
  provider: Provider;
  openai?: { api_key: string; model: string } | undefined;
  anthropic?: { api_key: string; model: string } | undefined;
  ollama?: { base_url: string; model: string } | undefined;
  lmstudio?: { base_url: string; model?: string | undefined } | undefined;
  gemini?: { api_key: string; model: string; base_url: string } | undefined;
  openai_compatible?: { base_url: string; model: string; api_key_env?: string | undefined; api_key: string;
    schema_mode?: 'auto' | 'json_schema' | 'json_object' | 'prompt' | undefined } | undefined;
  llm?: { offline: boolean; agents?: Partial<Record<LlmAgent, string | readonly string[] | undefined>> | undefined;
    budget?: { on_cap: 'local' | 'stop'; local?: string | undefined } | undefined } | undefined;
}

interface LlmProblem {
  path: string[];
  message: string;
}

/** True when offline mode lets these settings run: a local provider whose URL is this machine. */
export function offlineAllowed(settings: LlmSettings): boolean {
  return LOCAL_PROVIDERS.includes(settings.provider) && settings.base_url !== undefined && isLoopbackUrl(settings.base_url);
}

function settingsFor(config: LlmConfigView, provider: Provider, model: string | undefined): LlmSettings | LlmProblem {
  // Present only when on, so settings built before Month 16 compare equal.
  const offline = config.llm?.offline === true ? { offline: true } : {};
  switch (provider) {
    case 'openai':
    case 'anthropic': {
      const block = config[provider];
      if (block === undefined) return { path: [provider, 'api_key'], message: `required — provider is "${provider}"` };
      return { provider, api_key: block.api_key, model: model ?? block.model, ...offline };
    }
    case 'ollama': {
      const block = config.ollama ?? { base_url: DEFAULT_OLLAMA_URL, model: DEFAULT_OLLAMA_MODEL };
      return { provider, api_key: '', model: model ?? block.model, base_url: block.base_url, ...offline };
    }
    case 'lmstudio': {
      const chosen = model ?? config.lmstudio?.model;
      if (chosen === undefined) {
        return { path: ['lmstudio', 'model'], message: 'required — the model loaded in LM Studio (or use "lmstudio:<model>")' };
      }
      return { provider, api_key: '', model: chosen, base_url: config.lmstudio?.base_url ?? DEFAULT_LMSTUDIO_URL, ...offline };
    }
    case 'gemini': {
      const block = config.gemini;
      if (block === undefined || block.api_key === '') {
        return { path: ['gemini', 'api_key'], message: 'required — set GEMINI_API_KEY in .env' };
      }
      return { provider, api_key: block.api_key, model: model ?? block.model, base_url: block.base_url, ...offline };
    }
    case 'openai_compatible': {
      const block = config.openai_compatible;
      if (block === undefined) {
        return { path: ['openai_compatible', 'base_url'], message: 'required — openai_compatible needs a base_url and a model' };
      }
      if (block.api_key_env !== undefined && block.api_key === '') {
        return { path: ['openai_compatible', 'api_key_env'], message: block.api_key_env + ' is not set in .env' };
      }
      return {
        provider,
        api_key: block.api_key,
        model: model ?? block.model,
        base_url: block.base_url,
        ...(block.api_key_env === undefined ? {} : { api_key_env: block.api_key_env }),
        ...(block.schema_mode === undefined ? {} : { schema_mode: block.schema_mode }),
        ...offline,
      };
    }
  }
}

/** The ops_model block as config.ts parses it. */
export interface OpsModelBlock {
  base_url: string;
  model: string;
  api_key_env?: string | undefined;
  api_key: string;
  schema_mode?: 'auto' | 'json_schema' | 'json_object' | 'prompt' | undefined;
}

/**
 * Part 3 feature 177: llm.ops_model as openai_compatible settings, or
 * undefined when it is not set. Throws ConfigError when offline mode is on
 * and it is not on this machine (a hand-built config; the schema refuses it).
 */
export function resolveOpsModel(config: { llm?: { offline?: boolean; ops_model?: OpsModelBlock | undefined } | undefined }): LlmSettings | undefined {
  const block = config.llm?.ops_model;
  if (block === undefined) return undefined;
  const settings: LlmSettings = {
    provider: 'openai_compatible',
    api_key: block.api_key,
    model: block.model,
    base_url: block.base_url,
    ...(block.api_key_env === undefined ? {} : { api_key_env: block.api_key_env }),
    ...(block.schema_mode === undefined ? {} : { schema_mode: block.schema_mode }),
    ...(config.llm?.offline === true ? { offline: true } : {}),
  };
  if (settings.offline === true && !offlineAllowed(settings)) {
    throw new ConfigError('Offline mode (llm.offline) refuses llm.ops_model: it is not on this machine.');
  }
  return settings;
}

/**
 * The model an agent uses: llm.agents.<agent> when set, otherwise `provider`
 * and its block. Without an agent, the default. Throws ConfigError for a
 * config the schema would have refused (a hand-built one, in tests).
 */
export function resolveLlm(config: LlmConfigView, agent?: LlmAgent): LlmSettings {
  // Part 3 feature 148: a list's first entry is the agent's primary model.
  const spec = agent === undefined ? undefined : modelChainSpecs(config.llm?.agents?.[agent])[0];
  const parsed = spec === undefined ? undefined : parseModelSpec(spec);
  if (spec !== undefined && parsed === undefined) {
    throw new ConfigError('llm.agents.' + String(agent) + ' must be "provider:model".');
  }
  const provider = parsed?.provider ?? config.provider;
  const settings = settingsFor(config, provider, parsed?.model);
  if ('message' in settings) {
    if (provider === 'openai' || provider === 'anthropic') {
      throw new ConfigError(`No ${provider} block configured for provider "${provider}".`);
    }
    throw new ConfigError(settings.path.join('.') + ': ' + settings.message);
  }
  if (settings.offline === true && !offlineAllowed(settings)) {
    throw new ConfigError(
      'Offline mode (llm.offline) refuses ' + provider + (agent === undefined ? '' : ' for ' + agent) +
        ': it is not on this machine.',
    );
  }
  return settings;
}

/**
 * Part 3 feature 148: settings for one "provider:model" spec, resolved like
 * llm.agents entries (the provider's block fills in what the spec leaves out).
 * Throws ConfigError when the spec or its block is unusable.
 */
export function resolveModelSpec(config: LlmConfigView, spec: string): LlmSettings {
  const parsed = parseModelSpec(spec);
  if (parsed === undefined) throw new ConfigError('"' + spec + '" must be "provider:model".');
  const settings = settingsFor(config, parsed.provider, parsed.model);
  if ('message' in settings) throw new ConfigError(settings.path.join('.') + ': ' + settings.message);
  if (settings.offline === true && !offlineAllowed(settings)) {
    throw new ConfigError('Offline mode (llm.offline) refuses ' + parsed.provider + ': it is not on this machine.');
  }
  return settings;
}

/**
 * Part 2 feature 113: the local model llm.budget switches to at its cap:
 * llm.budget.local, else the ollama block when one is configured. Undefined
 * when on_cap is "stop" or no local model is configured.
 */
export function resolveBudgetFallback(config: LlmConfigView): LlmSettings | undefined {
  const budget = config.llm?.budget;
  if (budget === undefined || budget.on_cap !== 'local') return undefined;
  const parsed = budget.local === undefined ? undefined : parseModelSpec(budget.local);
  const provider = parsed?.provider ?? (config.ollama !== undefined ? 'ollama' : undefined);
  if (provider !== 'ollama' && provider !== 'lmstudio') return undefined;
  const settings = settingsFor(config, provider, parsed?.model);
  return 'message' in settings ? undefined : settings;
}

/** Every agent's model, for `vigyl doctor` and `vigyl status`. */
export function resolveAllLlms(config: LlmConfigView): Array<{ agent: LlmAgent; settings: LlmSettings; explicit: boolean }> {
  return LLM_AGENTS.map((agent) => ({
    agent,
    settings: resolveLlm(config, agent),
    explicit: config.llm?.agents?.[agent] !== undefined,
  }));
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
  'dashboard.terminal': 'VIGYL_DASHBOARD_TERMINAL',
  'webhooks.enabled': 'VIGYL_WEBHOOKS_ENABLED',
  'webhooks.port': 'VIGYL_WEBHOOKS_PORT',
  'slack.bot_token': 'SLACK_BOT_TOKEN',
  'slack.app_token': 'SLACK_APP_TOKEN',
  'slack.allowed_user_ids': 'VIGYL_SLACK_ALLOWED_USER_IDS',
  'slack.allowed_channel_ids': 'VIGYL_SLACK_ALLOWED_CHANNEL_IDS',
  'slack.team_id': 'VIGYL_SLACK_TEAM_ID',
  'discord.bot_token': 'DISCORD_BOT_TOKEN',
  'teams.app_id': 'MICROSOFT_APP_ID',
  'teams.app_password': 'MICROSOFT_APP_PASSWORD',
  'escalation.pagerduty.routing_key': 'PAGERDUTY_ROUTING_KEY',
  'whatsapp.token': 'WHATSAPP_TOKEN',
  'whatsapp.app_secret': 'WHATSAPP_APP_SECRET',
  'whatsapp.verify_token': 'WHATSAPP_VERIFY_TOKEN',
  'email_intake.token': 'VIGYL_EMAIL_TOKEN',
  'email_intake.mailgun_signing_key': 'MAILGUN_SIGNING_KEY',
  'incidents.status_updates.slack_webhook_url': 'VIGYL_STATUS_SLACK_WEBHOOK_URL',
  'incidents.status_updates.webhook_url': 'VIGYL_STATUS_WEBHOOK_URL',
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
  const slack = isRecord(base['slack']) ? { ...base['slack'] } : {};
  const webhooks = isRecord(base['webhooks']) ? { ...base['webhooks'] } : {};
  const discord = isRecord(base['discord']) ? { ...base['discord'] } : {};
  const teams = isRecord(base['teams']) ? { ...base['teams'] } : {};

  // Chat bot credentials (Month 14) are .env-only, like the PagerDuty key.
  for (const [section, field, envName] of [
    [discord, 'bot_token', 'DISCORD_BOT_TOKEN'],
    [teams, 'app_id', 'MICROSOFT_APP_ID'],
    [teams, 'app_password', 'MICROSOFT_APP_PASSWORD'],
  ] as const) {
    if (field in section) {
      throw new ConfigError(
        (section === discord ? 'discord.' : 'teams.') + field + ' must not be in ' + CONFIG_FILENAME + '. ' +
          'Remove it and put the value in .env as ' + envName + '.',
      );
    }
    const value = process.env[envName];
    if (value !== undefined && value.trim() !== '') section[field] = value.trim();
  }
  const escalation = isRecord(base['escalation']) ? { ...base['escalation'] } : {};
  const pagerduty = isRecord(escalation['pagerduty']) ? { ...escalation['pagerduty'] } : {};

  // The routing key lets anyone who holds it page the on-call person, so it
  // lives in .env only. A copy in the config file is refused, not ignored.
  if ('routing_key' in pagerduty) {
    throw new ConfigError(
      'escalation.pagerduty.routing_key must not be in ' + CONFIG_FILENAME + '. ' +
        'Remove it and put the key in .env as PAGERDUTY_ROUTING_KEY.',
    );
  }

  // Status-update URLs post to a channel for whoever holds them: .env only.
  const incidents = isRecord(base['incidents']) ? { ...base['incidents'] } : {};
  const statusUpdates = isRecord(incidents['status_updates']) ? { ...incidents['status_updates'] } : {};
  for (const [key, envName] of [
    ['slack_webhook_url', 'VIGYL_STATUS_SLACK_WEBHOOK_URL'],
    ['webhook_url', 'VIGYL_STATUS_WEBHOOK_URL'],
  ] as const) {
    if (key in statusUpdates) {
      throw new ConfigError(
        'incidents.status_updates.' + key + ' must not be in ' + CONFIG_FILENAME + '. ' +
          'Remove it and put the URL in .env as ' + envName + '.',
      );
    }
    const value = process.env[envName];
    if (value !== undefined && value.trim() !== '') statusUpdates[key] = value.trim();
  }
  if (Object.keys(statusUpdates).length > 0) {
    incidents['status_updates'] = statusUpdates;
    merged['incidents'] = incidents;
  }

  // Part 3 feature 179: the Stripe key that pays approved purchases is .env-only.
  if (isRecord(base['purchases']) && isRecord(base['purchases']['stripe']) && 'secret_key' in base['purchases']['stripe']) {
    throw new ConfigError(
      'purchases.stripe.secret_key must not be in ' + CONFIG_FILENAME + '. ' +
        'Remove it and put the key in .env as ' + PURCHASES_STRIPE_KEY_ENV + '.',
    );
  }
  const purchaseKey = process.env[PURCHASES_STRIPE_KEY_ENV];
  if (purchaseKey !== undefined && purchaseKey.trim() !== '' && isRecord(base['purchases']) && isRecord(base['purchases']['stripe'])) {
    merged['purchases'] = { ...base['purchases'], stripe: { ...base['purchases']['stripe'], secret_key: purchaseKey.trim() } };
  }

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
    const active = merged['provider'];
    if (active === 'anthropic') anthropic['model'] = model;
    else if (typeof active === 'string' && active !== 'openai' && (PROVIDERS as readonly string[]).includes(active)) {
      merged[active] = { ...(isRecord(merged[active]) ? merged[active] : {}), model };
    } else openai['model'] = model;
  }
  applyModelEnv(merged);
  applyTelemetryEnv(merged);
  applyLlmAppsEnv(merged);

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

  // true/1 and false/0 only; anything else is kept as text so the schema
  // reports it instead of a typo silently meaning "off".
  const dashboardTerminal = process.env['VIGYL_DASHBOARD_TERMINAL'];
  if (dashboardTerminal !== undefined && dashboardTerminal !== '') {
    const value = dashboardTerminal.trim().toLowerCase();
    dashboard['terminal'] = value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : dashboardTerminal;
  }

  // Same rule as VIGYL_DASHBOARD_TERMINAL: a typo is reported, never read as off.
  const webhooksEnabled = process.env['VIGYL_WEBHOOKS_ENABLED'];
  if (webhooksEnabled !== undefined && webhooksEnabled !== '') {
    const value = webhooksEnabled.trim().toLowerCase();
    webhooks['enabled'] = value === 'true' || value === '1' ? true : value === 'false' || value === '0' ? false : webhooksEnabled;
  }

  const webhooksPort = process.env['VIGYL_WEBHOOKS_PORT'];
  if (webhooksPort !== undefined && webhooksPort !== '') {
    webhooks['port'] = Number(webhooksPort);
  }

  // Slack tokens are secrets: they belong in .env, which reaches process.env.
  const slackBotToken = process.env['SLACK_BOT_TOKEN'];
  if (slackBotToken !== undefined && slackBotToken !== '') slack['bot_token'] = slackBotToken;

  const slackAppToken = process.env['SLACK_APP_TOKEN'];
  if (slackAppToken !== undefined && slackAppToken !== '') slack['app_token'] = slackAppToken;

  const slackUsers = process.env['VIGYL_SLACK_ALLOWED_USER_IDS'];
  if (slackUsers !== undefined && slackUsers !== '') slack['allowed_user_ids'] = splitChatIds(slackUsers);

  const slackChannels = process.env['VIGYL_SLACK_ALLOWED_CHANNEL_IDS'];
  if (slackChannels !== undefined && slackChannels !== '') {
    slack['allowed_channel_ids'] = splitChatIds(slackChannels);
  }

  const slackTeam = process.env['VIGYL_SLACK_TEAM_ID'];
  if (slackTeam !== undefined && slackTeam !== '') slack['team_id'] = slackTeam.trim();

  if (Object.keys(telegram).length > 0) merged['telegram'] = telegram;
  if (Object.keys(openai).length > 0) merged['openai'] = openai;
  if (Object.keys(anthropic).length > 0) merged['anthropic'] = anthropic;
  if (Object.keys(hitl).length > 0) merged['hitl'] = hitl;
  if (Object.keys(daemonSection).length > 0) merged['daemon'] = daemonSection;
  if (Object.keys(billing).length > 0) merged['billing'] = billing;
  if (Object.keys(dashboard).length > 0) merged['dashboard'] = dashboard;
  if (Object.keys(slack).length > 0) merged['slack'] = slack;
  if (Object.keys(webhooks).length > 0) merged['webhooks'] = webhooks;
  if (Object.keys(discord).length > 0) merged['discord'] = discord;
  if (Object.keys(teams).length > 0) merged['teams'] = teams;

  const routingKey = process.env['PAGERDUTY_ROUTING_KEY'];
  if (routingKey !== undefined && routingKey.trim() !== '') pagerduty['routing_key'] = routingKey.trim();
  if (Object.keys(pagerduty).length > 0) escalation['pagerduty'] = pagerduty;
  if (Object.keys(escalation).length > 0) merged['escalation'] = escalation;

  // WhatsApp and email-intake secrets (Month 14) are .env-only, like the PagerDuty key.
  const whatsapp = isRecord(base['whatsapp']) ? { ...base['whatsapp'] } : {};
  const emailIntake = isRecord(base['email_intake']) ? { ...base['email_intake'] } : {};
  for (const [section, sectionName, field, envName] of [
    [whatsapp, 'whatsapp', 'token', 'WHATSAPP_TOKEN'],
    [whatsapp, 'whatsapp', 'app_secret', 'WHATSAPP_APP_SECRET'],
    [whatsapp, 'whatsapp', 'verify_token', 'WHATSAPP_VERIFY_TOKEN'],
    [emailIntake, 'email_intake', 'token', 'VIGYL_EMAIL_TOKEN'],
    [emailIntake, 'email_intake', 'mailgun_signing_key', 'MAILGUN_SIGNING_KEY'],
  ] as const) {
    if (field in section) {
      throw new ConfigError(
        sectionName + '.' + field + ' must not be in ' + CONFIG_FILENAME + '. Remove it and put the value in .env as ' + envName + '.',
      );
    }
    const value = process.env[envName];
    if (value !== undefined && value.trim() !== '') section[field] = value.trim();
  }
  if (Object.keys(whatsapp).length > 0) merged['whatsapp'] = whatsapp;
  if (Object.keys(emailIntake).length > 0) merged['email_intake'] = emailIntake;

  return merged;
}

/**
 * Model keys that live in .env only (Month 16): GEMINI_API_KEY, and the
 * variable openai_compatible.api_key_env names. A key written into the config
 * file is refused, not ignored, as with the PagerDuty routing key.
 */
function applyModelEnv(merged: Record<string, unknown>): void {
  const gemini = isRecord(merged['gemini']) ? { ...merged['gemini'] } : undefined;
  if (gemini !== undefined && 'api_key' in gemini) {
    throw new ConfigError(
      'gemini.api_key must not be in ' + CONFIG_FILENAME + '. Remove it and put the key in .env as GEMINI_API_KEY.',
    );
  }
  const geminiKey = process.env['GEMINI_API_KEY'];
  if (geminiKey !== undefined && geminiKey.trim() !== '') merged['gemini'] = { ...(gemini ?? {}), api_key: geminiKey.trim() };

  if (isRecord(merged['openai_compatible'])) merged['openai_compatible'] = withEnvKey(merged['openai_compatible'], 'openai_compatible');
  // Part 3 feature 177: llm.ops_model follows the same rule.
  if (isRecord(merged['llm']) && isRecord(merged['llm']['ops_model'])) {
    merged['llm'] = { ...merged['llm'], ops_model: withEnvKey(merged['llm']['ops_model'], 'llm.ops_model') };
  }
}

/** An OpenAI-compatible block with its key read from the .env variable api_key_env names. */
function withEnvKey(block: Record<string, unknown>, where: string): Record<string, unknown> {
  const out = { ...block };
  if ('api_key' in out) {
    throw new ConfigError(
      where + '.api_key must not be in ' + CONFIG_FILENAME + '. Put the key in .env and name its variable ' +
        'in ' + where + '.api_key_env.',
    );
  }
  const name = out['api_key_env'];
  if (typeof name === 'string' && isEnvName(name)) {
    if (FOREIGN_SECRET_ENVS.includes(name)) {
      throw new ConfigError(
        where + '.api_key_env must not be ' + name + ': that variable holds the secret of another service. ' +
          'Give this server a variable of its own.',
      );
    }
    const value = process.env[name];
    if (value !== undefined && value.trim() !== '') out['api_key'] = value.trim();
  }
  return out;
}

/**
 * Part 3 feature 141: telemetry.otlp.headers names .env variables; their
 * values (a hosted collector's key) are read here, never from the config
 * file. A variable that holds another service's secret is refused, since the
 * header goes to whatever endpoint says.
 */
function applyTelemetryEnv(merged: Record<string, unknown>): void {
  if (!isRecord(merged['telemetry'])) return;
  const telemetry = { ...merged['telemetry'] };
  if (!isRecord(telemetry['otlp'])) return;
  const otlp = { ...telemetry['otlp'] };
  if ('header_values' in otlp) {
    throw new ConfigError(
      'telemetry.otlp.header_values must not be in ' + CONFIG_FILENAME + '. Name the .env variable for each header in telemetry.otlp.headers.',
    );
  }
  const values: Record<string, string> = {};
  const headers = isRecord(otlp['headers']) ? otlp['headers'] : {};
  for (const [name, envName] of Object.entries(headers)) {
    if (typeof envName !== 'string' || !isEnvName(envName) || RESERVED_TELEMETRY_HEADERS.includes(name.toLowerCase())) continue;
    if (FOREIGN_SECRET_ENVS.includes(envName)) {
      throw new ConfigError('telemetry.otlp.headers.' + name + ' must not use ' + envName + ': that variable holds the secret of another service.');
    }
    const value = process.env[envName];
    if (value !== undefined && value.trim() !== '') values[name] = value.trim();
  }
  otlp['header_values'] = values;
  telemetry['otlp'] = otlp;
  merged['telemetry'] = telemetry;
}

/**
 * Part 3 feature 184: llm_apps.key_env names the .env variable holding the
 * receiver's key; its value is read here, never from the config file, and
 * may not be another service's secret (apps on this machine send it).
 */
function applyLlmAppsEnv(merged: Record<string, unknown>): void {
  if (!isRecord(merged['llm_apps'])) return;
  const apps = { ...merged['llm_apps'] };
  if ('key_value' in apps) {
    throw new ConfigError('llm_apps.key_value must not be in ' + CONFIG_FILENAME + '. Put the key in .env and name its variable in llm_apps.key_env.');
  }
  const envName = typeof apps['key_env'] === 'string' ? apps['key_env'] : 'VIGYL_LLM_APPS_KEY';
  if (FOREIGN_SECRET_ENVS.includes(envName)) {
    throw new ConfigError('llm_apps.key_env must not be ' + envName + ': that variable holds the secret of another service.');
  }
  const value = isEnvName(envName) ? process.env[envName] : undefined;
  apps['key_value'] = value !== undefined ? value.trim() : '';
  // Feature 184 follow-up: the providers' Admin keys, from .env only.
  if (isRecord(apps['usage_apis'])) {
    const apis = { ...apps['usage_apis'] };
    for (const [provider, fallback] of [['openai', 'OPENAI_ADMIN_KEY'], ['anthropic', 'ANTHROPIC_ADMIN_KEY']] as const) {
      if (!isRecord(apis[provider])) continue;
      const block = { ...apis[provider] };
      if ('admin_key_value' in block) {
        throw new ConfigError('llm_apps.usage_apis.' + provider + '.admin_key_value must not be in ' + CONFIG_FILENAME + '. Put the Admin key in .env and name its variable in admin_key_env.');
      }
      const adminEnv = typeof block['admin_key_env'] === 'string' ? block['admin_key_env'] : fallback;
      // Never the model key Vigyl itself uses, a chat token, or the key apps send to the receiver.
      if (FOREIGN_SECRET_ENVS.includes(adminEnv) || adminEnv === envName) {
        throw new ConfigError('llm_apps.usage_apis.' + provider + '.admin_key_env must not be ' + adminEnv + ': that variable holds another secret. Use a separate Admin key variable.');
      }
      const adminValue = isEnvName(adminEnv) ? process.env[adminEnv] : undefined;
      block['admin_key_value'] = adminValue !== undefined ? adminValue.trim() : '';
      apis[provider] = block;
    }
    apps['usage_apis'] = apis;
  }
  merged['llm_apps'] = apps;
}

/**
 * Is the Telegram bot on? telegram.enabled when set, otherwise "a bot token is
 * set". Off means no bot is constructed and every Telegram sender is skipped;
 * the app, Slack, the dashboard and the API are unaffected.
 */
export function telegramEnabled(config: Pick<VigylConfig, 'telegram'>): boolean {
  const telegram = config.telegram;
  if (telegram.enabled !== undefined) return telegram.enabled && telegram.bot_token !== '';
  return telegram.bot_token !== '';
}

/** Non-fatal shape checks. Wrong-looking credentials are worth saying out loud. */
function warnOnSuspiciousValues(config: VigylConfig): void {
  // Telegram off: its chat list and token shape do not matter (run.ts says it is off, once).
  if (telegramEnabled(config) && config.telegram.allowed_chat_ids.length === 0) {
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
  if (config.escalation.pagerduty.enabled && config.escalation.pagerduty.routing_key === '') {
    logger.warn('escalation.pagerduty is enabled but PAGERDUTY_ROUTING_KEY is not set in .env; nothing will be sent.');
  }
  if (telegramEnabled(config) && !/^[0-9]+:/.test(config.telegram.bot_token)) {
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
  // Part 3 features 192-193: every provider and tool call this process makes is checked against it.
  configureGovernance(current.governance, { workspaceRoot: current.workspace_root });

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
    relay: { enabled: false, url: '' },
    dashboard: { enabled: true, port: 8473, terminal: false },
    // Tokens are not written here: SLACK_BOT_TOKEN and SLACK_APP_TOKEN go in .env.
    slack: {
      enabled: false,
      allowed_user_ids: [],
      allowed_channel_ids: [],
      team_id: '',
      trigger_prefix: '!vigyl',
      notify_channel_id: '',
    },
    webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    // The routing key is not written here: PAGERDUTY_ROUTING_KEY goes in .env.
    escalation: { pagerduty: { enabled: false, max_per_hour: 10 } },
    // Queries are left to their defaults (CPU, Memory, Load); used only with a Datadog MCP server.
    metrics: { datadog: { enabled: true, cache_seconds: 60 } },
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
