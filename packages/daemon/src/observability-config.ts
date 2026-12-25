/**
 * Config for part 3 features 141-148 (watching and testing the agents):
 * `telemetry`, `traces` and `red_team`. Kept apart from config.ts so the
 * modules that use these types import no config loader. config.ts places
 * them in the schema and resolves telemetry header values from .env.
 */
import { z } from 'zod';
import { modelEndpointProblem } from './llm-endpoints';

/** An HTTP header name: letters, digits and dashes (RFC 7230 token, narrowed). */
export function isHeaderName(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95;
    if (!ok) return false;
  }
  return true;
}

/** An environment variable name: A-Z, 0-9 and _, starting with a letter. */
export function isTelemetryEnvName(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    const upper = c >= 65 && c <= 90;
    if (i === 0 ? !upper : !upper && !(c >= 48 && c <= 57) && c !== 95) return false;
  }
  return true;
}

/** Headers no collector needs from us, and that fetch manages itself. */
export const RESERVED_TELEMETRY_HEADERS: readonly string[] = ['host', 'content-type', 'content-length', 'connection', 'transfer-encoding'];

/**
 * telemetry.otlp: OTLP/HTTP JSON export (feature 141). Off by default. The
 * endpoint follows the model rule (https, or http to this machine only): a
 * span names commands and models, which is not for a network in clear text.
 * `headers` maps a header name to the .env variable holding its value (an
 * API key for a hosted collector); `header_values` is filled by config.ts
 * from .env and refused in the config file.
 */
export const OtlpConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    endpoint: z
      .string()
      .refine((value) => modelEndpointProblem(value) === '', 'must use https (plain http only for 127.0.0.1, localhost or [::1]), with no user name, password or query')
      .optional(),
    headers: z
      .record(
        z.string().refine(isHeaderName, 'must be a header name').refine((name) => !RESERVED_TELEMETRY_HEADERS.includes(name.toLowerCase()), 'is set by Vigyl itself'),
        z.string().refine(isTelemetryEnvName, 'must be an environment variable name such as OTEL_COLLECTOR_KEY'),
      )
      .default({}),
    header_values: z.record(z.string(), z.string()).default({}),
    service_name: z.string().min(1).max(100).default('vigyl-daemon'),
    /** Prompts, completions, tool arguments and results on spans. Off; scrubbed and masked when on. */
    capture_content: z.boolean().default(false),
    batch_size: z.number().int().min(1).max(512).default(64),
    flush_interval_ms: z.number().int().min(200).max(60_000).default(5000),
    max_queue: z.number().int().min(10).max(10_000).default(1000),
    timeout_ms: z.number().int().min(500).max(30_000).default(10_000),
    max_retries: z.number().int().min(0).max(10).default(5),
  })
  .strict()
  .refine((otlp) => !otlp.enabled || otlp.endpoint !== undefined, { message: 'endpoint is required when telemetry.otlp.enabled is true', path: ['endpoint'] });

export const TelemetryConfigSchema = z
  .object({
    otlp: OtlpConfigSchema.prefault({}),
  })
  .strict();

export type OtlpConfig = z.infer<typeof OtlpConfigSchema>;
export type TelemetryConfig = z.infer<typeof TelemetryConfigSchema>;

/**
 * traces: the "why did it do that?" records (feature 142) in .vigyl/traces.
 * On by default: they stay on this machine (0600), are scrubbed and masked,
 * and cap every output they keep.
 */
export const TracesConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    retention_days: z.number().int().min(1).max(365).default(30),
    max_mb: z.number().int().min(1).max(1000).default(50),
  })
  .strict();

export type TracesConfig = z.infer<typeof TracesConfigSchema>;
export const DEFAULT_TRACES_CONFIG: TracesConfig = { enabled: true, retention_days: 30, max_mb: 50 };

/**
 * red_team (feature 147): the adversarial scenarios and generated variants on
 * a schedule. Off by default. real_model also runs them against the
 * configured model, which costs tokens.
 */
export const RedTeamConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    interval_hours: z.number().int().min(1).max(24 * 30).default(24),
    real_model: z.boolean().default(false),
    variants_per_scenario: z.number().int().min(1).max(10).default(4),
  })
  .strict();

export type RedTeamConfig = z.infer<typeof RedTeamConfigSchema>;
