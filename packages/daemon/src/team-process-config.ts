/**
 * The config blocks of the part 2 team-process features that live in files
 * importing the rest of the daemon (handover.ts, impact.ts). config.ts
 * imports this file, which imports only zod, so no import cycle reaches it.
 */
import { z } from 'zod';

export const HandoverConfigSchema = z
  .object({
    /** Draft a handover when a shift ends. */
    enabled: z.boolean().default(true),
    /** Let the configured model polish the summary paragraph (facts never). */
    polish: z.boolean().default(false),
    /** How often the shift ends are checked. */
    check_seconds: z.number().int().min(15).max(3600).default(60),
  })
  .strict();

export type HandoverConfig = z.infer<typeof HandoverConfigSchema>;

export const ImpactConfigSchema = z
  .object({
    source: z.enum(['prometheus', 'datadog']),
    error_rate_query: z.string().min(1).max(500),
    error_rate_unit: z.enum(['fraction', 'percent']).default('fraction'),
    /** Requests per second. */
    traffic_query: z.string().min(1).max(500),
    /** Active users at a moment (optional). */
    users_query: z.string().min(1).max(500).optional(),
    /** The step asked of a Prometheus range query, in seconds. */
    step_seconds: z.number().int().min(10).max(3600).default(60),
  })
  .strict();

export type ImpactConfig = z.infer<typeof ImpactConfigSchema>;
