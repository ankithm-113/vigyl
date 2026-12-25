/**
 * Config for part 3 features 184 and 187: `llm_apps` (monitoring the apps
 * that call models) and `model_rollout` (gradual model or prompt rollouts).
 * Kept apart from config.ts so the modules that use these types import no
 * config loader. config.ts places them in the schema and fills
 * llm_apps.key_value from the .env variable llm_apps.key_env names.
 */
import { z } from 'zod';
import { isTelemetryEnvName } from './observability-config';

/** USD per million tokens, input and output. */
export const ModelPriceSchema = z.object({ input: z.number().min(0).max(10_000), output: z.number().min(0).max(10_000) }).strict();

/**
 * Feature 184 follow-up: one provider's organization cost API, polled
 * read-only (llm-usage-apis.ts). Off by default. The admin key comes from the
 * .env variable admin_key_env names; config.ts fills admin_key_value and
 * refuses one written in the config file.
 */
function usageApiSchema(defaultEnv: string, defaultApp: string) {
  return z
    .object({
      enabled: z.boolean().default(false),
      admin_key_env: z.string().refine(isTelemetryEnvName, 'must be an environment variable name such as ' + defaultEnv).default(defaultEnv),
      /** Filled by config.ts from .env; refused in the config file. */
      admin_key_value: z.string().default(''),
      /** The app name its daily spend is kept under, beside the OTLP apps. */
      app: z.string().min(1).max(120).default(defaultApp),
      /** Cost data is daily and late (each day appears after it ends): once an hour is plenty. */
      interval_minutes: z.number().int().min(15).max(24 * 60).default(60),
    })
    .strict()
    .prefault({});
}

export const UsageApisConfigSchema = z
  .object({
    /** GET /v1/organization/costs with an OpenAI Admin API key. */
    openai: usageApiSchema('OPENAI_ADMIN_KEY', 'openai (organization)'),
    /** GET /v1/organizations/cost_report with an Anthropic Admin API key. */
    anthropic: usageApiSchema('ANTHROPIC_ADMIN_KEY', 'anthropic (organization)'),
  })
  .strict()
  .prefault({});

export type UsageApisConfig = z.infer<typeof UsageApisConfigSchema>;

export const LlmAppsConfigSchema = z
  .object({
    /** Off by default: nothing listens until it is turned on. */
    enabled: z.boolean().default(false),
    /** The OTLP/HTTP receiver, on 127.0.0.1 only. 4319 so it does not take a local collector's 4318. */
    port: z.number().int().min(1024).max(65535).default(4319),
    /** The .env variable that holds the receiver's key; apps send it as a bearer token. */
    key_env: z.string().refine(isTelemetryEnvName, 'must be an environment variable name such as VIGYL_LLM_APPS_KEY').default('VIGYL_LLM_APPS_KEY'),
    /** Filled by config.ts from .env; refused in the config file. */
    key_value: z.string().default(''),
    /** Keep prompts and completions an app sent on its spans (masked, last 50 only, in memory). Off. */
    capture_content: z.boolean().default(false),
    max_body_kb: z.number().int().min(16).max(16_384).default(1024),
    /** Prices for models whose spans carry no cost, keyed by the model name on the span. */
    prices: z.record(z.string().min(1).max(200), ModelPriceSchema).default({}),
    /** The rolling baseline: the mean hourly spend over this many hours before the current one. */
    baseline_hours: z.number().int().min(6).max(24 * 7).default(24),
    /** A cost spike: this hour's spend is at least spike_ratio times the baseline... */
    spike_ratio: z.number().min(1.5).max(100).default(3),
    /** ...and at least this many USD (small spend never pages). */
    min_hourly_usd: z.number().min(0).max(1_000_000).default(1),
    burst: z
      .object({
        window_minutes: z.number().int().min(1).max(60).default(5),
        min_errors: z.number().int().min(1).max(100_000).default(10),
        error_ratio: z.number().min(0.01).max(1).default(0.5),
      })
      .strict()
      .prefault({}),
    /** One alert per app (and per provider for bursts) per this many minutes. */
    cooldown_minutes: z.number().int().min(1).max(24 * 60).default(30),
    /** Feature 184 follow-up: the providers' own organization cost APIs, beside OTLP. Both off by default. */
    usage_apis: UsageApisConfigSchema,
  })
  .strict();

export type LlmAppsConfig = z.infer<typeof LlmAppsConfigSchema>;

export const ModelRolloutConfigSchema = z
  .object({
    /** How long each step is watched before the next one is proposed. */
    watch_minutes: z.number().int().min(1).max(24 * 60).default(30),
    interval_seconds: z.number().int().min(10).max(3600).default(60),
    /** Regression when the new model costs this many times the old one per request... */
    max_cost_ratio: z.number().min(1).max(100).default(1.5),
    /** ...or errors this many times as often (the old rate floored at 1%)... */
    max_error_ratio: z.number().min(1).max(100).default(2),
    /** ...or its quality score (0 to 1) is lower by this much. */
    max_quality_drop: z.number().min(0).max(1).default(0.1),
    /** Below this many requests to the new model in a watch, the step is unmeasured, and says so. */
    min_requests: z.number().int().min(1).max(100_000).default(20),
  })
  .strict();

export type ModelRolloutConfig = z.infer<typeof ModelRolloutConfigSchema>;
