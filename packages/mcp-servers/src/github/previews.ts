/**
 * GitHub environments as preview environments (part 2, feature 85).
 *
 * github_list_environments reads every environment of a repository and marks
 * the previews (pr-* and preview-*, shared/preview-names.ts).
 * github_delete_environment is destructive: it deletes one preview
 * environment, refuses any other name, and needs GITHUB_ALLOW_WRITES like
 * every other GitHub writer.
 */
import { z } from 'zod';

import { isPreviewName, previewPrNumber } from '../shared/preview-names';
import { dataResult, errorResult } from '../shared/untrusted';
import type { RepoTarget } from './repo';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

type RegisterTool = (
  name: string,
  config: { title: string; description: string; inputSchema: Record<string, unknown> },
  handler: (args: never) => Promise<ToolResult>,
) => void;

/** The Octokit calls used here; optional, so older fakes keep working. */
export interface GitHubEnvironmentsApi {
  getAllEnvironments?(params: Record<string, unknown>): Promise<{ data: { environments?: Environment[] } }>;
  deleteAnEnvironment?(params: Record<string, unknown>): Promise<unknown>;
}

interface Environment {
  id?: number;
  name?: string;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
}

export interface PreviewToolDeps {
  register: RegisterTool;
  repos: GitHubEnvironmentsApi;
  target: (args: { owner?: string; repo?: string }) => RepoTarget;
  writesAllowed: () => boolean;
  writesDisabled: string;
  describeError: (error: unknown, subject: string) => string;
  repoShape: Record<string, unknown>;
}

const MISSING = 'This GitHub client does not support that call.';

export function registerGitHubPreviewTools(deps: PreviewToolDeps): void {
  const { register, repos } = deps;

  register(
    'github_list_environments',
    {
      title: 'List GitHub environments',
      description: 'List the deployment environments of a repository; pr-* and preview-* ones are marked as previews.',
      inputSchema: { ...deps.repoShape },
    },
    async (raw: never): Promise<ToolResult> => {
      let where: RepoTarget;
      try {
        where = deps.target(raw as { owner?: string; repo?: string });
      } catch (error) {
        return errorResult((error as Error).message);
      }
      if (!repos.getAllEnvironments) return errorResult(MISSING);
      const repository = where.owner + '/' + where.repo;
      try {
        const { data } = await repos.getAllEnvironments({ ...where, per_page: 100 });
        const environments = (Array.isArray(data.environments) ? data.environments : []).slice(0, 100).map((e) => {
          const name = typeof e.name === 'string' ? e.name.slice(0, 200) : '?';
          const pr = previewPrNumber(name);
          return {
            name,
            preview: isPreviewName(name),
            ...(pr === undefined ? {} : { pr }),
            ...(typeof e.created_at === 'string' ? { createdAt: e.created_at } : {}),
            ...(typeof e.updated_at === 'string' ? { updatedAt: e.updated_at } : {}),
            ...(typeof e.html_url === 'string' ? { url: e.html_url.slice(0, 500) } : {}),
          };
        });
        return dataResult('github ' + repository + ' environments', { repository, environments });
      } catch (error) {
        return errorResult(deps.describeError(error, repository));
      }
    },
  );

  register(
    'github_delete_environment',
    {
      title: 'Delete a GitHub preview environment',
      description: 'Delete one preview environment (named pr-* or preview-*) and its deployment records. Refuses any other name. Requires GITHUB_ALLOW_WRITES. Destructive.',
      inputSchema: { ...deps.repoShape, name: z.string().describe('The environment name: pr-<n> or preview-<x>.') },
    },
    async (raw: never): Promise<ToolResult> => {
      const args = raw as { owner?: string; repo?: string; name?: unknown };
      if (!deps.writesAllowed()) return errorResult(deps.writesDisabled);
      if (!isPreviewName(args.name)) return errorResult('Only a preview environment (pr-* or preview-*) can be deleted with this tool.');
      let where: RepoTarget;
      try {
        where = deps.target(args);
      } catch (error) {
        return errorResult((error as Error).message);
      }
      if (!repos.deleteAnEnvironment) return errorResult(MISSING);
      const repository = where.owner + '/' + where.repo;
      try {
        await repos.deleteAnEnvironment({ ...where, environment_name: args.name });
        return dataResult('github ' + repository + ' environment deleted', { repository, name: args.name, deleted: true });
      } catch (error) {
        return errorResult(deps.describeError(error, repository + ' environment ' + args.name));
      }
    },
  );
}
