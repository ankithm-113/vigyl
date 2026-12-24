/**
 * `vigyl cluster` — one request, many servers (Month 10).
 *
 * A cluster is a named list of Vigyl servers. `run` sends the request to each
 * member's REST API (POST /v1/commands) with that member's own API key, and
 * follows a 202 by polling GET /v1/commands/<id>. The key goes only in the
 * Authorization header, never in a URL, and is read from the environment
 * variable the member names (key_env); it is never in the clusters file and is
 * masked in everything printed.
 *
 * The cluster CLI cannot approve anything. An API key never approves (see
 * docs/API.md), so a command that needs approval waits on each server for that
 * server's own people, on its phone or Telegram; this only reports it.
 *
 * What the Month 10 guide did and this does not: it imported the relay's token
 * issuer here (a signing secret on every operator machine), sent one shared
 * token to every member, in the query string, and had no approval story.
 */
import chalk from 'chalk';
import {
  ClusterStore,
  ClusterStoreError,
  VERSION,
  defaultClusterDir,
  looksLikeApiKey,
  type Cluster,
  type ClusterMember,
} from '@vigylx/daemon';

const NL = String.fromCharCode(10);
const DIGITS = new RegExp('^[0-9]{1,5}$');
/** cmd_ and 12 random bytes in base64url. */
const COMMAND_ID = new RegExp('^cmd_[A-Za-z0-9_-]{16}$');
/** Anything shaped like a Vigyl key, to mask even a key this run did not load. */
const KEY_LIKE = new RegExp('vgk_[A-Za-z0-9_-]{8,}', 'gi');
const MASK = 'vgk_****';

export const DEFAULT_PARALLEL = 4;
export const MAX_PARALLEL = 16;
export const DEFAULT_TIMEOUT_SECONDS = 300;
export const MAX_TIMEOUT_SECONDS = 3600;
export const DEFAULT_POLL_INTERVAL_MS = 2000;
/** The API holds a POST for up to 25 s before answering 202 running. */
export const POST_TIMEOUT_MS = 35_000;
export const GET_TIMEOUT_MS = 15_000;
/** The API refuses longer commands; checked here so nothing is sent. */
export const MAX_REQUEST_CHARS = 2000;
const MAX_BODY_BYTES = 1024 * 1024;
const OUTPUT_LINES = 5;
const OUTPUT_LINE_CHARS = 200;
const MESSAGE_CHARS = 300;
/** Consecutive failed polls before a member counts as unreachable. */
const MAX_POLL_FAILURES = 3;
const MAX_RATE_RETRIES = 3;

export interface ClusterCommandOptions {
  /** Where .vigyl/clusters.json lives; defaults to the config file's directory. */
  dir?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollIntervalMs?: number;
}

function storeFor(options: ClusterCommandOptions): ClusterStore {
  return new ClusterStore(options.dir ?? defaultClusterDir());
}

function fail(err: unknown): number {
  const message = err instanceof ClusterStoreError || err instanceof Error ? err.message : String(err);
  console.error(chalk.red('✗ ' + redactKeys(message, [])));
  return 1;
}

/** Mask every given key and anything else shaped like one. */
export function redactKeys(text: string, keys: readonly string[]): string {
  let out = text;
  for (const key of keys) {
    if (key.length >= 8) out = out.split(key).join(MASK);
  }
  return out.replace(KEY_LIKE, MASK);
}

/** Drop control characters a remote server might send (terminal escapes among them). */
function stripControls(text: string, keepNewlines: boolean): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code === 10 && keepNewlines) out += ch;
    else if (code === 9) out += ' ';
    else if (code < 32 || code === 127) out += code === 10 || code === 13 ? ' ' : '';
    else out += ch;
  }
  return out;
}

function oneLine(value: unknown, max = MESSAGE_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = stripControls(value, false).trim();
  if (text === '') return undefined;
  return text.length > max ? text.slice(0, max) + '…' : text;
}

function firstLines(value: unknown, maxLines = OUTPUT_LINES): string | undefined {
  if (typeof value !== 'string') return undefined;
  const lines = stripControls(value, true)
    .split(NL)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
    .slice(0, maxLines)
    .map((line) => (line.length > OUTPUT_LINE_CHARS ? line.slice(0, OUTPUT_LINE_CHARS) + '…' : line));
  return lines.length === 0 ? undefined : lines.join(NL);
}

// ---------------------------------------------------------------------------
// Managing clusters

export function clusterCreate(name: string, options: ClusterCommandOptions = {}): number {
  try {
    const store = storeFor(options);
    const cluster = store.create(name);
    console.log(chalk.green('✓ Created cluster ' + cluster.name));
    console.log(chalk.gray('  Stored in ' + store.file));
    console.log(chalk.gray('  Add a member: vigyl cluster add ' + cluster.name + ' <member> https://<server> --key-env <VAR>'));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function clusterAdd(
  clusterName: string,
  memberName: string,
  url: string,
  flags: { keyEnv?: string },
  options: ClusterCommandOptions = {},
): number {
  if (flags.keyEnv === undefined || flags.keyEnv.trim() === '') {
    console.error(chalk.red("✗ Give --key-env <VAR>: the name of the environment variable that holds this member's key."));
    return 1;
  }
  try {
    const store = storeFor(options);
    const member = store.addMember(clusterName, { name: memberName, url, key_env: flags.keyEnv.trim() });
    const env = options.env ?? process.env;
    console.log(chalk.green('✓ Added ' + member.name + ' (' + member.url + ') to ' + clusterName));
    console.log(chalk.gray('  Its key is read from $' + member.key_env + ' when you run; it is never stored in ' + store.file + '.'));
    if (env[member.key_env] === undefined || env[member.key_env] === '') {
      console.log(chalk.yellow('  $' + member.key_env + ' is not set in this shell yet. On ' + member.name + ', create a key:'));
      console.log(chalk.yellow('    vigyl api-key create cluster --scope commands:run --scope commands:read'));
      console.log(chalk.yellow('  and set it here (e.g. in your secret store or shell profile, not in a repository).'));
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function clusterRemoveMember(clusterName: string, memberName: string, options: ClusterCommandOptions = {}): number {
  try {
    if (!storeFor(options).removeMember(clusterName, memberName)) {
      console.error(chalk.red('✗ ' + clusterName + ' has no member named ' + memberName));
      return 1;
    }
    console.log(chalk.green('✓ Removed ' + memberName + ' from ' + clusterName + '. Revoke its key on that server if it is no longer needed.'));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function clusterList(options: ClusterCommandOptions = {}): number {
  try {
    const store = storeFor(options);
    const clusters = store.list();
    if (clusters.length === 0) {
      console.log(chalk.gray('No clusters. Run: vigyl cluster create <name>'));
      return 0;
    }
    console.log(chalk.white(clusters.length + ' cluster(s)') + chalk.gray('  ' + store.file));
    for (const cluster of clusters) {
      console.log('  ' + chalk.white(cluster.name) + chalk.gray('  ' + cluster.members.length + ' member(s)') +
        (cluster.members.length === 0 ? '' : '  ' + cluster.members.map((member) => member.name).join(', ')));
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function clusterShow(name: string, options: ClusterCommandOptions = {}): number {
  try {
    const cluster = storeFor(options).get(name);
    if (cluster === undefined) {
      console.error(chalk.red('✗ No cluster named ' + name));
      return 1;
    }
    const env = options.env ?? process.env;
    console.log(chalk.white('Cluster ' + cluster.name) + chalk.gray('  ' + cluster.members.length + ' member(s)'));
    for (const member of cluster.members) {
      const value = env[member.key_env];
      // Whether the variable is set, never its value.
      const keyState = value === undefined || value === '' ? chalk.yellow('not set')
        : looksLikeApiKey(value) ? chalk.green('set') : chalk.red('set, but not a vgk_ key');
      console.log('  ' + chalk.white(member.name) + '  ' + member.url + '  ' + chalk.gray('key $' + member.key_env + ': ') + keyState);
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export function clusterDelete(name: string, options: ClusterCommandOptions = {}): number {
  try {
    if (!storeFor(options).delete(name)) {
      console.error(chalk.red('✗ No cluster named ' + name));
      return 1;
    }
    console.log(chalk.green('✓ Deleted cluster ' + name + '. The members and their keys are untouched.'));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

// ---------------------------------------------------------------------------
// Running a request on every member

export type MemberState =
  | 'completed'
  | 'failed'
  | 'approval_required'
  | 'running'
  | 'denied'
  | 'expired'
  | 'error'
  | 'unreachable';

export interface MemberResult {
  member: string;
  url: string;
  state: MemberState;
  /** Completed with exit code 0 (or a successful tool result). */
  ok: boolean;
  /** Still waiting on that server: for a person's approval, or still running at the timeout. */
  waiting: boolean;
  httpStatus?: number;
  id?: string;
  status?: string;
  command?: string;
  exitCode?: number;
  approvalId?: string;
  output?: string;
  outputOmitted?: boolean;
  message?: string;
}

export interface ClusterRunSummary {
  total: number;
  ok: number;
  waiting: number;
  failed: number;
}

export interface ClusterRunReport {
  cluster: string;
  request: string;
  results: MemberResult[];
  summary: ClusterRunSummary;
  exitCode: number;
}

export interface ClusterRunFlags {
  parallel?: string;
  timeout?: string;
  json?: boolean;
}

interface Context {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  pollIntervalMs: number;
  deadline: number;
  /** Output lines kept per member (5 for people; `vigyl fleet updates` keeps more to parse). */
  outputLines: number;
}

type HttpAnswer =
  | { kind: 'http'; status: number; body: Record<string, unknown> | undefined; retryAfterMs?: number }
  | { kind: 'network'; reason: string };

async function readCapped(res: Response): Promise<string> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('the answer was larger than 1 MB');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A short, key-free reason for a network failure: the error code, never a URL with a header in it. */
function networkReason(err: unknown): string {
  const error = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'no answer in time';
  const code = error?.cause?.code;
  if (typeof code === 'string' && code !== '') {
    if (code.includes('CERT') || code.includes('SELF_SIGNED') || code.startsWith('ERR_TLS') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
      return 'TLS certificate check failed (' + code + ')';
    }
    return code;
  }
  return oneLine(error?.cause?.message ?? error?.message, 120) ?? 'request failed';
}

async function call(
  ctx: Context,
  method: 'GET' | 'POST',
  url: string,
  key: string,
  body: string | undefined,
  timeoutMs: number,
): Promise<HttpAnswer> {
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      method,
      headers: {
        // The only place the key goes.
        Authorization: 'Bearer ' + key,
        Accept: 'application/json',
        'User-Agent': 'vigyl-cluster/' + VERSION,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body }),
      // A redirect could carry the key to another host or down to http.
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { kind: 'network', reason: networkReason(err) };
  }
  let text: string;
  try {
    text = await readCapped(res);
  } catch (err) {
    return { kind: 'network', reason: networkReason(err) };
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    parsed = undefined;
  }
  const retry = res.headers.get('retry-after');
  const retrySeconds = retry !== null && DIGITS.test(retry.trim()) ? Number(retry.trim()) : undefined;
  return { kind: 'http', status: res.status, body: parsed, ...(retrySeconds === undefined ? {} : { retryAfterMs: retrySeconds * 1000 }) };
}

/** Retry a 429 after Retry-After when that still fits before the deadline. */
async function callWithRateRetry(
  ctx: Context,
  method: 'GET' | 'POST',
  url: string,
  key: string,
  body: string | undefined,
  timeoutMs: number,
): Promise<HttpAnswer> {
  let answer = await call(ctx, method, url, key, body, timeoutMs);
  for (let tries = 0; tries < MAX_RATE_RETRIES; tries++) {
    if (answer.kind !== 'http' || answer.status !== 429) return answer;
    const wait = answer.retryAfterMs ?? 5000;
    if (ctx.now() + wait >= ctx.deadline) return answer;
    await ctx.sleep(wait);
    answer = await call(ctx, method, url, key, body, timeoutMs);
  }
  return answer;
}

function httpError(member: ClusterMember, status: number, body: Record<string, unknown> | undefined): string {
  switch (status) {
    case 401:
      return 'HTTP 401: the server refused the key in $' + member.key_env + ' (wrong server, revoked or expired)';
    case 403:
      return 'HTTP 403: the key in $' + member.key_env + ' lacks the commands:run scope';
    case 404:
      return 'HTTP 404: no Vigyl API at this URL, or the server no longer knows this command (restarted?)';
    default: {
      const message = oneLine(body?.['message']) ?? oneLine(body?.['error']);
      return 'HTTP ' + status + (message === undefined ? '' : ': ' + message);
    }
  }
}

/** Turn a command view from the API into a member result. */
function fromView(member: ClusterMember, httpStatus: number, view: Record<string, unknown>, outputLines = OUTPUT_LINES): MemberResult {
  const status = typeof view['status'] === 'string' ? view['status'] : 'error';
  const base: MemberResult = { member: member.name, url: member.url, state: 'error', ok: false, waiting: false, httpStatus, status };
  if (typeof view['id'] === 'string' && COMMAND_ID.test(view['id'])) base.id = view['id'];
  const command = oneLine(view['command']) ?? oneLine((view['approval'] as Record<string, unknown> | undefined)?.['command']);
  if (command !== undefined) base.command = command;
  if (typeof view['exitCode'] === 'number' && Number.isInteger(view['exitCode'])) base.exitCode = view['exitCode'];
  if (typeof view['approvalId'] === 'string') {
    const approvalId = oneLine(view['approvalId'], 64);
    if (approvalId !== undefined) base.approvalId = approvalId;
  }
  const output = firstLines(view['output'], outputLines);
  if (output !== undefined) base.output = output;
  if (view['outputOmitted'] === true) base.outputOmitted = true;
  const message = oneLine(view['message']) ?? oneLine(view['reason']);
  if (message !== undefined) base.message = message;

  switch (status) {
    case 'completed':
    case 'tool_result': {
      base.state = 'completed';
      base.ok = view['success'] === true && (base.exitCode === undefined || base.exitCode === 0);
      if (!base.ok && status === 'completed') base.state = 'failed';
      return base;
    }
    case 'failed':
      base.state = 'failed';
      return base;
    case 'approval_required':
      base.state = 'approval_required';
      base.waiting = true;
      return base;
    case 'running':
      base.state = 'running';
      base.waiting = true;
      return base;
    case 'denied':
      base.state = 'denied';
      return base;
    case 'expired':
      base.state = 'expired';
      return base;
    default:
      // rejected (the command policy), limit_reached, busy, error.
      base.state = 'error';
      if (base.message === undefined) base.message = 'HTTP ' + httpStatus + ': ' + status;
      else base.message = 'HTTP ' + httpStatus + ' ' + status + ': ' + base.message;
      return base;
  }
}

async function runOnMember(ctx: Context, member: ClusterMember, request: string, env: NodeJS.ProcessEnv): Promise<MemberResult> {
  const result = (state: MemberState, message: string, extra: Partial<MemberResult> = {}): MemberResult => ({
    member: member.name, url: member.url, state, ok: false, waiting: false, message, ...extra,
  });
  const key = env[member.key_env];
  if (key === undefined || key === '') return result('error', '$' + member.key_env + ' is not set; nothing was sent');
  if (!looksLikeApiKey(key)) return result('error', '$' + member.key_env + ' does not hold a Vigyl API key (vgk_...); nothing was sent');

  const base = member.url + '/v1/commands';
  const posted = await callWithRateRetry(ctx, 'POST', base, key, JSON.stringify({ command: request }), POST_TIMEOUT_MS);
  if (posted.kind === 'network') return result('unreachable', posted.reason);
  if (posted.body === undefined || (posted.status !== 200 && posted.status !== 202)) {
    // A refusal with a command view (422 rejected, 402 limit, 409 busy) still says why.
    if (posted.body !== undefined && typeof posted.body['status'] === 'string' && posted.status !== 401 && posted.status !== 403) {
      return fromView(member, posted.status, posted.body, ctx.outputLines);
    }
    return result('error', httpError(member, posted.status, posted.body), { httpStatus: posted.status });
  }
  let current = fromView(member, posted.status, posted.body, ctx.outputLines);
  if (!current.waiting) return current;
  const id = current.id;
  if (id === undefined) return result('error', 'HTTP ' + posted.status + ': the answer had no command id to follow', { httpStatus: posted.status });

  let failures = 0;
  for (;;) {
    if (ctx.now() + ctx.pollIntervalMs >= ctx.deadline) {
      if (current.state === 'running') current.message = 'still running at the timeout; check later: GET /v1/commands/' + id;
      return current;
    }
    await ctx.sleep(ctx.pollIntervalMs);
    const polled = await callWithRateRetry(ctx, 'GET', base + '/' + id, key, undefined, GET_TIMEOUT_MS);
    if (polled.kind === 'network' || polled.status >= 500 || polled.status === 429) {
      failures++;
      if (failures >= MAX_POLL_FAILURES) {
        const reason = polled.kind === 'network' ? polled.reason : 'HTTP ' + polled.status;
        return result('unreachable', 'lost contact while following ' + id + ': ' + reason, { id });
      }
      continue;
    }
    failures = 0;
    if (polled.status !== 200 && polled.status !== 202) {
      return result('error', httpError(member, polled.status, polled.body), { httpStatus: polled.status, id });
    }
    if (polled.body === undefined) return result('error', 'HTTP ' + polled.status + ': not a JSON answer', { httpStatus: polled.status, id });
    current = fromView(member, polled.status, polled.body, ctx.outputLines);
    if (current.id === undefined) current.id = id;
    if (!current.waiting) return current;
  }
}

/** Run up to `parallel` members at once; results come back in member order. */
export async function runCluster(
  cluster: Cluster,
  request: string,
  settings: { parallel: number; timeoutMs: number; onResult?: (result: MemberResult) => void; outputLines?: number },
  options: ClusterCommandOptions = {},
): Promise<MemberResult[]> {
  const now = options.now ?? Date.now;
  const ctx: Context = {
    fetch: options.fetch ?? fetch,
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    now,
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    deadline: now() + settings.timeoutMs,
    outputLines: Math.max(1, Math.min(settings.outputLines ?? OUTPUT_LINES, 500)),
  };
  const env = options.env ?? process.env;
  const keys = cluster.members.map((member) => env[member.key_env]).filter((key): key is string => typeof key === 'string' && key !== '');
  const results: MemberResult[] = new Array(cluster.members.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      const member = cluster.members[index];
      if (member === undefined) return;
      let outcome: MemberResult;
      try {
        outcome = await runOnMember(ctx, member, request, env);
      } catch (err) {
        outcome = { member: member.name, url: member.url, state: 'error', ok: false, waiting: false, message: networkReason(err) };
      }
      const clean = redactResult(outcome, keys);
      results[index] = clean;
      settings.onResult?.(clean);
    }
  };
  const workers = Math.max(1, Math.min(settings.parallel, cluster.members.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

function redactResult(result: MemberResult, keys: readonly string[]): MemberResult {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(result)) out[name] = typeof value === 'string' ? redactKeys(value, keys) : value;
  return out as unknown as MemberResult;
}

export function summarize(results: readonly MemberResult[]): { summary: ClusterRunSummary; exitCode: number } {
  const ok = results.filter((result) => result.ok).length;
  const waiting = results.filter((result) => !result.ok && result.waiting).length;
  const failed = results.length - ok - waiting;
  // 0 only when every member completed with exit 0; 2 when nothing failed but some still wait.
  const exitCode = ok === results.length ? 0 : failed > 0 ? 1 : 2;
  return { summary: { total: results.length, ok, waiting, failed }, exitCode };
}

function describe(result: MemberResult): string[] {
  const head = chalk.white(result.member);
  const lines: string[] = [];
  switch (result.state) {
    case 'completed':
      lines.push(head + '  ' + chalk.green('completed') + (result.exitCode === undefined ? '' : chalk.gray('  exit ' + result.exitCode)) +
        (result.command === undefined ? '' : chalk.gray('  $ ' + result.command)));
      break;
    case 'failed':
      lines.push(head + '  ' + chalk.red('failed') + (result.exitCode === undefined ? '' : chalk.gray('  exit ' + result.exitCode)) +
        (result.command === undefined ? '' : chalk.gray('  $ ' + result.command)) + (result.message === undefined ? '' : chalk.gray('  ' + result.message)));
      break;
    case 'approval_required':
      lines.push(head + '  ' + chalk.yellow('approval_required') +
        chalk.yellow("  waiting: approve it on that server's phone or Telegram") +
        (result.command === undefined ? '' : chalk.gray('  $ ' + result.command)) +
        (result.approvalId === undefined ? '' : chalk.gray('  (approval ' + result.approvalId + ')')));
      break;
    case 'running':
      lines.push(head + '  ' + chalk.yellow('running') + chalk.gray('  ' + (result.message ?? 'still running')));
      break;
    case 'denied':
      lines.push(head + '  ' + chalk.red('denied') + chalk.gray('  a person on that server said no; nothing ran'));
      break;
    case 'expired':
      lines.push(head + '  ' + chalk.red('expired') + chalk.gray('  nobody on that server approved in time; nothing ran'));
      break;
    case 'unreachable':
      lines.push(head + '  ' + chalk.red('unreachable') + chalk.gray('  ' + (result.message ?? '')));
      break;
    default:
      lines.push(head + '  ' + chalk.red('error') + chalk.gray('  ' + (result.message ?? '')));
  }
  if (result.output !== undefined) for (const line of result.output.split(NL)) lines.push(chalk.gray('    | ') + line);
  else if (result.outputOmitted === true && result.state === 'completed') lines.push(chalk.gray('    (output omitted: the key has no commands:read scope)'));
  return lines.map((line) => '  ' + line);
}

function parseBounded(raw: string | undefined, fallback: number, max: number, flag: string): number | string {
  if (raw === undefined) return fallback;
  const text = raw.trim();
  const value = DIGITS.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > max) return flag + ' is a whole number, 1 to ' + max + '.';
  return value;
}

function validRequest(request: string): boolean {
  if (typeof request !== 'string') return false;
  const text = request.trim();
  if (text === '' || text.length > MAX_REQUEST_CHARS) return false;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

export async function clusterRun(name: string, request: string, flags: ClusterRunFlags, options: ClusterCommandOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const parallel = parseBounded(flags.parallel, DEFAULT_PARALLEL, MAX_PARALLEL, '--parallel');
  if (typeof parallel === 'string') return fail(new Error(parallel));
  const timeout = parseBounded(flags.timeout, DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS, '--timeout');
  if (typeof timeout === 'string') return fail(new Error(timeout));
  if (!validRequest(request)) return fail(new Error('The request is 1 to ' + MAX_REQUEST_CHARS + ' characters on one line.'));
  if (env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0') {
    // There is no switch to skip certificate checks here, and this one would do it for every member.
    return fail(new Error('NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checks. Unset it; vigyl cluster never sends keys without them.'));
  }
  let cluster: Cluster | undefined;
  try {
    cluster = storeFor(options).get(name);
  } catch (err) {
    return fail(err);
  }
  if (cluster === undefined) return fail(new Error('No cluster named ' + name + '. See: vigyl cluster list'));
  if (cluster.members.length === 0) return fail(new Error(cluster.name + ' has no members. Add one: vigyl cluster add ' + cluster.name + ' <member> <url> --key-env <VAR>'));

  const keys = cluster.members.map((member) => env[member.key_env]).filter((key): key is string => typeof key === 'string' && key !== '');
  const text = request.trim();
  if (flags.json !== true) {
    console.log(chalk.white('Running on ' + cluster.name + ' (' + cluster.members.length + ' member(s), ' + parallel + ' at a time, timeout ' + timeout + ' s): ') +
      redactKeys(text, keys));
  }
  const results = await runCluster(
    cluster,
    text,
    {
      parallel,
      timeoutMs: timeout * 1000,
      ...(flags.json === true ? {} : { onResult: (result: MemberResult) => { for (const line of describe(result)) console.log(line); } }),
    },
    options,
  );
  const { summary, exitCode } = summarize(results);
  if (flags.json === true) {
    const report: ClusterRunReport = { cluster: cluster.name, request: text, results, summary, exitCode };
    console.log(redactKeys(JSON.stringify(report, null, 2), keys));
    return exitCode;
  }
  const line = summary.ok + ' ok / ' + summary.waiting + ' waiting / ' + summary.failed + ' failed';
  console.log((exitCode === 0 ? chalk.green(line) : exitCode === 2 ? chalk.yellow(line) : chalk.red(line)) + chalk.gray('  (of ' + summary.total + ')'));
  if (summary.waiting > 0) {
    console.log(chalk.gray('  Waiting members decide on their own phones or Telegram. vigyl cluster cannot approve anything.'));
  }
  return exitCode;
}
