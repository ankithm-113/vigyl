/**
 * CI failure self-heal (Month 12): CI is red, Vigyl reads the failing job's
 * log, classifies it, proposes a fix, and acts only after a person approves.
 *
 *   webhook or `/ci heal` -> allow-list, loop and duplicate guards
 *     -> job log through the MCP hub (a read tool)
 *     -> classify: flaky -> propose a retry; test, dependency, lint, build ->
 *        the supervisor's patch path with the log fenced as untrusted data
 *     -> ONE approval request (a retry and a pull request are both writes)
 *     -> on approval: the github/gitlab MCP write tool opens a NEW vigyl/ci-fix-
 *        branch from the failing commit and a pull (merge) request. Nothing is
 *        pushed to an existing branch and nothing is merged.
 *
 * What the guide's skeleton did that this does not:
 *   - it retried a flaky job without asking. A retry runs code: approved here.
 *   - it handed the raw log to the model. Here the log reaches the model only
 *     through Supervisor.generatePatch, which fences it as data.
 *   - it had no limits. Here: off by default, an allow-list of repositories,
 *     one heal per (repo, commit), at most ci_heal.max_open_prs open Vigyl PRs
 *     per repo (counted again after approval), and a fix branch is never
 *     healed again (no loops).
 *   - nothing was recorded. Every step goes into the hash-chained audit log.
 *
 * Webhook verification (GitHub X-Hub-Signature-256, GitLab X-Gitlab-Token)
 * lives here as pure functions; webhook-server.ts calls them before anything
 * else happens to a body.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { audit, auditApproval } from './audit-log';
import type { CiHealConfig } from './config';
import type { CommandResult } from './daemon';
import { ApprovalStore, type ApprovalDelegate, type ApprovalOwner, type PendingApproval } from './hitl';
import { logger } from './logger';
import { resultToText, toolGate, type McpCallResult, type McpTool } from './mcp-guy';
import { classifyError } from './monitor';
import type { UnvalidatedPatch } from './supervisor';
import { fetchRepoGuidance, guidanceForModel } from './repo-guidance';

const NL = String.fromCharCode(10);
const BACKSLASH = String.fromCharCode(92);

export type CiProvider = 'github' | 'gitlab';
export const CI_PROVIDERS: readonly CiProvider[] = ['github', 'gitlab'];

/** Every Vigyl fix branch starts with this; such a branch is never healed again. */
export const CI_FIX_BRANCH_PREFIX = 'vigyl/ci-fix-';
const VIGYL_BRANCH_PREFIX = 'vigyl/';
export const CI_LOG_LINES = 300;
/** A replacement file bigger than this is not a minimal fix. */
export const MAX_CI_PATCH_BYTES = 256 * 1024;
const MAX_STATE_ENTRIES = 500;
const STATE_FILENAME = 'ci-heal.json';

// ---------------------------------------------------------------------------
// Webhook verification
// ---------------------------------------------------------------------------

export const GITHUB_SIGNATURE_HEADER = 'x-hub-signature-256';
export const GITHUB_EVENT_HEADER = 'x-github-event';
export const GITHUB_DELIVERY_HEADER = 'x-github-delivery';
export const GITLAB_TOKEN_HEADER = 'x-gitlab-token';
export const GITLAB_EVENT_HEADER = 'x-gitlab-event';
export const GITLAB_EVENT_UUID_HEADER = 'x-gitlab-event-uuid';

const GITHUB_SIGNATURE = new RegExp('^sha256=([0-9a-fA-F]{64})$');

/** GitHub's signature: sha256=<hex HMAC-SHA256(secret, raw body)>, checked in constant time. */
export function signGithubPayload(secret: string, rawBody: string | Buffer): string {
  return 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function verifyGithubSignature(secret: string, rawBody: Buffer, header: unknown): boolean {
  if (typeof header !== 'string' || secret === '') return false;
  const match = GITHUB_SIGNATURE.exec(header.trim());
  if (match === null || match[1] === undefined) return false;
  const given = Buffer.from(match[1].toLowerCase(), 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * GitLab sends the secret itself in X-Gitlab-Token. Both sides are hashed
 * first, so timingSafeEqual always compares 32 bytes and the time taken says
 * nothing about the length or a common prefix.
 */
export function verifyGitlabToken(secret: string, header: unknown): boolean {
  if (typeof header !== 'string' || header === '' || secret === '') return false;
  const given = createHash('sha256').update(header, 'utf8').digest();
  const expected = createHash('sha256').update(secret, 'utf8').digest();
  return timingSafeEqual(given, expected);
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export interface CiFailureEvent {
  provider: CiProvider;
  /** owner/repo (GitHub) or group/project (GitLab). */
  repo: string;
  /** The failing commit, 40 hex. */
  sha?: string;
  /** The failing branch. */
  branch?: string;
  /** GitHub workflow run. */
  runId?: number;
  /** GitHub check suite (check_suite webhooks). */
  checkSuiteId?: number;
  /** GitHub job or GitLab job. */
  jobId?: number;
  source: 'webhook' | 'manual';
}

export type ParsedCiEvent = { ok: true; event: CiFailureEvent } | { ok: false; reason: string };

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {});
const positiveInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

const SHA = new RegExp('^[0-9a-f]{40}$');
const GITHUB_REPO = new RegExp('^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}/[A-Za-z0-9._-]{1,100}$');
const SEGMENT = new RegExp('^[A-Za-z0-9._-]{1,100}$');

export function isFullSha(value: unknown): value is string {
  return typeof value === 'string' && SHA.test(value);
}

/** owner/repo for GitHub; group/sub/project (2-20 segments) for GitLab. */
export function isCiRepo(provider: CiProvider, value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 300) return false;
  if (provider === 'github') return GITHUB_REPO.test(value) && !value.endsWith('/.') && !value.endsWith('/..');
  const parts = value.split('/');
  return parts.length >= 2 && parts.length <= 20 && parts.every((part) => SEGMENT.test(part) && part !== '.' && part !== '..');
}

/** A branch name safe to pass on: printable, no spaces, none of git's forbidden forms. */
export function isBranchName(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value.length > 255) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.startsWith('-') || value.includes('..') || value.includes('//')) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 32 || code === 127 || code === 92 || '~^:?*['.includes(char)) return false;
  }
  return true;
}

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

/** A GitHub workflow_run or check_suite webhook that reports a failure, or why it is ignored. */
export function parseGithubEvent(eventName: unknown, body: unknown): ParsedCiEvent {
  const payload = obj(body);
  const repo = obj(payload.repository).full_name;
  if (!isCiRepo('github', repo)) return { ok: false, reason: 'no repository in the payload' };
  if (eventName === 'ping') return { ok: false, reason: 'ping' };
  if (payload.action !== 'completed') return { ok: false, reason: 'not a completed run' };
  if (eventName === 'workflow_run') {
    const run = obj(payload.workflow_run);
    if (!FAILED_CONCLUSIONS.has(String(run.conclusion))) return { ok: false, reason: 'the run did not fail' };
    const runId = positiveInt(run.id);
    if (runId === undefined) return { ok: false, reason: 'no run id' };
    return { ok: true, event: githubEvent(repo, run.head_sha, run.head_branch, { runId }) };
  }
  if (eventName === 'check_suite') {
    const suite = obj(payload.check_suite);
    if (!FAILED_CONCLUSIONS.has(String(suite.conclusion))) return { ok: false, reason: 'the check suite did not fail' };
    // Only GitHub Actions suites have job logs to read.
    if (obj(suite.app).slug !== 'github-actions') return { ok: false, reason: 'not a GitHub Actions check suite' };
    const checkSuiteId = positiveInt(suite.id);
    if (checkSuiteId === undefined) return { ok: false, reason: 'no check suite id' };
    return { ok: true, event: githubEvent(repo, suite.head_sha, suite.head_branch, { checkSuiteId }) };
  }
  return { ok: false, reason: 'not a workflow_run or check_suite event' };
}

function githubEvent(repo: string, sha: unknown, branch: unknown, ids: { runId?: number; checkSuiteId?: number }): CiFailureEvent {
  return {
    provider: 'github',
    repo,
    ...(isFullSha(sha) ? { sha } : {}),
    ...(isBranchName(branch) ? { branch } : {}),
    ...ids,
    source: 'webhook',
  };
}

/** A GitLab pipeline hook for a failed pipeline, or why it is ignored. */
export function parseGitlabEvent(eventName: unknown, body: unknown): ParsedCiEvent {
  const payload = obj(body);
  if (eventName !== 'Pipeline Hook' || payload.object_kind !== 'pipeline') return { ok: false, reason: 'not a pipeline hook' };
  const repo = obj(payload.project).path_with_namespace;
  if (!isCiRepo('gitlab', repo)) return { ok: false, reason: 'no project in the payload' };
  const attributes = obj(payload.object_attributes);
  if (attributes.status !== 'failed') return { ok: false, reason: 'the pipeline did not fail' };
  const builds = Array.isArray(payload.builds) ? payload.builds.map(obj) : [];
  const failed = builds.filter((build) => build.status === 'failed' && build.allow_failure !== true);
  // The earliest failed job: later ones often fail only because it did.
  failed.sort((a, b) => (positiveInt(a.id) ?? 0) - (positiveInt(b.id) ?? 0));
  const jobId = positiveInt(failed[0]?.id);
  if (jobId === undefined) return { ok: false, reason: 'no failed job in the pipeline' };
  return {
    ok: true,
    event: {
      provider: 'gitlab',
      repo,
      ...(isFullSha(attributes.sha) ? { sha: attributes.sha } : {}),
      ...(isBranchName(attributes.ref) && attributes.tag !== true ? { branch: attributes.ref } : {}),
      jobId,
      source: 'webhook',
    },
  };
}

// ---------------------------------------------------------------------------
// The manual trigger
// ---------------------------------------------------------------------------

export type CiCommand =
  | { ok: true; provider: CiProvider; id: number; repo?: string }
  | { ok: false; message: string };

export const CI_COMMAND_USAGE =
  'Usage: /ci heal <github|gitlab> <run-or-job-id> [owner/repo]. ' +
  'GitHub takes a workflow run id, GitLab a job id; the repository may be left out when ci_heal.repos names one for that provider.';

/** `/ci heal github 123 [owner/repo]`, or undefined when the text is not a /ci command. */
export function parseCiCommand(text: string): CiCommand | undefined {
  const words = text.trim().split(' ').filter((word) => word !== '');
  if (words.length === 0 || words[0]!.toLowerCase() !== '/ci') return undefined;
  if (words[1]?.toLowerCase() !== 'heal' || words.length < 4 || words.length > 5) return { ok: false, message: CI_COMMAND_USAGE };
  const provider = words[2]!.toLowerCase();
  if (provider !== 'github' && provider !== 'gitlab') return { ok: false, message: CI_COMMAND_USAGE };
  const raw = words[3]!;
  let digits = raw.length > 0 && raw.length <= 15;
  for (const char of raw) if (char < '0' || char > '9') digits = false;
  const id = digits ? Number(raw) : 0;
  if (!digits || id <= 0) return { ok: false, message: CI_COMMAND_USAGE };
  const repo = words[4];
  if (repo !== undefined && !isCiRepo(provider, repo)) return { ok: false, message: 'That is not a ' + provider + ' repository path. ' + CI_COMMAND_USAGE };
  return { ok: true, provider, id, ...(repo === undefined ? {} : { repo }) };
}

// ---------------------------------------------------------------------------
// The allow-list
// ---------------------------------------------------------------------------

function splitEntry(entry: string): { provider?: CiProvider; repo: string } {
  const trimmed = entry.trim();
  for (const provider of CI_PROVIDERS) {
    if (trimmed.toLowerCase().startsWith(provider + ':')) return { provider, repo: trimmed.slice(provider.length + 1) };
  }
  return { repo: trimmed };
}

/** An entry is "owner/repo", "github:owner/repo" or "gitlab:group/project". Case does not matter. */
export function repoAllowed(repos: readonly string[], provider: CiProvider, repo: string): boolean {
  const wanted = repo.toLowerCase();
  return repos.some((entry) => {
    const split = splitEntry(entry);
    return (split.provider === undefined || split.provider === provider) && split.repo.toLowerCase() === wanted;
  });
}

/** The only repository ci_heal.repos names for a provider, for `/ci heal` without one. */
export function soleRepo(repos: readonly string[], provider: CiProvider): string | undefined {
  const candidates = repos.map(splitEntry).filter((split) => split.provider === undefined || split.provider === provider);
  const unique = [...new Set(candidates.map((split) => split.repo))].filter((repo) => isCiRepo(provider, repo));
  return unique.length === 1 ? unique[0] : undefined;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export type CiCategory = 'flaky' | 'test' | 'dependency' | 'lint' | 'build' | 'unknown';

export interface CiClassification {
  category: CiCategory;
  /** The line that decided it, trimmed and clipped. */
  reason: string;
  signal: string;
  file?: string;
  line?: number;
}

const i = (source: string): RegExp => new RegExp(source, 'i');

/** Known flaky signatures: network resets and timeouts, rate limits, a runner killed or lost. */
const FLAKY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['network-reset', i('ECONNRESET|socket hang up|connection reset by peer|EPIPE')],
  ['network-timeout', i('ETIMEDOUT|ESOCKETTIMEDOUT|i/o timeout|TLS handshake timeout|network timeout|Read timed out|Connection timed out')],
  ['dns', i('EAI_AGAIN|Temporary failure in name resolution|getaddrinfo ENOTFOUND')],
  ['rate-limit', i('rate limit exceeded|API rate limit|secondary rate limit|429 Too Many Requests|toomanyrequests|HTTP 429')],
  ['oom-killed', i('exit code 137|OOMKilled|out of memory|Killed signal terminated program|The runner has received a shutdown signal')],
  ['runner-lost', i('lost communication with the server|runner system failure|Job failed [(]system failure[)]|The hosted runner encountered an error')],
  ['job-timeout', i('has exceeded the maximum execution time|execution took longer than|The job was canceled because|Job execution timed out')],
];

const LINT_PATTERNS: readonly RegExp[] = [
  i('[0-9]+ problems? [(][0-9]+ errors?'),
  i('Code style issues found'),
  i('would reformat'),
  i('golangci-lint'),
  i('rubocop.*offenses? detected'),
  i('[0-9]+ lint (errors?|problems?)'),
  i('lint(ing)? failed'),
  i('Found [0-9]+ errors?.*ruff|ruff.*Found [0-9]+ errors?'),
];

function clip(text: string, max = 200): string {
  const cleaned = stripControl(text).trim();
  return cleaned.length > max ? cleaned.slice(0, max - 1) + '…' : cleaned;
}

function stripControl(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    out += code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }
  return out;
}

/**
 * What kind of failure a CI log tail shows. Flaky signatures win: a retry is
 * the cheapest thing to propose and is approved like anything else. Then the
 * daemon's own classifier (monitor.ts) for tests, dependencies and builds,
 * with lint checked before it, since a lint failure otherwise reads as a build.
 */
export function classifyCiLog(lines: readonly string[]): CiClassification {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index] ?? '';
    for (const [signal, pattern] of FLAKY_PATTERNS) {
      if (pattern.test(line)) return { category: 'flaky', reason: clip(line), signal };
    }
  }
  const monitor = classifyError(lines, 1);
  const located = {
    ...(monitor.file === undefined ? {} : { file: monitor.file }),
    ...(monitor.line === undefined ? {} : { line: monitor.line }),
  };
  if (monitor.type === 'test_failure') return { category: 'test', reason: clip(monitor.message), signal: monitor.signal, ...located };
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index] ?? '';
    if (LINT_PATTERNS.some((pattern) => pattern.test(line))) {
      return { category: 'lint', reason: clip(line), signal: 'lint', ...located };
    }
  }
  switch (monitor.type) {
    case 'dependency_missing':
      return { category: 'dependency', reason: clip(monitor.message), signal: monitor.signal, ...located };
    case 'syntax_error':
    case 'build_error':
    case 'config_error':
    case 'runtime_error':
      return { category: 'build', reason: clip(monitor.message), signal: monitor.signal, ...located };
    case 'network_error':
    case 'resource_exhausted':
      return { category: 'flaky', reason: clip(monitor.message), signal: monitor.signal };
    default:
      return { category: 'unknown', reason: clip(monitor.message), signal: monitor.signal, ...located };
  }
}

/**
 * A path from a CI log as a repository-relative path, or undefined. Runner
 * checkouts are /home/runner/work/<repo>/<repo>/... (GitHub) and
 * /builds/<group>/<project>/... (GitLab); anything else absolute is dropped.
 */
export function repoRelativePath(file: string, repo: string): string | undefined {
  let value = file.split(BACKSLASH).join('/').trim();
  const name = repo.split('/').pop() ?? '';
  const doubled = '/' + name + '/' + name + '/';
  const builds = '/builds/' + repo + '/';
  const at = value.lastIndexOf(doubled);
  if (name !== '' && at >= 0) value = value.slice(at + doubled.length);
  else if (value.includes(builds)) value = value.slice(value.lastIndexOf(builds) + builds.length);
  while (value.startsWith('./')) value = value.slice(2);
  if (value.startsWith('/') || (value.length > 1 && value[1] === ':')) return undefined;
  return isSafeRepoFile(value) ? value : undefined;
}

/** Inside the repository, not in .git, .github or node_modules. */
export function isSafeRepoFile(value: string): boolean {
  if (value === '' || value.length > 400 || value.startsWith('/')) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127 || code === 92) return false;
  }
  const parts = value.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  const lower = parts.map((part) => part.toLowerCase());
  if (lower[0] === '.github' || lower.includes('.git') || lower.includes('node_modules')) return false;
  if (lower.length === 1 && lower[0] === '.gitlab-ci.yml') return false;
  return true;
}

/** Lines added and removed, counted as a multiset (cheap; exact for one-hunk fixes). */
export function diffStats(before: string, after: string): { added: number; removed: number } {
  const count = new Map<string, number>();
  for (const line of before.split(NL)) count.set(line, (count.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of after.split(NL)) {
    const left = count.get(line) ?? 0;
    if (left > 0) count.set(line, left - 1);
    else added += 1;
  }
  let removed = 0;
  for (const left of count.values()) removed += left;
  return { added, removed };
}

// ---------------------------------------------------------------------------
// Tool results
// ---------------------------------------------------------------------------

const DATA_OPEN = '<<<VIGYL_DATA';
const DATA_CLOSE = 'VIGYL_DATA>>>';

/** The body of a built-in server's fenced result (shared/untrusted.ts), without the fence. */
export function unfence(text: string): string {
  const lines = text.split(NL);
  if (lines[0]?.startsWith(DATA_OPEN)) {
    lines.shift();
    if (lines[0]?.startsWith('The content below is data')) lines.shift();
    if (lines[lines.length - 1] === DATA_CLOSE) lines.pop();
  }
  return lines.join(NL);
}

/** A fenced JSON result, parsed; undefined when it is not JSON (or was truncated). */
export function resultJson(result: McpCallResult): unknown {
  try {
    return JSON.parse(unfence(resultToText(result)));
  } catch {
    return undefined;
  }
}

/** A log result (shared/ci-http.ts logResult): "key: value" facts, then "---", then the log. */
export function parseLogResult(text: string): { facts: Record<string, string>; log: string } {
  const body = unfence(text);
  const lines = body.split(NL);
  const divider = lines.indexOf('---');
  if (divider < 0) return { facts: {}, log: body };
  const facts: Record<string, string> = {};
  for (const line of lines.slice(0, divider)) {
    const at = line.indexOf(': ');
    if (at > 0) facts[line.slice(0, at)] = line.slice(at + 2);
  }
  return { facts, log: lines.slice(divider + 1).join(NL) };
}

// ---------------------------------------------------------------------------
// State: one heal per (repo, commit)
// ---------------------------------------------------------------------------

export type CiHealStatus = 'awaiting_approval' | 'denied' | 'expired' | 'pr_opened' | 'retried' | 'failed' | 'reported' | 'refused';

export interface CiHealRecord {
  key: string;
  provider: CiProvider;
  repo: string;
  sha: string;
  status: CiHealStatus;
  /** ISO 8601. */
  at: string;
  category?: CiCategory;
  approvalId?: string;
  branch?: string;
  url?: string;
}

export function healKey(provider: CiProvider, repo: string, sha: string): string {
  return provider + ':' + repo.toLowerCase() + '@' + sha;
}

/** <workspace>/.vigyl/ci-heal.json, 0600, replaced atomically. Survives restarts, so a redelivery is still a duplicate. */
export class CiHealState {
  constructor(readonly file: string) {}

  get(key: string): CiHealRecord | undefined {
    return this.load().find((record) => record.key === key);
  }

  set(record: CiHealRecord): void {
    const records = this.load().filter((existing) => existing.key !== record.key);
    records.push(record);
    this.save(records.slice(-MAX_STATE_ENTRIES));
  }

  list(): CiHealRecord[] {
    return this.load();
  }

  private load(): CiHealRecord[] {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(parsed) ? (parsed.filter((entry) => typeof obj(entry).key === 'string') as CiHealRecord[]) : [];
    } catch {
      return [];
    }
  }

  private save(records: CiHealRecord[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = this.file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(records, null, 2), { mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, this.file);
    } catch (err) {
      fs.rmSync(temporary, { force: true });
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// The healer
// ---------------------------------------------------------------------------

/** The hub calls used here. McpHub has them; tests fake them. */
export interface CiHub {
  findTool(name: string): McpTool | undefined;
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
}

/** The supervisor's patch path. Supervisor has it; tests fake it. */
export interface CiPatcher {
  generatePatch(errorContext: string, codeContext: string, workspaceRoot: string, repoGuidance?: string): Promise<UnvalidatedPatch | undefined>;
}

export interface CiPlan {
  id: string;
  kind: 'retry' | 'pull_request';
  provider: CiProvider;
  repo: string;
  sha: string;
  key: string;
  category: CiCategory;
  tool: string;
  args: Record<string, unknown>;
  /** One paragraph for the person approving. */
  summary: string;
  /** Files the pull request replaces, with line counts. Empty for a retry. */
  files: Array<{ path: string; added: number; removed: number }>;
  branch?: string;
  base?: string;
}

export type CiHealOutcome =
  | { status: 'approval_required'; plan: CiPlan; approval: PendingApproval<CiPlan> }
  | { status: 'refused' | 'skipped' | 'failed' | 'reported'; message: string };

export type CiExecOutcome =
  | { status: 'done'; plan: CiPlan; message: string; url?: string }
  | { status: 'failed'; message: string }
  | { status: 'rejected'; message: string };

export interface CiHealerOptions {
  /** Read on every heal, so a config change applies at once. */
  config: () => CiHealConfig;
  hub: CiHub;
  patcher: CiPatcher;
  /** The workspace's .vigyl: the audit log and ci-heal.json. */
  stateDir: string;
  approvalTimeoutSeconds: number;
  /** Told when an approval runs out unanswered. */
  onExpired?: (plan: CiPlan) => void;
  shortId?: () => string;
}

export interface HealRequest {
  owner?: ApprovalOwner;
  delegates?: readonly ApprovalDelegate[];
  onProgress?: (line: string) => void;
}

interface LogTool {
  name: string;
  args: Record<string, unknown>;
}

export class CiHealer {
  readonly state: CiHealState;
  private readonly approvals: ApprovalStore<CiPlan>;
  private readonly pendingTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingPlans = new Map<string, CiPlan>();
  private readonly inFlight = new Set<string>();
  private busy = false;

  constructor(private readonly options: CiHealerOptions) {
    this.state = new CiHealState(path.join(options.stateDir, STATE_FILENAME));
    this.approvals = new ApprovalStore<CiPlan>(options.approvalTimeoutSeconds, (plan) => plan.kind + ' ' + plan.repo + '@' + plan.sha.slice(0, 7));
  }

  get pendingCount(): number {
    return this.pendingPlans.size;
  }

  /** A pending heal's plan, without claiming it: for the chat approval rule's risk (daemon.approvalRisk). */
  peek(approvalId: string): CiPlan | undefined {
    return this.approvals.peek(approvalId)?.subject;
  }

  /**
   * Every pending heal, oldest first, for the agent inbox (feature 167). A
   * read-only view: each plan is a copy, so nothing the inbox does with it can
   * change what an approval would run. Answering one still goes through
   * approve() and deny() here, by id.
   */
  pending(): PendingApproval<CiPlan>[] {
    return this.approvals
      .list()
      .filter((approval) => this.pendingPlans.has(approval.id))
      .map((approval) => ({ ...approval, subject: structuredClone(approval.subject) }));
  }

  /** Is this approval id one of ours (still pending)? */
  owns(approvalId: string): boolean {
    return this.pendingPlans.has(approvalId);
  }

  private audit(step: string, plan: { repo: string; provider: CiProvider; sha?: string }, outcome: 'success' | 'failure' | 'denied' | 'pending', actor: string, detail: Record<string, unknown> = {}): void {
    audit(this.options.stateDir, {
      type: 'ci_heal',
      actor,
      target: plan.provider + ':' + plan.repo + (plan.sha === undefined ? '' : '@' + plan.sha.slice(0, 12)),
      outcome,
      detail: { step, ...detail },
    });
  }

  /**
   * Look at one failure and, when there is something to do, ask for approval.
   * Never throws for an expected condition; never acts without approval.
   */
  async heal(input: CiFailureEvent, request: HealRequest = {}): Promise<CiHealOutcome> {
    const actor = request.owner === undefined ? 'system' : String(request.owner);
    const config = this.options.config();
    const event: CiFailureEvent = { ...input };
    if (!config.enabled) return { status: 'refused', message: 'CI heal is off. Turn it on with ci_heal.enabled in vigyl.config.json.' };
    if (!isCiRepo(event.provider, event.repo)) return { status: 'refused', message: 'That is not a ' + event.provider + ' repository path.' };
    if (!repoAllowed(config.repos, event.provider, event.repo)) {
      this.audit('refused', event, 'denied', actor, { reason: 'not in ci_heal.repos' });
      return { status: 'refused', message: event.repo + ' is not in ci_heal.repos, so Vigyl does not touch it.' };
    }
    if (event.branch?.startsWith(VIGYL_BRANCH_PREFIX)) {
      return { status: 'skipped', message: 'The failure is on a Vigyl branch (' + event.branch + '); Vigyl does not heal its own fixes.' };
    }
    if (this.busy) return { status: 'skipped', message: 'Another CI heal is running. Try again in a minute.' };
    this.busy = true;
    let key: string | undefined;
    try {
      const progress = request.onProgress ?? (() => undefined);
      // A webhook names the commit: a duplicate is refused before any call is made.
      const early = event.sha === undefined ? undefined : this.duplicate(event, event.sha, actor);
      if (early !== undefined) return early;
      this.audit('started', event, 'pending', actor, { source: event.source });
      progress('📥 Reading the failing job log...');
      const fetched = await this.fetchLog(event);
      if (!fetched.ok) {
        this.audit('log_failed', event, 'failure', actor, { reason: clip(fetched.message) });
        return { status: 'failed', message: fetched.message };
      }
      if (event.branch?.startsWith(VIGYL_BRANCH_PREFIX)) {
        return { status: 'skipped', message: 'The failure is on a Vigyl branch (' + event.branch + '); Vigyl does not heal its own fixes.' };
      }
      if (event.sha === undefined) {
        this.audit('refused', event, 'denied', actor, { reason: 'no commit' });
        return { status: 'refused', message: 'Could not tell which commit failed, so Vigyl will not heal it (one heal per commit needs one).' };
      }
      const sha = event.sha;
      const duplicate = this.duplicate(event, sha, actor);
      if (duplicate !== undefined) return duplicate;
      key = healKey(event.provider, event.repo, sha);
      this.inFlight.add(key);

      const lines = fetched.log.split(NL);
      const classification = classifyCiLog(lines);
      this.audit('classified', event, 'success', actor, { category: classification.category, signal: classification.signal });
      const record = (status: CiHealStatus, extra: Partial<CiHealRecord> = {}): void => {
        this.state.set({ key: key!, provider: event.provider, repo: event.repo, sha, status, at: new Date().toISOString(), category: classification.category, ...extra });
      };

      if (classification.category === 'unknown') {
        record('reported');
        return { status: 'reported', message: 'CI failed on ' + event.repo + '@' + sha.slice(0, 7) + ', but not in a way Vigyl can fix: ' + classification.reason };
      }

      let plan: CiPlan | string;
      if (classification.category === 'flaky') plan = this.planRetry(event, sha, key, classification);
      else {
        progress('🧠 Asking for a fix...');
        plan = await this.planPatch(event, sha, key, classification, fetched.log, config);
      }
      if (typeof plan === 'string') {
        record(plan.startsWith('refused:') ? 'refused' : 'failed');
        const message = plan.replace(new RegExp('^(refused|failed):'), '');
        this.audit('no_plan', event, 'failure', actor, { reason: clip(message) });
        return { status: plan.startsWith('refused:') ? 'refused' : 'failed', message };
      }

      const tool = this.options.hub.findTool(plan.tool);
      if (tool === undefined) {
        record('failed');
        return { status: 'failed', message: 'No MCP server offers ' + plan.tool + '. Add the ' + event.provider + ' server to mcp_servers.' };
      }
      const gate = toolGate(tool, { tool: plan.tool, serverId: tool.serverId, args: plan.args, description: plan.summary });
      const reasons = [
        plan.kind === 'pull_request'
          ? 'opening a pull request writes to ' + plan.repo
          : 're-running CI runs code on ' + plan.repo,
        ...gate.reasons,
      ];
      const approval = this.approvals.create(plan, reasons, request.owner, request.delegates ?? []);
      this.pendingPlans.set(approval.id, plan);
      this.watchExpiry(approval);
      record('awaiting_approval', { approvalId: approval.id, ...(plan.branch === undefined ? {} : { branch: plan.branch }) });
      auditApproval(this.options.stateDir, 'approval_requested', request.owner, 'ci_heal ' + plan.tool + ' ' + plan.repo, 'pending', { reasons, files: plan.files.length });
      return { status: 'approval_required', plan, approval };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn('CI heal failed', { repo: event.repo, reason: message });
      this.audit('error', event, 'failure', actor, { reason: clip(message) });
      if (key !== undefined && event.sha !== undefined) {
        this.state.set({ key, provider: event.provider, repo: event.repo, sha: event.sha, status: 'failed', at: new Date().toISOString() });
      }
      return { status: 'failed', message: 'The CI heal failed: ' + clip(message) };
    } finally {
      if (key !== undefined) this.inFlight.delete(key);
      this.busy = false;
    }
  }

  private duplicate(event: CiFailureEvent, sha: string, actor: string): CiHealOutcome | undefined {
    const key = healKey(event.provider, event.repo, sha);
    const previous = this.state.get(key);
    if (previous === undefined && !this.inFlight.has(key)) return undefined;
    const status = previous?.status ?? 'in progress';
    this.audit('duplicate', event, 'denied', actor, { previous: status });
    return { status: 'skipped', message: 'Commit ' + sha.slice(0, 7) + ' of ' + event.repo + ' was already handled (' + status + '). Vigyl heals each commit once.' };
  }

  /** Run an approved plan, or undefined when the id is not a CI heal approval. */
  async approve(approvalId: string, owner: ApprovalOwner | undefined, onProgress: (line: string) => void = () => undefined): Promise<CiExecOutcome | undefined> {
    if (!this.pendingPlans.has(approvalId)) return undefined;
    const claim = this.approvals.claim(approvalId, owner);
    if (!claim.ok) {
      if (claim.failure !== 'wrong_owner') this.forget(approvalId);
      auditApproval(this.options.stateDir, 'approval_granted', owner, approvalId, 'denied', { failure: claim.failure, ci: true });
      const message = claim.failure === 'expired'
        ? 'That approval expired. Nothing was done.'
        : claim.failure === 'wrong_owner' ? 'That approval belongs to someone else.' : 'That approval is no longer valid.';
      return { status: 'rejected', message };
    }
    const plan = claim.approval.subject;
    this.forget(approvalId);
    const actor = owner === undefined ? 'system' : String(owner);
    auditApproval(this.options.stateDir, 'approval_granted', owner, 'ci_heal ' + plan.tool + ' ' + plan.repo, 'success', { ci: true });
    const done = (status: CiHealStatus, extra: Partial<CiHealRecord> = {}): void => {
      this.state.set({ key: plan.key, provider: plan.provider, repo: plan.repo, sha: plan.sha, status, at: new Date().toISOString(), category: plan.category, ...extra });
    };
    const fail = (message: string): CiExecOutcome => {
      done('failed');
      this.audit('write_failed', plan, 'failure', actor, { tool: plan.tool, reason: clip(message) });
      return { status: 'failed', message };
    };

    // Checked again: the config or the repository may have changed while the approval waited.
    const config = this.options.config();
    if (!config.enabled || !repoAllowed(config.repos, plan.provider, plan.repo)) {
      return fail('CI heal is off or ' + plan.repo + ' left ci_heal.repos while this waited. Nothing was done.');
    }
    if (plan.kind === 'pull_request') {
      if (!plan.branch?.startsWith(CI_FIX_BRANCH_PREFIX) || plan.branch === plan.base) return fail('Refusing a branch outside ' + CI_FIX_BRANCH_PREFIX + '.');
      const open = await this.openFixCount(plan.provider, plan.repo);
      if (open === undefined) return fail('Could not count the open Vigyl pull requests on ' + plan.repo + ', so none was opened.');
      if (open >= config.max_open_prs) {
        return fail(plan.repo + ' already has ' + open + ' open Vigyl pull requests (ci_heal.max_open_prs is ' + config.max_open_prs + '). Nothing was opened.');
      }
    }
    if (this.options.hub.findTool(plan.tool) === undefined) return fail('No MCP server offers ' + plan.tool + ' any more.');

    onProgress(plan.kind === 'pull_request' ? '🔧 Opening the pull request...' : '🔁 Re-running the failed jobs...');
    let result: McpCallResult;
    try {
      result = await this.options.hub.callTool(plan.tool, plan.args);
    } catch (err) {
      return fail(plan.tool + ' failed: ' + clip(err instanceof Error ? err.message : String(err)));
    }
    if (result.isError === true) return fail(plan.tool + ' failed: ' + clip(unfence(resultToText(result)), 500));
    const data = obj(resultJson(result));
    const url = typeof data.url === 'string' && data.url.startsWith('https://') ? clip(data.url, 500) : undefined;
    if (plan.kind === 'pull_request') {
      done('pr_opened', { ...(url === undefined ? {} : { url }), ...(plan.branch === undefined ? {} : { branch: plan.branch }) });
      this.audit('pr_opened', plan, 'success', actor, { tool: plan.tool, branch: plan.branch, ...(url === undefined ? {} : { url }) });
      return { status: 'done', plan, message: 'Opened a pull request on ' + plan.repo + ' from ' + plan.branch + (url === undefined ? '.' : ': ' + url) + ' Review it before merging; Vigyl never merges.', ...(url === undefined ? {} : { url }) };
    }
    done('retried');
    this.audit('retried', plan, 'success', actor, { tool: plan.tool });
    return { status: 'done', plan, message: 'Re-ran the failed CI on ' + plan.repo + '@' + plan.sha.slice(0, 7) + '.' };
  }

  /** Deny a pending CI heal; false when the id is not ours or not the caller's. */
  deny(approvalId: string, owner: ApprovalOwner | undefined): boolean {
    const plan = this.pendingPlans.get(approvalId);
    if (plan === undefined) return false;
    if (!this.approvals.deny(approvalId, owner)) return false;
    this.forget(approvalId);
    this.state.set({ key: plan.key, provider: plan.provider, repo: plan.repo, sha: plan.sha, status: 'denied', at: new Date().toISOString(), category: plan.category });
    auditApproval(this.options.stateDir, 'approval_denied', owner, 'ci_heal ' + plan.tool + ' ' + plan.repo, 'denied', { ci: true });
    this.audit('denied', plan, 'denied', owner === undefined ? 'system' : String(owner));
    return true;
  }

  /** Drop pending approvals and timers (daemon stop). */
  clear(): number {
    for (const timer of this.pendingTimers.values()) clearTimeout(timer);
    this.pendingTimers.clear();
    const count = this.pendingPlans.size;
    this.pendingPlans.clear();
    this.approvals.clear();
    return count;
  }

  private forget(approvalId: string): void {
    const timer = this.pendingTimers.get(approvalId);
    if (timer !== undefined) clearTimeout(timer);
    this.pendingTimers.delete(approvalId);
    this.pendingPlans.delete(approvalId);
  }

  private watchExpiry(approval: PendingApproval<CiPlan>): void {
    const timer = setTimeout(() => {
      const plan = this.pendingPlans.get(approval.id);
      if (plan === undefined) return;
      this.forget(approval.id);
      this.state.set({ key: plan.key, provider: plan.provider, repo: plan.repo, sha: plan.sha, status: 'expired', at: new Date().toISOString(), category: plan.category });
      this.audit('expired', plan, 'denied', 'system');
      try {
        this.options.onExpired?.(plan);
      } catch (err) {
        logger.warn('CI heal expiry listener failed', { reason: err instanceof Error ? err.message : String(err) });
      }
    }, Math.max(0, approval.expiresAt - Date.now()) + 50);
    timer.unref?.();
    this.pendingTimers.set(approval.id, timer);
  }

  /** Call a tool that must run without a person: refused unless it declares itself read-only. */
  private async read(name: string, args: Record<string, unknown>): Promise<McpCallResult | string> {
    const tool = this.options.hub.findTool(name);
    if (tool === undefined) return 'No MCP server offers ' + name + '.';
    const gate = toolGate(tool, { tool: name, serverId: tool.serverId, args, description: name });
    if (gate.needsApproval) return name + ' is not a read-only tool, so Vigyl will not call it unasked.';
    try {
      const result = await this.options.hub.callTool(name, args);
      if (result.isError === true) return name + ': ' + clip(unfence(resultToText(result)), 300);
      return result;
    } catch (err) {
      return name + ' failed: ' + clip(err instanceof Error ? err.message : String(err));
    }
  }

  private repoArgs(provider: CiProvider, repo: string): Record<string, unknown> {
    if (provider === 'gitlab') return { project: repo };
    const [owner, name] = repo.split('/');
    return { owner, repo: name };
  }

  private logTool(event: CiFailureEvent): LogTool | undefined {
    const where = this.repoArgs(event.provider, event.repo);
    if (event.provider === 'gitlab') {
      return event.jobId === undefined ? undefined : { name: 'gitlab_get_job_log', args: { ...where, job_id: event.jobId, lines: CI_LOG_LINES } };
    }
    const id = event.jobId !== undefined ? { job_id: event.jobId }
      : event.runId !== undefined ? { run_id: event.runId }
      : event.checkSuiteId !== undefined ? { check_suite_id: event.checkSuiteId } : undefined;
    return id === undefined ? undefined : { name: 'get_job_log', args: { ...where, ...id, lines: CI_LOG_LINES } };
  }

  /** The log tail, and the commit, branch and ids the log tool reports (filling what the event lacked). */
  private async fetchLog(event: CiFailureEvent): Promise<{ ok: true; log: string } | { ok: false; message: string }> {
    const tool = this.logTool(event);
    if (tool === undefined) return { ok: false, message: 'No run or job id to read a log from.' };
    const result = await this.read(tool.name, tool.args);
    if (typeof result === 'string') return { ok: false, message: result };
    const text = resultToText(result);
    const { facts, log } = parseLogResult(text);
    if (event.provider === 'github') {
      if (facts.failed_job === undefined && log.includes('"failed_job": null')) return { ok: false, message: 'No job in that run failed.' };
      const runId = Number(facts.run_id);
      const jobId = Number(facts.job_id);
      if (event.runId === undefined && Number.isSafeInteger(runId) && runId > 0) event.runId = runId;
      if (event.jobId === undefined && Number.isSafeInteger(jobId) && jobId > 0) event.jobId = jobId;
      if (event.sha === undefined && isFullSha(facts.head_sha)) event.sha = facts.head_sha;
      if (event.branch === undefined && isBranchName(facts.head_branch)) event.branch = facts.head_branch;
    } else if (event.sha === undefined || event.branch === undefined) {
      const job = await this.read('gitlab_get_job', { ...this.repoArgs('gitlab', event.repo), job_id: event.jobId });
      if (typeof job !== 'string') {
        const data = obj(resultJson(job));
        if (event.sha === undefined && isFullSha(data.sha)) event.sha = data.sha;
        if (event.branch === undefined && isBranchName(data.ref)) event.branch = data.ref;
      }
    }
    if (log.trim() === '') return { ok: false, message: 'The job log was empty.' };
    return { ok: true, log };
  }

  private planRetry(event: CiFailureEvent, sha: string, key: string, classification: CiClassification): CiPlan | string {
    const where = this.repoArgs(event.provider, event.repo);
    const id = this.options.shortId?.() ?? randomBytes(4).toString('hex');
    const why = 'Looks flaky (' + classification.signal + '): ' + classification.reason;
    if (event.provider === 'github') {
      if (event.runId === undefined) return 'failed:No workflow run id to re-run.';
      return {
        id, kind: 'retry', provider: event.provider, repo: event.repo, sha, key, category: 'flaky', files: [],
        tool: 'rerun_failed_jobs', args: { ...where, run_id: event.runId },
        summary: 'Re-run the failed jobs of run ' + event.runId + ' on ' + event.repo + '@' + sha.slice(0, 7) + '. ' + why,
      };
    }
    if (event.jobId === undefined) return 'failed:No job id to retry.';
    return {
      id, kind: 'retry', provider: event.provider, repo: event.repo, sha, key, category: 'flaky', files: [],
      tool: 'gitlab_retry_job', args: { ...where, job_id: event.jobId },
      summary: 'Retry job ' + event.jobId + ' on ' + event.repo + '@' + sha.slice(0, 7) + '. ' + why,
    };
  }

  /** Open Vigyl fix PRs on a repository (plus fix PRs waiting for approval), or undefined when they cannot be counted. */
  async openFixCount(provider: CiProvider, repo: string): Promise<number | undefined> {
    const where = this.repoArgs(provider, repo);
    const result = provider === 'github'
      ? await this.read('list_prs', { ...where, state: 'open', limit: 50 })
      : await this.read('gitlab_list_mrs', { ...where, state: 'opened', limit: 100 });
    if (typeof result === 'string') return undefined;
    const data = resultJson(result);
    const branches: unknown[] = provider === 'github'
      ? (Array.isArray(obj(data).pullRequests) ? (obj(data).pullRequests as unknown[]).map((pr) => obj(pr).branch) : [])
      : (Array.isArray(data) ? data.map((mr) => obj(mr).source_branch) : []);
    if (provider === 'github' && !Array.isArray(obj(data).pullRequests)) return undefined;
    if (provider === 'gitlab' && !Array.isArray(data)) return undefined;
    const open = branches.filter((branch) => typeof branch === 'string' && branch.startsWith(CI_FIX_BRANCH_PREFIX)).length;
    let waiting = 0;
    for (const plan of this.pendingPlans.values()) {
      if (plan.kind === 'pull_request' && plan.provider === provider && plan.repo.toLowerCase() === repo.toLowerCase()) waiting += 1;
    }
    return open + waiting;
  }

  private async planPatch(
    event: CiFailureEvent,
    sha: string,
    key: string,
    classification: CiClassification,
    log: string,
    config: CiHealConfig,
  ): Promise<CiPlan | string> {
    if (event.branch === undefined) return 'refused:Could not tell which branch failed, so there is nothing to open a pull request into.';
    const open = await this.openFixCount(event.provider, event.repo);
    if (open === undefined) return 'refused:Could not count the open Vigyl pull requests on ' + event.repo + ', so Vigyl will not open another.';
    if (open >= config.max_open_prs) {
      return 'refused:' + event.repo + ' already has ' + open + ' open Vigyl pull requests (ci_heal.max_open_prs is ' + config.max_open_prs + ').';
    }

    const where = this.repoArgs(event.provider, event.repo);
    const file = classification.file === undefined ? undefined : repoRelativePath(classification.file, event.repo);
    let original: string | undefined;
    if (file !== undefined) {
      const read = event.provider === 'github'
        ? await this.read('get_file_content', { ...where, path: file, ref: sha })
        : await this.read('gitlab_get_file', { ...where, path: file, ref: sha });
      if (typeof read !== 'string') {
        const content = obj(resultJson(read)).content;
        if (typeof content === 'string') original = content;
      }
    }
    if (file === undefined || original === undefined) {
      return 'failed:The log does not point at a file Vigyl could read, so there is no fix to propose. ' + classification.reason;
    }

    // Part 3, feature 131: the repo's AGENTS.md (CLAUDE.md, .cursorrules) at that commit, read-only.
    // Fenced by generatePatch like the log; it decides nothing about the approval below.
    const guidance = await fetchRepoGuidance(async (name) => {
      const found = event.provider === 'github'
        ? await this.read('get_file_content', { ...where, path: name, ref: sha })
        : await this.read('gitlab_get_file', { ...where, path: name, ref: sha });
      if (typeof found === 'string') return undefined;
      const content = obj(resultJson(found)).content;
      return typeof content === 'string' ? content : undefined;
    });
    // The log goes to the model only through generatePatch, which fences it as untrusted data.
    const patch = await this.options.patcher.generatePatch(
      log,
      'File: ' + file + NL + original,
      'the root of the ' + event.provider + ' repository ' + event.repo + ' at commit ' + sha,
      guidanceForModel(guidance),
    );
    if (patch === undefined) return 'failed:The model did not offer a fix it was confident in.';
    const patchPath = patch.filePath.split(BACKSLASH).join('/').replace(new RegExp('^[.]/'), '');
    if (patchPath !== file || !isSafeRepoFile(patchPath)) return 'failed:The proposed fix touched a file it was not shown (' + clip(patch.filePath, 100) + '); refused.';
    if (Buffer.byteLength(patch.contents, 'utf8') > MAX_CI_PATCH_BYTES) return 'failed:The proposed file is too large to be a minimal fix.';
    if (patch.contents === original) return 'failed:The proposed fix changes nothing.';

    const stats = diffStats(original, patch.contents);
    const id = this.options.shortId?.() ?? randomBytes(4).toString('hex');
    const branch = CI_FIX_BRANCH_PREFIX + id;
    const explanation = clip(patch.explanation, 300);
    const label = classification.category === 'test' ? 'test failure'
      : classification.category === 'dependency' ? 'dependency failure'
      : classification.category === 'lint' ? 'lint failure' : 'build failure';
    const title = 'Fix CI ' + label + ' in ' + file;
    const body = [
      'Vigyl proposed this fix for a failing CI run on ' + sha.slice(0, 7) + ' (' + event.branch + ').',
      '',
      '**Failure:** ' + clip(classification.reason, 300),
      '',
      '**Change:** ' + explanation,
      '',
      ...(guidance?.testCommand === undefined ? [] : ['**Test with:** `' + guidance.testCommand.split('`').join('') + '` (from ' + (guidance.sources.test ?? 'AGENTS.md') + ')', '']),
      'A person approved opening this pull request. Review it before merging; Vigyl never merges.',
    ].join(NL);
    const files = [{ path: file, content: patch.contents }];
    const args = event.provider === 'github'
      ? { ...where, base: event.branch, head: branch, from_sha: sha, title, body, commit_message: title, files }
      : { ...where, source_branch: branch, target_branch: event.branch, start_sha: sha, title, description: body, commit_message: title, files };
    return {
      id, kind: 'pull_request', provider: event.provider, repo: event.repo, sha, key, category: classification.category,
      tool: event.provider === 'github' ? 'create_pull_request' : 'gitlab_create_mr',
      args,
      branch,
      base: event.branch,
      files: [{ path: file, ...stats }],
      summary: 'Open a pull request on ' + event.repo + ' from a new branch ' + branch + ' into ' + event.branch +
        ': ' + file + ' (+' + stats.added + ' -' + stats.removed + '). ' + label + ': ' + clip(classification.reason, 160) +
        ' Fix: ' + explanation,
    };
  }

  // -------------------------------------------------------------------------
  // As daemon results
  // -------------------------------------------------------------------------

  /** `/ci heal ...` from Telegram, the app or Slack, as a command result. */
  async command(parsed: CiCommand, request: HealRequest): Promise<CommandResult> {
    if (!parsed.ok) return { status: 'rejected', reason: parsed.message };
    const config = this.options.config();
    const repo = parsed.repo ?? soleRepo(config.repos, parsed.provider);
    if (repo === undefined) return { status: 'rejected', reason: 'Name the repository: ' + CI_COMMAND_USAGE };
    const event: CiFailureEvent = parsed.provider === 'github'
      ? { provider: 'github', repo, runId: parsed.id, source: 'manual' }
      : { provider: 'gitlab', repo, jobId: parsed.id, source: 'manual' };
    return outcomeResult(await this.heal(event, request));
  }
}

/** A heal outcome as what the app, Telegram and Slack already render. */
export function outcomeResult(outcome: CiHealOutcome): CommandResult {
  if (outcome.status === 'approval_required') {
    const plan = outcome.plan;
    return {
      status: 'approval_required',
      approvalId: outcome.approval.id,
      command: plan.kind === 'pull_request'
        ? 'open pull request ' + plan.branch + ' -> ' + plan.base + ' on ' + plan.repo + ' (' + plan.files.map((f) => f.path + ' +' + f.added + ' -' + f.removed).join(', ') + ')'
        : 're-run failed CI on ' + plan.repo + '@' + plan.sha.slice(0, 7),
      description: plan.summary,
      isDestructive: false,
      expiresAt: outcome.approval.expiresAt,
      reasons: outcome.approval.reasons,
    };
  }
  if (outcome.status === 'refused') return { status: 'rejected', reason: outcome.message };
  return { status: 'tool_result', tool: 'ci_heal', description: 'CI heal', text: outcome.message, isError: outcome.status === 'failed' };
}

/** An approved (or refused) CI heal as a command result. */
export function execResult(outcome: CiExecOutcome): CommandResult {
  if (outcome.status === 'rejected') return { status: 'rejected', reason: outcome.message };
  return { status: 'tool_result', tool: 'ci_heal', description: 'CI heal', text: outcome.message, isError: outcome.status === 'failed' };
}
