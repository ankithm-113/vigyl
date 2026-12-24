/**
 * The builtin_health config block (part 2, features 73-78). Its own small
 * file so config.ts does not pull in the modules that use it.
 */
import { z } from 'zod';

/** A systemd unit name, as the log analyzer accepts one. */
const UNIT_PATTERN = new RegExp('^[A-Za-z0-9@._-]{1,128}$');

export const BuiltinHealthConfigSchema = z
  .object({
    /** Keep uptime history and health history, and alert on forecasts. The commands work either way. */
    enabled: z.boolean().default(true),
    log_search: z
      .object({
        /** journald units /logs search may read, beside analyze.paths and analyze.watch.files. */
        units: z.array(z.string().regex(UNIT_PATTERN, 'a systemd unit name').refine((u) => !u.startsWith('-'), 'must not start with -')).max(50).default([]),
      })
      .strict()
      .prefault({}),
    forecast: z
      .object({
        alerts: z.boolean().default(true),
        /** Alert when a resource will be full within this many days. */
        alert_within_days: z.number().int().min(1).max(90).default(14),
        /** Connections have no natural limit; set one to forecast against it. */
        connections_limit: z.number().int().positive().optional(),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type BuiltinHealthConfig = z.infer<typeof BuiltinHealthConfigSchema>;
