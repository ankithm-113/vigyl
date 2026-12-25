/**
 * Config for safe execution (part 3 features 155, 159 and 160): the sandbox
 * a self-heal patch is tested in, the guard's optional topic list, and the
 * per-task limits. Each block is optional in vigyl.config.json; the parse
 * here gives the defaults, so a missing block behaves like an empty one.
 */
import { z } from 'zod';

export const SANDBOX_MODES = ['off', 'docker', 'copy'] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

/**
 * An image reference: starts with a letter or digit, so it can never be read
 * by the docker CLI as an option ("--privileged" is not an image).
 */
const IMAGE = new RegExp('^[a-z0-9][a-z0-9._/:@-]{0,199}$');
/** One path segment to leave out of the copy: no separators, no dot-dot. */
const SEGMENT = new RegExp('^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$|^[.][A-Za-z0-9_][A-Za-z0-9._-]{0,98}$');

export const SandboxConfigSchema = z
  .object({
    /** off: patches go straight to the workspace (as before). docker or copy: tested first. */
    mode: z.enum(SANDBOX_MODES).default('off'),
    image: z.string().regex(IMAGE, 'an image name such as node:22-bookworm-slim').default('node:22-bookworm-slim'),
    cpus: z.number().min(0.1).max(64).default(1),
    memory_mb: z.number().int().min(64).max(262_144).default(1024),
    pids: z.number().int().min(16).max(65_536).default(256),
    timeout_seconds: z.number().int().min(5).max(3600).default(300),
    /** The docker CLI: a name on PATH or an absolute path. Run with execFile, never a shell. */
    docker: z.string().min(1).max(500).default('docker'),
    /** Top-level names left out of the copy. .vigyl is always left out. */
    exclude: z.array(z.string().regex(SEGMENT, 'one file or folder name')).max(50).default(['.git']),
  })
  .strict();

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

export const GuardConfigSchema = z
  .object({
    /**
     * Optional: words a request must mention to be taken (for example
     * ["build", "deploy", "logs"]). Empty means every topic is allowed.
     * Slash commands are Vigyl's own and are never refused as off-topic.
     */
    topics: z.array(z.string().min(2).max(60)).max(200).default([]),
  })
  .strict();

export type GuardConfig = z.infer<typeof GuardConfigSchema>;

export const TASK_KINDS = ['command', 'heal', 'runbook', 'workflow', 'investigation'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

const LimitValuesSchema = z
  .object({
    /** Self-heal retries. The hard 3 in self-heal.ts stays: this can only lower it. */
    retries: z.number().int().min(0).max(3).optional(),
    model_calls: z.number().int().min(1).max(10_000).optional(),
    tokens: z.number().int().min(100).max(100_000_000).optional(),
    minutes: z.number().gt(0).max(24 * 60).optional(),
    /** Estimated USD, priced like llm-budget.ts (llm.budget.prices wins). */
    usd: z.number().gt(0).max(10_000).optional(),
  })
  .strict();

export const LimitsConfigSchema = z
  .object({
    retries: z.number().int().min(0).max(3).default(3),
    model_calls: z.number().int().min(1).max(10_000).default(20),
    tokens: z.number().int().min(100).max(100_000_000).default(200_000),
    minutes: z.number().gt(0).max(24 * 60).default(15),
    usd: z.number().gt(0).max(10_000).default(1),
    /** Per kind of task, any of the same fields; the rest come from above. */
    per_kind: z.partialRecord(z.enum(TASK_KINDS), LimitValuesSchema).default({}),
  })
  .strict();

export type LimitsConfig = z.infer<typeof LimitsConfigSchema>;

export interface TaskLimitValues {
  retries: number;
  modelCalls: number;
  tokens: number;
  wallMs: number;
  usd: number;
}

/** The effective caps for one kind of task. */
export function limitsFor(config: LimitsConfig | undefined, kind: TaskKind): TaskLimitValues {
  const base = config ?? LimitsConfigSchema.parse({});
  const over = base.per_kind[kind] ?? {};
  return {
    retries: Math.min(3, over.retries ?? base.retries),
    modelCalls: over.model_calls ?? base.model_calls,
    tokens: over.tokens ?? base.tokens,
    wallMs: Math.round((over.minutes ?? base.minutes) * 60_000),
    usd: over.usd ?? base.usd,
  };
}

// Part 3 feature 156: a catalog service's test (clone-test.ts). Here so catalog.ts need not load the runner.
export const CLONE_LIMITS = { requests: 200, fileBytes: 256 * 1024, bodyChars: 20_000, readySeconds: 120 } as const;

export const ServiceTestSchema = z
  .object({
    /** The check (exit 0 passes), or with requests, the command that starts the service on $PORT. */
    command: z.string().min(1).max(2000),
    /** Workspace-relative JSON file of recorded requests. */
    requests: z.string().min(1).max(300).optional(),
    /** How long the started service has to open its port. */
    ready_seconds: z.number().int().min(1).max(CLONE_LIMITS.readySeconds).default(20),
  })
  .strict();

export type ServiceTest = z.infer<typeof ServiceTestSchema>;
