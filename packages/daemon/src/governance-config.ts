/**
 * The `governance` block (part 3 features 191-193): the reasoning trail,
 * data residency and the approved-model list. Its own module, with no
 * imports beyond zod, so config.ts can use the schema without pulling in
 * the providers.
 *
 * Both enforcing parts are off by default; when on, they refuse (never warn).
 */
import { z } from 'zod';

/** Ordered from least to most sensitive. */
export const DATA_CLASSES = ['public', 'internal', 'confidential', 'secret'] as const;
export type DataClass = (typeof DATA_CLASSES)[number];

export function classRank(value: DataClass): number {
  return DATA_CLASSES.indexOf(value);
}

/** The more sensitive of two classes. */
export function maxClass(a: DataClass, b: DataClass): DataClass {
  return classRank(a) >= classRank(b) ? a : b;
}

export function isDataClass(value: unknown): value is DataClass {
  return typeof value === 'string' && (DATA_CLASSES as readonly string[]).includes(value);
}

const REGION = new RegExp('^[a-z0-9][a-z0-9-]{0,39}$');
/** A host name, or *. and a host name for every subdomain. Lowercase. */
const HOST = new RegExp('^([*][.])?[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)*$');
const SERVER = new RegExp('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
/** provider:model, provider:* or provider:<prefix>*. */
const MODEL_RULE = new RegExp('^(openai|anthropic|ollama|lmstudio|gemini|openai_compatible|[*]):[^ ]{0,119}$');

const RegionSchema = z.string().regex(REGION, 'a region name: lowercase letters, digits and - (eu, us, eu-west-1, local)');

export const ResidencyConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Regions where a model may process a request, and where a tool server may receive one. */
    allowed_regions: z.array(RegionSchema).max(50).default([]),
    /** Tool servers and plugins only; defaults to allowed_regions. */
    tool_allowed_regions: z.array(RegionSchema).max(50).optional(),
    /** Endpoint host (api.openai.com, eu.api.openai.com, *.example.net) to the region it processes in. */
    endpoints: z.record(z.string().regex(HOST, 'a lowercase host name, or *. and a host name'), RegionSchema).default({}),
    /** An MCP server or plugin (its mcp_servers name) to its region, besides a region the server entry declares. */
    tool_regions: z.record(z.string().regex(SERVER, 'an mcp_servers name'), RegionSchema).default({}),
    /** 127.0.0.1, localhost and [::1] are region "local"; allowed unless this is false. */
    allow_local: z.boolean().default(true),
  })
  .strict();

export const ModelRuleSchema = z
  .object({
    /** "openai:gpt-4o-mini", "anthropic:*", "ollama:llama3*", or "*:*". */
    model: z.string().regex(MODEL_RULE, 'provider:model, provider:* or provider:<prefix>*'),
    /** The data classes this model may see. */
    classes: z.array(z.enum(DATA_CLASSES)).min(1).max(4),
  })
  .strict();

export const ModelsConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    allow: z.array(ModelRuleSchema).max(100).default([]),
    /** The class of a request with no label, no service and no hits. */
    default_class: z.enum(DATA_CLASSES).default('internal'),
    /** A catalog service tier (1 most important) to the class of a request about it. */
    tier_classes: z
      .object({
        '1': z.enum(DATA_CLASSES).default('confidential'),
        '2': z.enum(DATA_CLASSES).default('internal'),
        '3': z.enum(DATA_CLASSES).default('internal'),
        '4': z.enum(DATA_CLASSES).default('internal'),
      })
      .strict()
      .prefault({}),
    /** A request whose text the data mask would change is at least this class. */
    mask_hit_class: z.enum(DATA_CLASSES).default('confidential'),
    /** A request carrying a token-shaped string (the logger's scrub) is at least this class. */
    secret_hit_class: z.enum(DATA_CLASSES).default('secret'),
  })
  .strict();

export const TrailConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    retention_days: z.number().int().min(1).max(3650).default(30),
  })
  .strict();

export const GovernanceConfigSchema = z
  .object({
    residency: ResidencyConfigSchema.prefault({}),
    models: ModelsConfigSchema.prefault({}),
    trail: TrailConfigSchema.prefault({}),
  })
  .strict();

export type ResidencyConfig = z.infer<typeof ResidencyConfigSchema>;
export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;
export type TrailConfig = z.infer<typeof TrailConfigSchema>;
export type GovernanceConfig = z.infer<typeof GovernanceConfigSchema>;

export const DEFAULT_GOVERNANCE: GovernanceConfig = GovernanceConfigSchema.parse({});
