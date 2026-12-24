/**
 * Dependency update assistant (part 2, feature 90).
 *
 * "/deps check" lists outdated dependencies in the workspace with the tools
 * the project already uses, run through execFile (no shell, a timeout, a
 * child environment without Vigyl's keys):
 *   npm outdated --json                     when there is a package.json
 *   pip list --outdated --format json       when there is a requirements.txt or pyproject.toml
 *   cargo outdated --format json            when there is a Cargo.toml and cargo-outdated is installed
 * Each upgrade gets a risk: a semver major (or a 0.x minor) is high, a minor
 * medium, a patch low; for npm packages, "the registry's readme has a
 * BREAKING entry for the new version" is added when it does.
 *
 * "/deps upgrade <name>" (npm only) is an approval, `write` risk. When a
 * person approves it, Vigyl:
 *   1. makes a temporary git worktree at origin/<current branch>, so the
 *      operator's checkout is never touched;
 *   2. runs npm install <name>@<latest> there;
 *   3. runs the project's test command: dev_workflow.deps.test_command, or
 *      the one AGENTS.md names, or package.json scripts.test (as npm test);
 *   4. only if the tests pass, opens a pull request from a NEW branch
 *      vigyl/deps-... through create_pull_request (GitHub) or
 *      gitlab_create_mr (GitLab): the CI heal flow, which never writes to
 *      an existing branch and never merges;
 *   5. removes the worktree.
 * Failing tests, a failed install or no test command at all mean no pull
 * request, and the result says why.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

import type { DevWorkflowConfig } from './dev-workflow-config';
import type { McpTool, McpToolCall } from './mcp-guy';
import { lastLine, opsChildEnv, runOps, type OpsRun, type OpsRunOptions } from './ops-cli';

const NL = String.fromCharCode(10);

export type Ecosystem = 'npm' | 'pip' | 'cargo';
export type UpgradeRisk = 'high' | 'medium' | 'low';

export interface OutdatedDep {
  ecosystem: Ecosystem;
  name: string;
  current: string;
  latest: string;
  risk: UpgradeRisk;
  /** Plain words: why this risk. */
  note: string;
}

export type Runner = (bin: string, args: readonly string[], options: OpsRunOptions) => Promise<OpsRun>;

const NPM_NAME = new RegExp('^(@[a-z0-9][a-z0-9._~-]{0,100}/)?[a-z0-9][a-z0-9._~-]{0,200}$');
const VERSION = new RegExp('^v?([0-9]{1,9})[.]([0-9]{1,9})[.]([0-9]{1,9})([-+][0-9A-Za-z.+-]{1,100})?$');

export function isNpmName(value: string): boolean {
  return NPM_NAME.test(value);
}

export function semverParts(version: string): [number, number, number] | undefined {
  const m = VERSION.exec(version.trim());
  return m === null ? undefined : [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** The risk of going from `current` to `latest`, by semver. */
export function semverRisk(current: string, latest: string): { risk: UpgradeRisk; note: string } {
  const a = semverParts(current);
  const b = semverParts(latest);
  if (a === undefined || b === undefined) return { risk: 'medium', note: 'the versions are not plain semver, so the size of the change is unknown' };
  if (b[0] !== a[0]) return { risk: 'high', note: 'a major version (' + a[0] + ' -> ' + b[0] + '): breaking changes are allowed' };
  if (b[1] !== a[1]) {
    return a[0] === 0
      ? { risk: 'high', note: 'a 0.x minor version (' + a[0] + '.' + a[1] + ' -> ' + b[0] + '.' + b[1] + '): before 1.0 a minor may break' }
      : { risk: 'medium', note: 'a minor version: new features, no breaking changes promised' };
  }
  return { risk: 'low', note: 'a patch: fixes only' };
}

/** Does the text have a BREAKING entry in the section for `version`? */
export function changelogBreaking(text: string, version: string): boolean {
  const clean = version.replace(new RegExp('^v'), '');
  const at = text.indexOf(clean);
  if (at === -1) return false;
  const rest = text.slice(at + clean.length, at + clean.length + 4000);
  const next = rest.search(new RegExp('(^|' + NL + ')#{1,4} '));
  const section = next === -1 ? rest : rest.slice(0, next);
  return section.includes('BREAKING');
}

function ran(result: OpsRun, okCodes: readonly number[]): { stdout: string } | string {
  if (result.status === 'missing') return 'not installed';
  if (result.status === 'timeout') return 'did not finish within ' + result.seconds + ' seconds';
  if (result.status === 'failed') return result.message;
  if (!okCodes.includes(result.code)) {
    const said = lastLine(result.stderr || result.stdout);
    return 'exit ' + result.code + (said === '' ? '' : ': ' + said);
  }
  return { stdout: result.stdout };
}

export interface CheckOptions {
  workspace: string;
  run?: Runner;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** npm view lookups for BREAKING entries, at most this many (high and medium first). */
  maxChangelogLookups?: number;
}

export interface CheckResult {
  deps: OutdatedDep[];
  /** One line per tool that could not be run. */
  problems: string[];
  checked: Ecosystem[];
}

function has(workspace: string, file: string): boolean {
  return fs.existsSync(path.join(workspace, file));
}

export async function checkOutdated(options: CheckOptions): Promise<CheckResult> {
  const run = options.run ?? runOps;
  const opts: OpsRunOptions = { cwd: options.workspace, env: opsChildEnv(options.env ?? process.env), timeoutMs: options.timeoutMs ?? 120_000 };
  const deps: OutdatedDep[] = [];
  const problems: string[] = [];
  const checked: Ecosystem[] = [];

  if (has(options.workspace, 'package.json')) {
    checked.push('npm');
    // npm outdated exits 1 when something is outdated.
    const out = ran(await run('npm', ['outdated', '--json'], opts), [0, 1]);
    if (typeof out === 'string') problems.push('npm outdated: ' + out);
    else {
      try {
        const parsed = out.stdout.trim() === '' ? {} : (JSON.parse(out.stdout) as Record<string, unknown>);
        for (const [name, raw] of Object.entries(parsed).slice(0, 500)) {
          const entry = (Array.isArray(raw) ? raw[0] : raw) as { current?: unknown; latest?: unknown } | undefined;
          const current = typeof entry?.current === 'string' ? entry.current : undefined;
          const latest = typeof entry?.latest === 'string' ? entry.latest : undefined;
          if (!isNpmName(name) || current === undefined || latest === undefined || current === latest) continue;
          deps.push({ ecosystem: 'npm', name, current, latest, ...semverRisk(current, latest) });
        }
      } catch {
        problems.push('npm outdated: the output was not JSON');
      }
    }
  }

  if (has(options.workspace, 'requirements.txt') || has(options.workspace, 'pyproject.toml')) {
    checked.push('pip');
    const out = ran(await run('pip', ['list', '--outdated', '--format', 'json', '--disable-pip-version-check'], opts), [0]);
    if (typeof out === 'string') problems.push('pip list --outdated: ' + out);
    else {
      try {
        const rows = JSON.parse(out.stdout) as unknown;
        for (const row of Array.isArray(rows) ? rows.slice(0, 500) : []) {
          const r = row as { name?: unknown; version?: unknown; latest_version?: unknown };
          if (typeof r.name !== 'string' || typeof r.version !== 'string' || typeof r.latest_version !== 'string') continue;
          deps.push({ ecosystem: 'pip', name: r.name.slice(0, 200), current: r.version.slice(0, 50), latest: r.latest_version.slice(0, 50), ...semverRisk(r.version, r.latest_version) });
        }
      } catch {
        problems.push('pip list --outdated: the output was not JSON');
      }
    }
  }

  if (has(options.workspace, 'Cargo.toml')) {
    checked.push('cargo');
    const out = ran(await run('cargo', ['outdated', '--format', 'json', '--root-deps-only'], opts), [0]);
    if (typeof out === 'string') problems.push('cargo outdated (needs the cargo-outdated plugin): ' + out);
    else {
      try {
        const parsed = JSON.parse(out.stdout.split(NL).find((line) => line.trim().startsWith('{')) ?? '{}') as { dependencies?: unknown };
        for (const row of Array.isArray(parsed.dependencies) ? parsed.dependencies.slice(0, 500) : []) {
          const r = row as { name?: unknown; project?: unknown; latest?: unknown };
          if (typeof r.name !== 'string' || typeof r.project !== 'string' || typeof r.latest !== 'string' || r.latest === '---' || r.latest === r.project) continue;
          deps.push({ ecosystem: 'cargo', name: r.name.slice(0, 200), current: r.project.slice(0, 50), latest: r.latest.slice(0, 50), ...semverRisk(r.project, r.latest) });
        }
      } catch {
        problems.push('cargo outdated: the output was not JSON');
      }
    }
  }

  const order: Record<UpgradeRisk, number> = { high: 0, medium: 1, low: 2 };
  deps.sort((a, b) => order[a.risk] - order[b.risk] || a.name.localeCompare(b.name));
  let lookups = options.maxChangelogLookups ?? 10;
  for (const dep of deps) {
    if (lookups <= 0) break;
    if (dep.ecosystem !== 'npm' || dep.risk === 'low') continue;
    lookups -= 1;
    const out = ran(await run('npm', ['view', dep.name + '@' + dep.latest, 'readme', '--json'], opts), [0]);
    if (typeof out === 'string') continue;
    let text = out.stdout;
    try {
      const parsed = JSON.parse(out.stdout) as unknown;
      if (typeof parsed === 'string') text = parsed;
    } catch {
      // Plain text.
    }
    if (changelogBreaking(text, dep.latest)) {
      dep.note += '; the registry readme has a BREAKING entry for ' + dep.latest;
      if (dep.risk === 'medium') dep.risk = 'high';
    }
  }
  return { deps, problems, checked };
}

export function formatCheck(result: CheckResult): string {
  if (result.checked.length === 0) return 'No package.json, requirements.txt, pyproject.toml or Cargo.toml in the workspace, so nothing to check.';
  const lines: string[] = [];
  if (result.deps.length === 0) lines.push('Everything is up to date (' + result.checked.join(', ') + ').');
  else {
    lines.push(result.deps.length + ' outdated (' + result.checked.join(', ') + '):');
    for (const dep of result.deps.slice(0, 50)) {
      lines.push('- [' + dep.risk + '] ' + dep.ecosystem + ' ' + dep.name + ' ' + dep.current + ' -> ' + dep.latest + ': ' + dep.note);
    }
    if (result.deps.length > 50) lines.push('- and ' + (result.deps.length - 50) + ' more');
    if (result.deps.some((dep) => dep.ecosystem === 'npm')) lines.push('Upgrade one with /deps upgrade <name>: Vigyl runs the tests on a copy and opens a pull request only if they pass.');
  }
  for (const problem of result.problems) lines.push('Could not run ' + problem + '.');
  return lines.join(NL);
}

// ---------------------------------------------------------------------------
// The test command
// ---------------------------------------------------------------------------

const AGENTS_TEST = new RegExp('^[ *-]*(?:test|tests|test command)[ ]*:[ ]*[`]([^`]{1,300})[`]', 'im');

/** The command the project runs its tests with, as an argument array; undefined when it has none. */
export function testCommand(workspace: string, configured?: string): { argv: string[]; from: string } | undefined {
  const split = (text: string): string[] => text.trim().split(' ').filter((part) => part !== '');
  if (configured !== undefined && configured.trim() !== '') return { argv: split(configured), from: 'dev_workflow.deps.test_command' };
  try {
    const agents = fs.readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8');
    const m = AGENTS_TEST.exec(agents);
    if (m !== null && m[1] !== undefined) return { argv: split(m[1]), from: 'AGENTS.md' };
  } catch {
    // No AGENTS.md.
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(workspace, 'package.json'), 'utf8')) as { scripts?: { test?: unknown } };
    const test = pkg.scripts?.test;
    if (typeof test === 'string' && test.trim() !== '' && !test.includes('no test specified')) return { argv: ['npm', 'test'], from: 'package.json scripts.test' };
  } catch {
    // No package.json.
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The upgrade
// ---------------------------------------------------------------------------

export interface UpgradePlan {
  id: string;
  name: string;
  from: string;
  to: string;
  risk: UpgradeRisk;
  note: string;
  base: string;
  sha: string;
  provider: 'github' | 'gitlab';
  repo: string;
  branch: string;
}

const SHA = new RegExp('^[0-9a-f]{40}$');
const BRANCH = new RegExp('^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$');

/** owner/repo from a GitHub or GitLab remote URL (https or scp-style ssh). */
export function remoteRepo(url: string): { provider: 'github' | 'gitlab'; repo: string } | undefined {
  const text = url.trim();
  let host: string;
  let pathPart: string;
  const scp = new RegExp('^git@([^:]{1,200}):(.{1,300})$').exec(text);
  if (scp !== null) {
    host = scp[1]!;
    pathPart = scp[2]!;
  } else {
    try {
      const parsed = new URL(text);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:') return undefined;
      host = parsed.hostname;
      pathPart = parsed.pathname.replace(new RegExp('^/'), '');
    } catch {
      return undefined;
    }
  }
  const repo = pathPart.replace(new RegExp('[.]git$'), '').replace(new RegExp('/$'), '');
  const provider = host === 'github.com' ? 'github' : host === 'gitlab.com' || host.startsWith('gitlab.') ? 'gitlab' : undefined;
  if (provider === undefined || !new RegExp('^[A-Za-z0-9_.-]{1,100}(/[A-Za-z0-9_.-]{1,100}){1,19}$').test(repo)) return undefined;
  if (repo.split('/').some((part) => part === '.' || part === '..')) return undefined;
  if (provider === 'github' && repo.split('/').length !== 2) return undefined;
  return { provider, repo };
}

export interface UpgradeContext {
  workspace: string;
  config: DevWorkflowConfig['deps'];
  run?: Runner;
  env?: NodeJS.ProcessEnv;
  findTool(name: string): McpTool | undefined;
  /** The pull request call; already approved by the person who approved the upgrade. */
  callTool(call: McpToolCall): Promise<{ text: string; isError: boolean }>;
  onProgress?: (line: string) => void;
  newId?: () => string;
}

function gitOut(result: OpsRun): string | undefined {
  return result.status === 'ran' && result.code === 0 ? result.stdout.trim() : undefined;
}

/** Everything the approval will show, worked out before anyone is asked. */
export async function planUpgrade(name: string, context: UpgradeContext): Promise<UpgradePlan | string> {
  if (!isNpmName(name)) return 'That is not an npm package name.';
  const run = context.run ?? runOps;
  const opts: OpsRunOptions = { cwd: context.workspace, env: opsChildEnv(context.env ?? process.env), timeoutMs: 60_000 };
  const check = await checkOutdated({ workspace: context.workspace, run, ...(context.env === undefined ? {} : { env: context.env }), maxChangelogLookups: 0 });
  const dep = check.deps.find((d) => d.ecosystem === 'npm' && d.name === name);
  if (dep === undefined) {
    const why = check.problems.find((p) => p.startsWith('npm'));
    return why !== undefined ? 'Could not check npm: ' + why + '.' : name + ' is not an outdated npm dependency of this workspace (/deps check lists them).';
  }
  if (testCommand(context.workspace, context.config.test_command) === undefined) {
    return 'The project has no test command (dev_workflow.deps.test_command, AGENTS.md or package.json scripts.test), and Vigyl opens a pull request only when tests pass.';
  }
  const base = gitOut(await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts));
  if (base === undefined || base === 'HEAD' || !BRANCH.test(base)) return 'The workspace is not on a branch, so there is nothing to open a pull request into.';
  const remote = gitOut(await run('git', ['remote', 'get-url', 'origin'], opts));
  const where = remote === undefined ? undefined : remoteRepo(remote);
  if (where === undefined) return 'The origin remote is not a GitHub or GitLab repository Vigyl can open a pull request on.';
  const sha = gitOut(await run('git', ['rev-parse', '--verify', '--end-of-options', 'refs/remotes/origin/' + base], opts));
  if (sha === undefined || !SHA.test(sha)) return 'origin/' + base + ' is not known here: push ' + base + ' first (the upgrade is made on what the remote has).';
  const id = context.newId?.() ?? randomBytes(3).toString('hex');
  const slug = name.replace(new RegExp('[@/]', 'g'), '-').replace(new RegExp('^-+'), '').slice(0, 60);
  return {
    id, name, from: dep.current, to: dep.latest, risk: dep.risk, note: dep.note, base, sha,
    provider: where.provider, repo: where.repo, branch: 'vigyl/deps-' + slug + '-' + dep.latest.replace(new RegExp('[^0-9A-Za-z.-]', 'g'), '') + '-' + id,
  };
}

export type UpgradeOutcome =
  | { status: 'pr_opened'; message: string; url?: string }
  | { status: 'tests_failed'; message: string }
  | { status: 'failed'; message: string };

/** The PR tool's per-file limit (shared/github ci.ts MAX_PR_FILE_BYTES). */
export const MAX_PR_FILE_BYTES = 256 * 1024;
const PR_FILES = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json'];

/** Approved: install, test, and open the pull request only when the tests pass. */
export async function runUpgrade(plan: UpgradePlan, context: UpgradeContext): Promise<UpgradeOutcome> {
  const run = context.run ?? runOps;
  const env = opsChildEnv(context.env ?? process.env);
  const progress = context.onProgress ?? (() => undefined);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-deps-'));
  const dir = path.join(parent, 'work');
  const inWorkspace: OpsRunOptions = { cwd: context.workspace, env, timeoutMs: 120_000 };
  let added = false;
  try {
    const add = await run('git', ['worktree', 'add', '--detach', dir, plan.sha], inWorkspace);
    if (add.status !== 'ran' || add.code !== 0) return { status: 'failed', message: 'Could not make a scratch copy of ' + plan.base + ' (git worktree add failed). Nothing was changed.' };
    added = true;
    const originals = new Map<string, string>();
    for (const file of PR_FILES) {
      try {
        originals.set(file, fs.readFileSync(path.join(dir, file), 'utf8'));
      } catch {
        // Not in this project.
      }
    }
    progress('📦 Installing ' + plan.name + '@' + plan.to + ' on a scratch copy...');
    const install = ran(await run('npm', ['install', '--no-audit', '--no-fund', plan.name + '@' + plan.to], { cwd: dir, env, timeoutMs: context.config.install_timeout_minutes * 60_000 }), [0]);
    if (typeof install === 'string') return { status: 'failed', message: 'npm install ' + plan.name + '@' + plan.to + ' failed (' + install + '). No pull request was opened.' };
    const test = testCommand(dir, context.config.test_command);
    if (test === undefined) return { status: 'failed', message: 'The project has no test command, so no pull request was opened.' };
    progress('🧪 Running the tests (' + test.argv.join(' ') + ')...');
    const tested = await run(test.argv[0]!, test.argv.slice(1), { cwd: dir, env, timeoutMs: context.config.test_timeout_minutes * 60_000 });
    if (tested.status !== 'ran' || tested.code !== 0) {
      const why = tested.status === 'ran' ? 'exit ' + tested.code + (lastLine(tested.stderr || tested.stdout) === '' ? '' : ': ' + lastLine(tested.stderr || tested.stdout)) : tested.status === 'missing' ? test.argv[0] + ' is not installed' : tested.status === 'timeout' ? 'timed out' : tested.message;
      return { status: 'tests_failed', message: 'The tests failed with ' + plan.name + ' ' + plan.to + ' (' + why + '), so no pull request was opened.' };
    }
    const files: Array<{ path: string; content: string }> = [];
    for (const file of PR_FILES) {
      let now: string;
      try {
        now = fs.readFileSync(path.join(dir, file), 'utf8');
      } catch {
        continue;
      }
      if (originals.get(file) === now) continue;
      if (Buffer.byteLength(now, 'utf8') > MAX_PR_FILE_BYTES) {
        return { status: 'failed', message: 'The tests passed, but ' + file + ' is larger than the ' + MAX_PR_FILE_BYTES / 1024 + ' kB the pull request tool accepts, so no pull request was opened. Upgrade it by hand: npm install ' + plan.name + '@' + plan.to + '.' };
      }
      files.push({ path: file, content: now });
    }
    if (files.length === 0) return { status: 'failed', message: 'npm install changed no files, so there is nothing to propose.' };
    const tool = plan.provider === 'github' ? 'create_pull_request' : 'gitlab_create_mr';
    const known = context.findTool(tool);
    if (known === undefined) return { status: 'failed', message: 'The tests passed, but no connected server offers ' + tool + ', so no pull request was opened.' };
    const title = 'Upgrade ' + plan.name + ' from ' + plan.from + ' to ' + plan.to;
    const body = [
      'Vigyl upgraded `' + plan.name + '` from ' + plan.from + ' to ' + plan.to + ' and ran `' + test.argv.join(' ') + '` (from ' + test.from + '): it passed.',
      '',
      '**Risk:** ' + plan.risk + ' (' + plan.note + ').',
      '',
      'A person approved this upgrade. Review it before merging; Vigyl never merges.',
    ].join(NL);
    const [owner, repo] = plan.repo.split('/');
    const args = plan.provider === 'github'
      ? { owner, repo, base: plan.base, head: plan.branch, from_sha: plan.sha, title, body, commit_message: title, files }
      : { project: plan.repo, source_branch: plan.branch, target_branch: plan.base, start_sha: plan.sha, title, description: body, commit_message: title, files };
    progress('🔧 Tests passed; opening the pull request...');
    const result = await context.callTool({ tool, serverId: known.serverId, args, description: title });
    if (result.isError) return { status: 'failed', message: 'The tests passed, but ' + tool + ' failed: ' + result.text.slice(0, 300) };
    const url = new RegExp('"(?:url|html_url|web_url)": *"(https://[^"]{1,400})"').exec(result.text)?.[1];
    return { status: 'pr_opened', message: 'Tests passed; opened a pull request from ' + plan.branch + ' into ' + plan.base + (url === undefined ? '.' : ': ' + url) + ' Review it before merging; Vigyl never merges.', ...(url === undefined ? {} : { url }) };
  } finally {
    if (added) await run('git', ['worktree', 'remove', '--force', dir], inWorkspace).catch(() => undefined);
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

export type DepsCommand =
  | { action: 'check' }
  | { action: 'upgrade'; name: string }
  | { action: 'usage'; message: string };

export const DEPS_USAGE = 'Usage: /deps check (outdated dependencies and the risk of each upgrade), /deps upgrade <npm package> (tests on a copy, a pull request only if they pass).';

export function parseDepsCommand(text: string): DepsCommand | undefined {
  const trimmed = text.trim();
  if (trimmed !== '/deps' && !trimmed.startsWith('/deps ')) return undefined;
  const parts = trimmed.split(' ').filter((p) => p !== '');
  if (parts.length === 1 || (parts.length === 2 && parts[1] === 'check')) return { action: 'check' };
  if (parts[1] === 'upgrade' && parts.length === 3 && isNpmName(parts[2]!)) return { action: 'upgrade', name: parts[2]! };
  return { action: 'usage', message: DEPS_USAGE };
}
