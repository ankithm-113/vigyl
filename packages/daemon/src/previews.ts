/**
 * Preview environment manager (part 2, feature 85).
 *
 * preview_list reads, through the connected MCP servers and only their read
 * tools (toolGate decides; nothing that is not read-only runs here):
 *   - Vercel preview deployments, per project in dev_workflow.previews.vercel_projects;
 *   - GitHub environments named pr-* or preview-*, per repository in github_repos;
 *   - GitLab environments named pr-* or preview-*, per project in gitlab_projects.
 * It also reads which pull requests are closed (list_prs, gitlab_list_mrs),
 * so a preview whose pull request is closed counts as forgotten.
 *
 * preview_teardown is destructive: "/previews teardown ..." becomes an
 * approval for vercel_delete_deployment, github_delete_environment or
 * gitlab_stop_environment, which only the Vigyl app can approve (the channel
 * rule for destructive requests). The servers refuse production themselves.
 *
 * The daily forgotten-preview check sends one alert listing every preview
 * whose pull request is closed or that is older than forgotten_days (default
 * 7). A cost is shown only when a provider reports one; none of the three
 * does today, so the alert says so rather than guess.
 */
import type { DevWorkflowConfig } from './dev-workflow-config';
import { toolGate, type McpTool, type McpToolCall } from './mcp-guy';
import { extractJson } from './k8s-playbooks';

const NL = String.fromCharCode(10);
const DAY_MS = 24 * 60 * 60 * 1000;

export type PreviewProvider = 'vercel' | 'github' | 'gitlab';

export interface Preview {
  provider: PreviewProvider;
  /** Vercel: the deployment id. GitHub: the environment name. GitLab: the environment id. */
  id: string;
  /** Where it lives: the Vercel project, owner/repo or group/project. */
  where: string;
  name: string;
  pr?: number;
  /** owner/repo of the pull request, when the provider says. */
  repository?: string;
  createdAt?: string;
  url?: string;
  /** Only when the provider reports a cost; never estimated by Vigyl. */
  monthlyCostUsd?: number;
}

export interface ForgottenPreview extends Preview {
  why: string;
}

export interface PreviewHub {
  findTool(name: string): McpTool | undefined;
  callTool(call: McpToolCall): Promise<{ text: string; isError: boolean }>;
}

export interface PreviewListing {
  previews: Preview[];
  /** One line per source that could not be read: no server, a failed call. */
  problems: string[];
  /** owner/repo or group/project -> pull request numbers that are closed or merged. */
  closed: Map<string, Set<number>>;
}

function obj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown, max = 300): string | undefined {
  return typeof value === 'string' && value !== '' ? value.slice(0, max) : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A read through the hub: refused unless the tool is known and read-only. */
async function read(hub: PreviewHub, tool: string, args: Record<string, unknown>, triggers: readonly string[]): Promise<unknown | string> {
  const known = hub.findTool(tool);
  if (known === undefined) return 'no connected server offers ' + tool;
  const call: McpToolCall = { tool, serverId: known.serverId, args, description: 'Read previews' };
  if (toolGate(known, call, triggers).needsApproval) return tool + ' is not read-only here, so it was not called';
  const result = await hub.callTool(call);
  if (result.isError) return tool + ' failed';
  const json = extractJson(result.text);
  return json === undefined ? tool + ' returned no data' : json;
}

function splitRepo(repo: string): { owner: string; repo: string } | undefined {
  const parts = repo.split('/');
  return parts.length === 2 && parts[0] !== '' && parts[1] !== '' ? { owner: parts[0]!, repo: parts[1]! } : undefined;
}

export async function listPreviews(hub: PreviewHub, config: DevWorkflowConfig['previews'], triggers: readonly string[] = []): Promise<PreviewListing> {
  const previews: Preview[] = [];
  const problems: string[] = [];
  const closed = new Map<string, Set<number>>();
  const repos = new Set<string>(config.github_repos);

  for (const project of config.vercel_projects) {
    const data = await read(hub, 'vercel_list_previews', { projectId: project, limit: 100 }, triggers);
    if (typeof data === 'string') {
      problems.push('Vercel ' + project + ': ' + data);
      continue;
    }
    for (const row of Array.isArray(data) ? data : []) {
      const d = obj(row);
      const id = str(d.id, 100);
      if (id === undefined) continue;
      const repository = str(d.repository, 200);
      if (repository !== undefined) repos.add(repository);
      previews.push({
        provider: 'vercel', id, where: project, name: str(d.url, 200) ?? id,
        ...(num(d.pr) === undefined ? {} : { pr: num(d.pr)! }),
        ...(repository === undefined ? {} : { repository }),
        ...(str(d.createdAt, 40) === undefined ? {} : { createdAt: str(d.createdAt, 40)! }),
        ...(str(d.url, 200) === undefined ? {} : { url: 'https://' + str(d.url, 200)! }),
        ...(num(d.monthlyCostUsd) === undefined ? {} : { monthlyCostUsd: num(d.monthlyCostUsd)! }),
      });
    }
  }

  for (const repo of config.github_repos) {
    const target = splitRepo(repo);
    if (target === undefined) {
      problems.push('GitHub ' + repo + ': not owner/repo');
      continue;
    }
    const data = await read(hub, 'github_list_environments', target, triggers);
    if (typeof data === 'string') {
      problems.push('GitHub ' + repo + ': ' + data);
      continue;
    }
    const environments = obj(data).environments;
    for (const row of Array.isArray(environments) ? environments : []) {
      const e = obj(row);
      const name = str(e.name, 200);
      if (name === undefined || e.preview !== true) continue;
      previews.push({
        provider: 'github', id: name, where: repo, name, repository: repo,
        ...(num(e.pr) === undefined ? {} : { pr: num(e.pr)! }),
        ...(str(e.createdAt, 40) === undefined ? {} : { createdAt: str(e.createdAt, 40)! }),
        ...(str(e.url, 500) === undefined ? {} : { url: str(e.url, 500)! }),
      });
    }
  }

  for (const project of config.gitlab_projects) {
    const data = await read(hub, 'gitlab_list_environments', { project, limit: 100 }, triggers);
    if (typeof data === 'string') {
      problems.push('GitLab ' + project + ': ' + data);
      continue;
    }
    for (const row of Array.isArray(data) ? data : []) {
      const e = obj(row);
      const id = num(e.id);
      const name = str(e.name, 200);
      if (id === undefined || name === undefined || e.preview !== true || e.state === 'stopped') continue;
      previews.push({
        provider: 'gitlab', id: String(id), where: project, name, repository: project,
        ...(num(e.pr) === undefined ? {} : { pr: num(e.pr)! }),
        ...(str(e.created_at, 40) === undefined ? {} : { createdAt: str(e.created_at, 40)! }),
        ...(str(e.url, 500) === undefined ? {} : { url: str(e.url, 500)! }),
      });
    }
    const merged = new Set<number>();
    for (const state of ['closed', 'merged']) {
      const mrs = await read(hub, 'gitlab_list_mrs', { project, state, limit: 100 }, triggers);
      if (typeof mrs === 'string') continue;
      for (const row of Array.isArray(mrs) ? mrs : []) {
        const iid = num(obj(row).iid);
        if (iid !== undefined) merged.add(iid);
      }
    }
    closed.set(project, merged);
  }

  for (const repo of repos) {
    const target = splitRepo(repo);
    if (target === undefined) continue;
    const prs = await read(hub, 'list_prs', { ...target, state: 'closed', limit: 100 }, triggers);
    if (typeof prs === 'string') continue;
    const numbers = new Set<number>();
    const rows = obj(prs).pullRequests;
    for (const row of Array.isArray(rows) ? rows : []) {
      const n = num(obj(row).number);
      if (n !== undefined) numbers.add(n);
    }
    closed.set(repo, numbers);
  }

  return { previews, problems, closed };
}

/** Previews whose pull request is closed, or older than `days`. */
export function forgottenPreviews(listing: PreviewListing, days: number, now: number = Date.now()): ForgottenPreview[] {
  const out: ForgottenPreview[] = [];
  for (const preview of listing.previews) {
    const closedSet = preview.repository === undefined ? undefined : listing.closed.get(preview.repository);
    if (preview.pr !== undefined && closedSet?.has(preview.pr)) {
      out.push({ ...preview, why: 'pull request #' + preview.pr + ' is closed' });
      continue;
    }
    const created = preview.createdAt === undefined ? NaN : Date.parse(preview.createdAt);
    if (Number.isFinite(created) && now - created > days * DAY_MS) {
      out.push({ ...preview, why: 'older than ' + days + ' days (' + Math.floor((now - created) / DAY_MS) + ' days)' });
    }
  }
  return out;
}

function line(preview: Preview): string {
  const pr = preview.pr === undefined ? '' : ' PR #' + preview.pr;
  const age = preview.createdAt === undefined ? '' : ' since ' + preview.createdAt.slice(0, 10);
  return '- ' + preview.provider + ' ' + preview.where + ': ' + preview.name + pr + age + ' (id ' + preview.id + ')';
}

export function formatPreviews(listing: PreviewListing, forgotten: readonly ForgottenPreview[]): string {
  const lines: string[] = [];
  if (listing.previews.length === 0) lines.push('No preview environments found.');
  else {
    lines.push(listing.previews.length + ' preview environment' + (listing.previews.length === 1 ? '' : 's') + ':');
    for (const preview of listing.previews) lines.push(line(preview));
  }
  if (forgotten.length > 0) {
    lines.push('', 'Forgotten (' + forgotten.length + '):');
    for (const f of forgotten) lines.push(line(f) + ': ' + f.why);
    lines.push('Tear one down with /previews teardown <provider> <where> <id> (destructive: approve it in the Vigyl app).');
  }
  for (const problem of listing.problems) lines.push('Could not read ' + problem + '.');
  return lines.join(NL);
}

/** The one alert of the daily check, or undefined when nothing is forgotten. */
export function forgottenAlert(forgotten: readonly ForgottenPreview[]): { title: string; text: string } | undefined {
  if (forgotten.length === 0) return undefined;
  const costs = forgotten.map((f) => f.monthlyCostUsd).filter((c): c is number => c !== undefined);
  const cost = costs.length === 0
    ? 'No provider reported a cost for these, so none is shown.'
    : 'Reported cost: about $' + costs.reduce((a, b) => a + b, 0).toFixed(2) + ' a month for ' + costs.length + ' of them.';
  const lines = forgotten.slice(0, 20).map((f) => line(f) + ': ' + f.why);
  if (forgotten.length > 20) lines.push('- and ' + (forgotten.length - 20) + ' more');
  return {
    title: forgotten.length + ' forgotten preview environment' + (forgotten.length === 1 ? '' : 's'),
    text: [...lines, cost, 'Tear one down with /previews teardown <provider> <where> <id>.'].join(NL),
  };
}

export type PreviewCommand =
  | { action: 'list' }
  | { action: 'teardown'; provider: PreviewProvider; where: string; id: string }
  | { action: 'usage'; message: string };

export const PREVIEWS_USAGE =
  'Usage: /previews (list them and the forgotten ones), /previews teardown vercel <project> <deploymentId>, /previews teardown github <owner/repo> <pr-name>, /previews teardown gitlab <group/project> <environmentId>.';

const SAFE = new RegExp('^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$');

export function parsePreviewCommand(text: string): PreviewCommand | undefined {
  const trimmed = text.trim();
  if (trimmed !== '/previews' && !trimmed.startsWith('/previews ')) return undefined;
  const parts = trimmed.split(' ').filter((p) => p !== '');
  if (parts.length === 1 || (parts.length === 2 && parts[1] === 'list')) return { action: 'list' };
  if (parts[1] !== 'teardown' || parts.length !== 5) return { action: 'usage', message: PREVIEWS_USAGE };
  const provider = parts[2];
  const where = parts[3]!;
  const id = parts[4]!;
  if ((provider !== 'vercel' && provider !== 'github' && provider !== 'gitlab') || !SAFE.test(where) || !SAFE.test(id) || where.includes('..') || id.includes('/')) {
    return { action: 'usage', message: PREVIEWS_USAGE };
  }
  return { action: 'teardown', provider, where, id };
}

/** The destructive tool call that tears a preview down; undefined when the arguments do not fit it. */
export function teardownCall(command: Extract<PreviewCommand, { action: 'teardown' }>, findTool: (name: string) => McpTool | undefined): McpToolCall | string {
  const spec = command.provider === 'vercel'
    ? { tool: 'vercel_delete_deployment', args: { deploymentId: command.id } as Record<string, unknown> }
    : command.provider === 'github'
      ? (() => {
        const target = splitRepo(command.where);
        return target === undefined ? undefined : { tool: 'github_delete_environment', args: { ...target, name: command.id } as Record<string, unknown> };
      })()
      : (new RegExp('^[0-9]{1,12}$').test(command.id) ? { tool: 'gitlab_stop_environment', args: { project: command.where, environment_id: Number(command.id) } as Record<string, unknown> } : undefined);
  if (spec === undefined) return PREVIEWS_USAGE;
  const known = findTool(spec.tool);
  if (known === undefined) return 'No connected server offers ' + spec.tool + '.';
  return {
    tool: spec.tool,
    serverId: known.serverId,
    args: spec.args,
    description: 'Tear down the ' + command.provider + ' preview ' + command.id + ' (' + command.where + '). This deletes it and cannot be undone.',
  };
}
