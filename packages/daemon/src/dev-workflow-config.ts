/**
 * The `dev_workflow` config block (part 2, features 85-90). Its own file with
 * only zod, because config.ts imports it and the features themselves reach
 * config.ts through self-heal.ts.
 */
import { z } from 'zod';

export const DevWorkflowConfigSchema = z
  .object({
    previews: z
      .object({
        /** A preview older than this, or whose pull request is closed, is "forgotten". */
        forgotten_days: z.number().int().min(1).max(365).default(7),
        /** The once-a-day forgotten-preview alert. */
        daily_check: z.boolean().default(true),
        /** Vercel projects to list previews for (the Vercel API lists per project). */
        vercel_projects: z.array(z.string().min(1).max(100)).max(20).default([]),
        /** owner/repo (GitHub) or group/project (GitLab) whose environments are previews. */
        github_repos: z.array(z.string().min(3).max(200)).max(20).default([]),
        gitlab_projects: z.array(z.string().min(1).max(255)).max(20).default([]),
      })
      .strict()
      .prefault({}),
    freeze: z
      .object({
        /** How long an approved override waits for its one deploy. */
        override_minutes: z.number().int().min(1).max(240).default(30),
      })
      .strict()
      .prefault({}),
    canary: z
      .object({
        /** How long each step is watched before Vigyl proposes promote or roll back. */
        watch_minutes: z.number().int().min(1).max(120).default(10),
        interval_seconds: z.number().int().min(10).max(600).default(60),
        /** The error rate at this many times the pre-canary baseline counts as a regression. */
        ratio: z.number().min(1.1).max(100).default(2),
      })
      .strict()
      .prefault({}),
    deps: z
      .object({
        /** Overrides AGENTS.md and package.json: the command run before a pull request is opened. */
        test_command: z.string().min(1).max(500).optional(),
        test_timeout_minutes: z.number().int().min(1).max(60).default(15),
        install_timeout_minutes: z.number().int().min(1).max(60).default(10),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type DevWorkflowConfig = z.infer<typeof DevWorkflowConfigSchema>;
