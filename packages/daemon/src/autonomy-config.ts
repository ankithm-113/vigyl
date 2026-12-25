/**
 * The `autonomy` and `gameday` blocks of vigyl.config.json (part 3, features 168-173). Both are
 * optional and read with defaults; nothing here can raise a level (levels live in
 * .vigyl/autonomy.json and only an admin's approval raises one).
 *
 * Only zod is imported, so config.ts can load this without a cycle.
 */
import { z } from 'zod';

const ACTION_TYPES = ['read', 'restart_stateless', 'restart', 'cache_clear', 'log_rotate', 'ci_retry', 'scale', 'deploy', 'write', 'destructive'] as const;
/** What an operator may put in a service's act_on list: never read or destructive. */
const LISTABLE = ['restart_stateless', 'restart', 'cache_clear', 'log_rotate', 'ci_retry', 'scale', 'deploy', 'write'] as const;
const SERVICE = new RegExp('^[a-z0-9][a-z0-9._/-]{0,63}$');
const TARGET = new RegExp('^[A-Za-z0-9][A-Za-z0-9._:@-]{0,126}$');

export const AutonomyServiceSchema = z
  .object({
    /** Restarting it loses nothing, so a restart counts as restart_stateless (L2's allow-list). */
    stateless: z.boolean().default(false),
    /** L3: the write action types that run without asking on this service. */
    act_on: z.array(z.enum(LISTABLE)).max(LISTABLE.length).default([]),
  })
  .strict();

export const AutonomyConfigSchema = z
  .object({
    /** Autonomous actions per service per hour, at any level. 0 turns autonomy off. */
    max_actions_per_hour: z.number().int().min(0).max(100).default(5),
    /** When the model gives a confidence, below this nothing runs without asking. */
    min_confidence: z.number().min(0).max(1).default(0.8),
    /** Raising a level needs step-up; chat has no step-up, so raises are then approved with `vigyl autonomy approve`. */
    step_up: z.boolean().default(false),
    /** Action types that need step-up to run: these always ask, whatever the level. */
    step_up_for: z.array(z.enum(ACTION_TYPES)).default([]),
    services: z.record(z.string().regex(SERVICE), AutonomyServiceSchema).default({}),
    earned_trust: z
      .object({
        enabled: z.boolean().default(true),
        successes_to_propose: z.number().int().min(1).max(1000).default(10),
        window_minutes: z.number().int().min(1).max(24 * 60).default(60),
      })
      .strict()
      .prefault({}),
    investigators: z
      .object({
        enabled: z.boolean().default(false),
        interval_minutes: z.number().int().min(5).max(24 * 60).default(60),
        memory_min_hours: z.number().int().min(2).max(72).default(4),
        memory_min_growth_pct: z.number().min(1).max(1000).default(10),
        latency_min_hours: z.number().int().min(2).max(72).default(4),
        latency_min_growth_pct: z.number().min(1).max(1000).default(25),
        disk_warn_days: z.number().min(1).max(365).default(14),
      })
      .strict()
      .prefault({}),
    predictions: z
      .object({
        enabled: z.boolean().default(false),
        min_matches: z.number().int().min(1).max(50).default(2),
      })
      .strict()
      .prefault({}),
    change_risk: z
      .object({
        enabled: z.boolean().default(true),
        high: z.number().int().min(1).max(100).default(60),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type AutonomyConfig = z.infer<typeof AutonomyConfigSchema>;

export const GameDayConfigSchema = z
  .object({
    allow_production: z.boolean().default(false),
    /** The only targets a production drill may touch. Empty: none. */
    blast_radius: z.array(z.string().regex(TARGET)).max(50).default([]),
  })
  .strict();
export type GameDayConfig = z.infer<typeof GameDayConfigSchema>;
