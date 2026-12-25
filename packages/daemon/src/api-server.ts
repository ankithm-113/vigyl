/**
 * The public REST API (Month 9): CI pipelines and scripts talk to Vigyl over
 * HTTP with an API key (`vigyl api-key create`).
 *
 *   POST /v1/commands        run a request              commands:run
 *   POST /v1/commands/explain explain a failure; runs   commands:read
 *                             nothing (part 2, 106/107)
 *   GET  /v1/commands/<id>   poll one of this key's     commands:run or commands:read
 *   GET  /v1/commands        this key's recent ones     commands:run or commands:read
 *   GET  /v1/status          version, uptime, plan      status:read
 *   GET  /v1/metrics         the Datadog snapshot       metrics:read
 *   POST /v1/tokens          a short-lived token        any key (part 3, feature 136)
 *
 * A token from /v1/tokens (agent-tokens.ts) is accepted wherever a key is:
 * at most 15 minutes, scopes a subset of its key's, refused once the key is
 * revoked. A token cannot mint another one.
 *
 * Command output appears in a response only for a key with commands:read.
 *
 * Part 3 (features 129-130), only when a2a.enabled: the A2A agent card at
 * GET /.well-known/agent-card.json (public, like the spec's) and the A2A
 * JSON-RPC endpoint at POST /a2a (a key with a2a:call). See a2a-server.ts.
 *
 * Off by default (api.enabled), a listener of its own on 8475, loopback unless
 * api.host says otherwise. Like the webhook server it is plain HTTP: anything
 * beyond this machine goes through a TLS reverse proxy.
 *
 * What the Month 9 guide's version got wrong, and what this one does:
 *   - `skipHITL: true` with the '*' scope ran destructive commands with no
 *     person involved. Here there is no superscope and no way for a key to
 *     approve: requests run through daemon.handleCommand with owner
 *     api:<keyId>, the approval store refuses any claim by an api: owner
 *     (hitl.ts), and a command that needs approval is answered 202 and sent to
 *     the machine owner (Telegram), who is the only one who can say yes.
 *   - keys could be sent as ?api_key=, which ends up in proxy logs and shell
 *     history. Only `Authorization: Bearer` is read.
 *   - keys were created and listed over HTTP. That is CLI-only here.
 *   - a 401 said whether the key was missing, unknown or expired. There is
 *     one 401 for all of them.
 *   - CORS was open to every origin. No CORS header is ever sent.
 */
import { randomBytes } from 'crypto';
import * as http from 'http';
import type { AgentState } from './agent-state';
import {
  ApiKeyStore,
  type ApiScope,
  type AuthenticatedKey,
} from './api-keys';
import type { MintRequest, MintResult } from './agent-tokens';
import type { ApprovalRequiredResult, CommandResult } from './daemon';
import { A2A_RPC_PATH, A2A_VERSION_HEADER, WELL_KNOWN_AGENT_CARD_PATH, type AgentCard } from './a2a';
import { A2aRpc, type A2aJobSnapshot } from './a2a-server';
import type { AuditInput } from './audit-log';
import { summarizeResult, validCommandText, MAX_COMMAND_CHARS, type TerminalResult } from './dashboard-terminal';
import { renderableOutput } from './dashboard-shared';
import { API_OWNER_PREFIX, type ApprovalDelegate } from './hitl';
import { logger } from './logger';
import type { MetricsOutcome } from './metrics';
import type { ProgressReporter } from './self-heal';
import { isLoopbackHost } from './ws-server';
import { parseFailureExplainBody, type FailureExplainRequest } from './failure-explain';

/** The daemon call the API needs. VigylDaemon has it; tests fake it. */
export interface ApiCommands {
  handleCommand(
    text: string,
    onProgress: ProgressReporter,
    options: { owner: string; delegates?: readonly ApprovalDelegate[] },
  ): Promise<CommandResult>;
}

/** What GET /v1/status shows. No paths, no model keys, no secrets. */
export interface ApiStatusFacts {
  version: string;
  startedAt?: number;
  busy: boolean;
  pendingApprovals: number;
  plan: string;
  agents: Readonly<AgentState>;
}

/** Where the server checks keys. ApiKeyStore has it; tests may fake it. */
export interface ApiKeyLookup {
  authenticate(presented: string | undefined): AuthenticatedKey | undefined;
  touch?(id: string): void;
}

/** How an approval reached a person, and what they decided. */
export type ApprovalOutcome = CommandResult | 'denied';

export interface ApiServerOptions {
  daemon: ApiCommands;
  status: () => ApiStatusFacts;
  metrics: () => Promise<MetricsOutcome>;
  /** The workspace whose .vigyl/api-keys.json is read, or a lookup (tests). */
  workspaceRoot?: string;
  keys?: ApiKeyLookup;
  /**
   * Who may approve what a key asks for: the machine owner's Telegram chats.
   * Read on every request. Never the key itself.
   */
  approvers?: () => readonly ApprovalDelegate[];
  /**
   * Show the approval to those people (Telegram buttons). Resolves when one
   * of them approves (with the result) or denies; may never resolve if the
   * approval expires untouched.
   */
  requestApproval?: (result: ApprovalRequiredResult, requestedBy: string) => Promise<ApprovalOutcome> | undefined;
  host?: string;
  port?: number;
  /**
   * Part 3 feature 136: mints short-lived tokens (ApiCredentials). Without
   * it POST /v1/tokens is 404. When `keys` is an ApiCredentials, pass the same
   * object here.
   */
  tokens?: { mint(parent: AuthenticatedKey, request: MintRequest): MintResult };
  /** Accepted requests per key per minute. */
  requestsPerMinute?: number;
  /** Answer 202 when the command has not finished by then. */
  responseTimeoutMs?: number;
  /** Clock in ms, for tests. */
  now?: () => number;
  /**
   * Part 2 (106, 107): explain a failed command or selected text. Read-only:
   * nothing is run. Absent, the route answers 503.
   */
  explain?: (request: FailureExplainRequest) => Promise<{ text: string; failureType: string }>;
  /**
   * Part 3: the A2A endpoint and card. Absent or enabled() false: neither
   * route exists. card() undefined (no a2a.public_url): no card is served.
   */
  a2a?: {
    enabled: () => boolean;
    card: () => AgentCard | undefined;
    audit?: (input: AuditInput) => void;
  };
}

export const DEFAULT_API_PORT = 8475;
export const MAX_API_BODY_BYTES = 16 * 1024;
export const API_RESPONSE_TIMEOUT_MS = 25_000;
const DEFAULT_REQUESTS_PER_MINUTE = 60;
const RATE_WINDOW_MS = 60_000;
/** Jobs kept in memory for polling; the oldest go first. Lost on restart. */
const MAX_JOBS = 500;
const MAX_JOBS_PER_KEY = 50;
const COMMAND_ID_PATTERN = new RegExp('^/v1/commands/(cmd_[A-Za-z0-9_-]{16})$');
const TEXT_FIELD_BYTES = 4 * 1024;

/** The owner key a key's commands, history and approvals are filed under. */
export function apiOwner(keyId: string): string {
  return API_OWNER_PREFIX + keyId;
}

export const API_APPROVAL_MESSAGE =
  'This command needs a person to approve it. An API key cannot approve: it has been sent to the ' +
  "machine owner (Telegram and the paired app). Poll GET /v1/commands/<id> for the outcome.";
const NO_APPROVER_MESSAGE =
  'This command needs a person to approve it, and an API key cannot approve. Nobody is set up to receive it ' +
  '(no Telegram chat in telegram.allowed_chat_ids and no paired app device), so it will expire. Run it from the app instead.';

const UNAUTHORIZED = { error: 'unauthorized', message: 'Missing or invalid API key.' } as const;

/** The warning logged when api.host is not loopback, or null when it is. */
export function apiBindingWarning(host: string): string | null {
  if (isLoopbackHost(host)) return null;
  const where = host === '0.0.0.0' || host === '::' ? 'every network interface' : host;
  return (
    'API server is listening on ' + where + ', reachable from the network. ' +
    'Traffic is plain HTTP with no TLS: anyone on the path can read API keys, commands and output. ' +
    'Put it behind a TLS reverse proxy (Caddy, nginx) or a tunnel, or set api.host to 127.0.0.1 and expose only that.'
  );
}

const RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function isJsonContentType(header: string | undefined): boolean {
  if (header === undefined) return false;
  return (header.split(';')[0] ?? '').trim().toLowerCase() === 'application/json';
}

/** The key from `Authorization: Bearer <key>`, or undefined. Nothing else is read. */
export function bearerToken(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined;
  const space = header.indexOf(' ');
  if (space <= 0) return undefined;
  if (header.slice(0, space).toLowerCase() !== 'bearer') return undefined;
  const token = header.slice(space + 1).trim();
  return token === '' ? undefined : token;
}

function clean(text: unknown): string {
  return renderableOutput(String(text ?? ''), TEXT_FIELD_BYTES).text;
}

type JobState = 'running' | 'approval_required' | 'denied' | 'expired' | 'finished';

interface ApiJob {
  id: string;
  keyId: string;
  /** The A2A contextId, when the job came from A2A. */
  contextId?: string;
  request: string;
  createdAt: number;
  finishedAt?: number;
  state: JobState;
  /** Redacted and capped (summarizeResult): raw output is never kept. */
  result?: TerminalResult;
  approval?: {
    id: string;
    expiresAt: number;
    command: string;
    description: string;
    reasons: string[];
    isDestructive: boolean;
    routed: boolean;
  };
}

/** The HTTP status a finished command answers with. */
function statusFor(result: TerminalResult): number {
  switch (result.status) {
    case 'completed':
    case 'failed':
    case 'tool_result':
      return 200;
    case 'limit_reached':
      return 402;
    case 'rejected':
      return 422;
    case 'busy':
      return 409;
    case 'approval_required':
      return 202;
    default:
      return 500;
  }
}

type BodyResult = { ok: true; body: Buffer } | { ok: false; status: number; message: string };

function readBody(req: http.IncomingMessage): Promise<BodyResult> {
  const tooLarge = { ok: false as const, status: 413, message: 'Request body too large (16 KB at most).' };
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > MAX_API_BODY_BYTES) {
      req.resume();
      resolve(tooLarge);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_API_BODY_BYTES) {
        settled = true;
        resolve(tooLarge);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, body: Buffer.concat(chunks) });
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400, message: 'Could not read the request.' });
    });
  });
}

type Route =
  | { kind: 'explain' }
  | { kind: 'commands' }
  | { kind: 'command'; id: string }
  | { kind: 'status' }
  | { kind: 'metrics' }
  | { kind: 'a2a-card' }
  | { kind: 'a2a' }
  | { kind: 'tokens' }
  // Part 3 feature 181: the read-only capabilities a paid:read key may call, GET only.
  | { kind: 'paid'; capability: 'status' | 'metrics' };

function route(pathname: string, a2a: boolean): Route | undefined {
  if (a2a && pathname === WELL_KNOWN_AGENT_CARD_PATH) return { kind: 'a2a-card' };
  if (a2a && pathname === A2A_RPC_PATH) return { kind: 'a2a' };
  if (pathname === '/v1/commands') return { kind: 'commands' };
  if (pathname === '/v1/commands/explain') return { kind: 'explain' };
  if (pathname === '/v1/status') return { kind: 'status' };
  if (pathname === '/v1/metrics') return { kind: 'metrics' };
  if (pathname === '/v1/tokens') return { kind: 'tokens' };
  if (pathname === '/v1/paid/status') return { kind: 'paid', capability: 'status' };
  if (pathname === '/v1/paid/metrics') return { kind: 'paid', capability: 'metrics' };
  const match = COMMAND_ID_PATTERN.exec(pathname);
  if (match !== null && match[1] !== undefined) return { kind: 'command', id: match[1] };
  return undefined;
}

function allowedMethods(found: Route): string[] {
  if (found.kind === 'explain') return ['POST'];
  if (found.kind === 'a2a') return ['POST'];
  if (found.kind === 'tokens') return ['POST'];
  return found.kind === 'commands' ? ['GET', 'POST'] : ['GET'];
}

function isA2aContentType(header: string | undefined): boolean {
  if (header === undefined) return false;
  const type = (header.split(';')[0] ?? '').trim().toLowerCase();
  return type === 'application/json' || type === 'application/a2a+json';
}

export class ApiServer {
  private server: http.Server | undefined;
  private readonly keys: ApiKeyLookup;
  private readonly now: () => number;
  private readonly limit: number;
  private readonly responseTimeoutMs: number;
  /** key id -> accepted request times in the last minute. */
  private readonly attempts = new Map<string, number[]>();
  /** Insertion order is age order, which eviction relies on. */
  private readonly jobs = new Map<string, ApiJob>();
  private active = false;
  private readonly a2aRpc: A2aRpc | undefined;

  constructor(private readonly options: ApiServerOptions) {
    if (options.keys !== undefined) this.keys = options.keys;
    else if (options.workspaceRoot !== undefined) this.keys = new ApiKeyStore(options.workspaceRoot);
    else throw new Error('ApiServer needs a workspaceRoot or a key lookup');
    this.now = options.now ?? Date.now;
    this.limit = options.requestsPerMinute ?? DEFAULT_REQUESTS_PER_MINUTE;
    this.responseTimeoutMs = options.responseTimeoutMs ?? API_RESPONSE_TIMEOUT_MS;
    this.a2aRpc = options.a2a === undefined
      ? undefined
      : new A2aRpc({
        backend: {
          submit: (key, command, contextId, waitMs) => this.submitForA2a(key, command, contextId, waitMs),
          find: (key, id) => {
            const job = this.jobs.get(id);
            return job === undefined || job.keyId !== key.id ? undefined : this.snapshot(job, key);
          },
          status: () => this.statusBody(),
          waitMs: this.responseTimeoutMs,
        },
        ...(options.a2a.audit === undefined ? {} : { audit: options.a2a.audit }),
        now: this.now,
      });
  }

  /** Whether an API command is still running. */
  get busy(): boolean {
    return this.active;
  }

  /** Listen; resolves with the bound port. Rejects when the port cannot be bound. */
  async start(): Promise<number> {
    if (this.server) throw new Error('API server already started');
    const host = this.options.host ?? '127.0.0.1';
    const port = this.options.port ?? DEFAULT_API_PORT;
    const server = http.createServer((req, res) => this.handle(req, res));
    // A slow sender must not hold a connection open: the whole request has 10 s.
    server.requestTimeout = 10_000;
    server.headersTimeout = 10_000;
    server.maxConnections = 64;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.on('error', (err) => logger.warn('API server error', { reason: err.message }));
    this.server = server;
    const actual = (server.address() as { port: number } | null)?.port ?? port;
    logger.info('API server started', { host, port: actual });
    const warning = apiBindingWarning(host);
    if (warning) logger.warn(warning, { host, port: actual });
    return actual;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private send(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    if (res.headersSent) return;
    res.writeHead(status, { ...RESPONSE_HEADERS, ...extra });
    res.end(JSON.stringify(body));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    void this.dispatch(req, res).catch((err: unknown) => {
      logger.warn('API request failed', { reason: err instanceof Error ? err.message : String(err) });
      this.send(res, 500, { error: 'internal', message: 'Internal error.' });
    });
  }

  /**
   * The checks, in order: the route (404), the method (405), the key (one 401
   * for missing, malformed, unknown, expired or revoked), the scope (403), the
   * key's rate (429), then for a POST the content type, size and body.
   */
  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let pathname: string;
    try {
      // The query string is never read: a key in ?api_key= is not a key.
      pathname = new URL(req.url ?? '/', 'http://api.invalid').pathname;
    } catch {
      req.resume();
      this.send(res, 400, { error: 'bad_request', message: 'Bad request.' });
      return;
    }
    const found = route(pathname, this.a2aRpc !== undefined && this.options.a2a?.enabled() === true);
    if (found === undefined || (found.kind === 'tokens' && this.options.tokens === undefined)) {
      req.resume();
      this.send(res, 404, { error: 'not_found', message: 'Not found.' });
      return;
    }
    const methods = allowedMethods(found);
    if (!methods.includes(req.method ?? '')) {
      req.resume();
      this.send(res, 405, { error: 'method', message: 'Method not allowed.' }, { Allow: methods.join(', ') });
      return;
    }

    if (found.kind === 'a2a-card') {
      // The public card (A2A spec 14.3): no key, and nothing in it beyond a2a.public_url.
      req.resume();
      const card = this.options.a2a?.card();
      if (card === undefined) {
        this.send(res, 404, { error: 'not_found', message: 'Not found.' });
        return;
      }
      this.send(res, 200, card);
      return;
    }

    const key = this.keys.authenticate(bearerToken(req.headers['authorization']));
    if (key === undefined) {
      req.resume();
      logger.warn('API request refused: no valid key', { path: pathname });
      this.send(res, 401, UNAUTHORIZED, { 'WWW-Authenticate': 'Bearer' });
      return;
    }

    // A token request needs no scope of its own: it can only narrow the key's.
    const needed: ApiScope[] =
      found.kind === 'tokens' ? [...key.scopes]
      : found.kind === 'a2a' ? ['a2a:call']
      : found.kind === 'paid' ? ['paid:read']
      : found.kind === 'status' ? ['status:read']
        : found.kind === 'metrics' ? ['metrics:read']
          // Explaining runs nothing, so a read-only key is enough (and is what the shell and extension use).
          : found.kind === 'explain' ? ['commands:read']
          : req.method === 'POST' ? ['commands:run']
            : ['commands:run', 'commands:read'];
    if (!needed.some((scope) => key.scopes.includes(scope))) {
      req.resume();
      this.send(res, 403, {
        error: 'forbidden',
        message: 'This key does not have the scope for this request: ' + needed.join(' or ') + '.',
      });
      return;
    }

    if (!this.rateAllowed(res, key.id)) {
      req.resume();
      return;
    }
    this.keys.touch?.(key.id);
    const withOutput = key.scopes.includes('commands:read');

    switch (found.kind) {
      case 'a2a':
        await this.postA2a(req, res, key);
        return;
      case 'status':
        req.resume();
        this.sendStatus(res);
        return;
      case 'paid':
        // Read-only by construction: GET only, and only these two reads.
        req.resume();
        if (found.capability === 'status') this.sendStatus(res);
        else await this.sendMetrics(res);
        return;
      case 'metrics':
        req.resume();
        await this.sendMetrics(res);
        return;
      case 'explain':
        await this.postExplain(req, res, key);
        return;
      case 'tokens':
        await this.mintToken(req, res, key);
        return;
      case 'command': {
        req.resume();
        const job = this.jobs.get(found.id);
        // Another key's command is as unknown as one that never existed.
        if (job === undefined || job.keyId !== key.id) {
          this.send(res, 404, { error: 'not_found', message: 'No such command for this key.' });
          return;
        }
        this.send(res, 200, this.view(job, withOutput));
        return;
      }
      case 'commands':
        if (req.method === 'GET') {
          req.resume();
          const mine = [...this.jobs.values()].filter((job) => job.keyId === key.id).reverse();
          this.send(res, 200, { commands: mine.map((job) => this.view(job, withOutput)) });
          return;
        }
        await this.post(req, res, key, withOutput);
        return;
    }
  }

  private statusBody(): Record<string, unknown> {
    const facts = this.options.status();
    const uptimeSeconds = facts.startedAt === undefined ? 0 : Math.max(0, Math.floor((this.now() - facts.startedAt) / 1000));
    return {
      version: facts.version,
      uptimeSeconds,
      plan: facts.plan,
      busy: facts.busy,
      pendingApprovals: facts.pendingApprovals,
      agents: { ...facts.agents },
    };
  }

  private sendStatus(res: http.ServerResponse): void {
    this.send(res, 200, this.statusBody());
  }

  /** POST /a2a: one JSON-RPC call. Transport errors are HTTP; everything after parsing is JSON-RPC. */
  private async postA2a(req: http.IncomingMessage, res: http.ServerResponse, key: AuthenticatedKey): Promise<void> {
    if (!isA2aContentType(typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined)) {
      req.resume();
      this.send(res, 415, { error: 'content_type', message: 'Send application/json or application/a2a+json.' });
      return;
    }
    const body = await readBody(req);
    if (!body.ok) {
      this.send(res, body.status, { error: 'body', message: body.message }, { Connection: 'close' });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.body.toString('utf8'));
    } catch {
      this.send(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } });
      return;
    }
    const rpc = this.a2aRpc;
    if (rpc === undefined) {
      this.send(res, 404, { error: 'not_found', message: 'Not found.' });
      return;
    }
    this.send(res, 200, await rpc.handle(parsed, key, req.headers[A2A_VERSION_HEADER]));
  }

  /** A job as the A2A side sees it: the same view this key gets from /v1/commands. */
  private snapshot(job: ApiJob, key: AuthenticatedKey): A2aJobSnapshot {
    const view = this.view(job, key.scopes.includes('commands:read'));
    return {
      id: job.id,
      contextId: job.contextId ?? job.id,
      state: job.state,
      createdAt: job.createdAt,
      ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
      view,
    };
  }

  /** An A2A SendMessage: the same launch as POST /v1/commands, waiting at most waitMs. */
  private async submitForA2a(key: AuthenticatedKey, command: string, contextId: string, waitMs: number): Promise<A2aJobSnapshot | 'busy'> {
    if (this.active) return 'busy';
    logger.info('A2A task accepted', { keyId: key.id, name: key.name });
    const { job, work } = this.launch(key, command, contextId);
    if (waitMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      });
      await Promise.race([work, timeout]);
      if (timer) clearTimeout(timer);
    }
    return this.snapshot(job, key);
  }

  private async sendMetrics(res: http.ServerResponse): Promise<void> {
    const outcome = await this.options.metrics();
    if (outcome.status === 'metrics') {
      this.send(res, 200, outcome.snapshot);
      return;
    }
    this.send(res, 503, { error: outcome.reason, message: outcome.message });
  }

  /** POST /v1/commands/explain: the read-only failure explainer. Nothing is run, nothing is kept. */
  private async postExplain(req: http.IncomingMessage, res: http.ServerResponse, key: AuthenticatedKey): Promise<void> {
    if (!isJsonContentType(typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined)) {
      req.resume();
      this.send(res, 415, { error: 'content_type', message: 'Send application/json.' });
      return;
    }
    const body = await readBody(req);
    if (!body.ok) {
      this.send(res, body.status, { error: 'body', message: body.message }, { Connection: 'close' });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.body.toString('utf8'));
    } catch {
      this.send(res, 400, { error: 'json', message: 'The body is not valid JSON.' });
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.send(res, 400, { error: 'json', message: 'The body must be a JSON object.' });
      return;
    }
    const request = parseFailureExplainBody(parsed as Record<string, unknown>);
    if ('error' in request) {
      this.send(res, 400, { error: 'body', message: request.error });
      return;
    }
    if (this.options.explain === undefined) {
      this.send(res, 503, { error: 'unavailable', message: 'Explaining is not available on this daemon.' });
      return;
    }
    logger.info('API explain request', { keyId: key.id, client: request.client ?? 'unknown' });
    const answer = await this.options.explain(request);
    this.send(res, 200, { status: 'explained', failureType: answer.failureType, explanation: clean(answer.text), ran: false });
  }

  private async post(req: http.IncomingMessage, res: http.ServerResponse, key: AuthenticatedKey, withOutput: boolean): Promise<void> {
    if (!isJsonContentType(typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined)) {
      req.resume();
      this.send(res, 415, { error: 'content_type', message: 'Send application/json.' });
      return;
    }
    const body = await readBody(req);
    if (!body.ok) {
      this.send(res, body.status, { error: 'body', message: body.message }, { Connection: 'close' });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.body.toString('utf8'));
    } catch {
      this.send(res, 400, { error: 'json', message: 'The body is not valid JSON.' });
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.send(res, 400, { error: 'json', message: 'The body must be a JSON object.' });
      return;
    }
    const fields = parsed as Record<string, unknown>;
    if (Object.keys(fields).some((name) => name !== 'command')) {
      // No "approved", no "skipHITL": nothing in a request can stand in for a person.
      this.send(res, 400, { error: 'body', message: 'Only "command" is accepted.' });
      return;
    }
    const command = fields['command'];
    if (!validCommandText(command)) {
      this.send(res, 400, { error: 'command', message: '"command" is 1 to ' + MAX_COMMAND_CHARS + ' characters on one line.' });
      return;
    }
    if (this.active) {
      this.send(res, 409, { error: 'busy', status: 'busy', message: 'An API command is already running. Try again shortly.' });
      return;
    }
    logger.info('API command accepted', { keyId: key.id, name: key.name });
    await this.run(res, key, command.trim(), withOutput);
  }

  /** POST /v1/tokens: { scopes?, ttl_seconds?, task? }. Only a plain key may ask. */
  private async mintToken(req: http.IncomingMessage, res: http.ServerResponse, key: AuthenticatedKey): Promise<void> {
    const minter = this.options.tokens;
    if (minter === undefined) {
      req.resume();
      this.send(res, 404, { error: 'not_found', message: 'Not found.' });
      return;
    }
    if (key.via === 'token') {
      req.resume();
      this.send(res, 403, { error: 'forbidden', message: 'A short-lived token cannot mint another token. Use the API key.' });
      return;
    }
    if (!isJsonContentType(typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined)) {
      req.resume();
      this.send(res, 415, { error: 'content_type', message: 'Send application/json.' });
      return;
    }
    const body = await readBody(req);
    if (!body.ok) {
      this.send(res, body.status, { error: 'body', message: body.message }, { Connection: 'close' });
      return;
    }
    let parsed: unknown;
    try {
      parsed = body.body.length === 0 ? {} : JSON.parse(body.body.toString('utf8'));
    } catch {
      this.send(res, 400, { error: 'json', message: 'The body is not valid JSON.' });
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.send(res, 400, { error: 'json', message: 'The body must be a JSON object.' });
      return;
    }
    const fields = parsed as Record<string, unknown>;
    if (Object.keys(fields).some((name) => name !== 'scopes' && name !== 'ttl_seconds' && name !== 'task')) {
      this.send(res, 400, { error: 'body', message: 'Only "scopes", "ttl_seconds" and "task" are accepted.' });
      return;
    }
    const scopes = fields['scopes'];
    if (scopes !== undefined && (!Array.isArray(scopes) || scopes.length > 10 || !scopes.every((scope) => typeof scope === 'string'))) {
      this.send(res, 400, { error: 'scopes', message: '"scopes" is a list of scope names.' });
      return;
    }
    const ttl = fields['ttl_seconds'];
    if (ttl !== undefined && typeof ttl !== 'number') {
      this.send(res, 400, { error: 'ttl_seconds', message: '"ttl_seconds" is a number.' });
      return;
    }
    const task = fields['task'];
    if (task !== undefined && typeof task !== 'string') {
      this.send(res, 400, { error: 'task', message: '"task" is a string.' });
      return;
    }
    const minted = minter.mint(key, {
      ...(scopes === undefined ? {} : { scopes: scopes as string[] }),
      ...(ttl === undefined ? {} : { ttlSeconds: ttl }),
      ...(task === undefined ? {} : { task }),
    });
    if (!minted.ok) {
      this.send(res, 400, { error: 'token', message: minted.reason });
      return;
    }
    logger.info('API token minted', { keyId: key.id, tokenId: minted.claims.jti, expiresAt: minted.expiresAt });
    this.send(res, 201, {
      token: minted.token,
      token_type: 'Bearer',
      expires_in: minted.claims.exp - minted.claims.iat,
      expires_at: minted.expiresAt,
      scope: minted.scopes.join(' '),
      ...(minted.claims.task === undefined ? {} : { task: minted.claims.task }),
    });
  }

  private addJob(job: ApiJob): void {
    this.jobs.set(job.id, job);
    const mine = [...this.jobs.values()].filter((candidate) => candidate.keyId === job.keyId);
    for (const old of mine.slice(0, Math.max(0, mine.length - MAX_JOBS_PER_KEY))) this.jobs.delete(old.id);
    while (this.jobs.size > MAX_JOBS) {
      const oldest = this.jobs.keys().next().value;
      if (oldest === undefined) break;
      this.jobs.delete(oldest);
    }
  }

  private finish(job: ApiJob, result: CommandResult): void {
    job.state = 'finished';
    job.finishedAt = this.now();
    job.result = summarizeResult(result);
  }

  /**
   * Run through the daemon as api:<keyId>. A command that needs approval is
   * left pending with the machine owner's chats as delegates; the key gets 202
   * and the approval id, and polls for what the person decided.
   */
  private async run(res: http.ServerResponse, key: AuthenticatedKey, command: string, withOutput: boolean): Promise<void> {
    const { job, work } = this.launch(key, command);

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.responseTimeoutMs);
      timer.unref?.();
    });

    const outcome = await Promise.race([work.then(() => 'done' as const), timeout]);
    if (timer) clearTimeout(timer);
    if (outcome === 'timeout') {
      this.send(res, 202, this.view(job, withOutput), { Location: '/v1/commands/' + job.id });
      return;
    }
    const view = this.view(job, withOutput);
    const status = job.state === 'finished' && job.result !== undefined ? statusFor(job.result) : 202;
    this.send(res, status, view, status === 202 ? { Location: '/v1/commands/' + job.id } : {});
  }

  /**
   * Start a request as api:<keyId>: the one path both POST /v1/commands and
   * A2A SendMessage use. `work` settles when the first answer is in (finished,
   * or left waiting for approval); it never rejects.
   */
  private launch(key: AuthenticatedKey, command: string, contextId?: string): { job: ApiJob; work: Promise<void> } {
    const job: ApiJob = {
      id: 'cmd_' + randomBytes(12).toString('base64url'),
      keyId: key.id,
      ...(contextId === undefined ? {} : { contextId }),
      request: clean(command),
      createdAt: this.now(),
      state: 'running',
    };
    this.addJob(job);
    const onProgress: ProgressReporter = () => undefined;
    this.active = true;

    const work = (async (): Promise<void> => {
      const delegates = (this.options.approvers?.() ?? []).filter((d) => String(d.owner) !== apiOwner(key.id));
      const first = await this.options.daemon.handleCommand(command, onProgress, { owner: apiOwner(key.id), delegates });
      if (first.status !== 'approval_required') {
        this.finish(job, first);
        return;
      }
      const pending = delegates.length === 0
        ? undefined
        : this.options.requestApproval?.(first, 'API key "' + key.name + '" (' + key.id + ')');
      job.state = 'approval_required';
      job.approval = {
        id: first.approvalId,
        expiresAt: first.expiresAt,
        command: clean(first.command),
        description: clean(first.description),
        reasons: first.reasons.map((reason) => clean(reason)),
        isDestructive: first.isDestructive,
        routed: pending !== undefined,
      };
      logger.info('API command needs approval; sent to the machine owner', {
        keyId: key.id,
        approvalId: first.approvalId,
        routed: pending !== undefined,
      });
      if (pending === undefined) return;
      void pending.then(
        (outcome) => {
          if (job.state !== 'approval_required') return;
          if (outcome === 'denied') {
            job.state = 'denied';
            job.finishedAt = this.now();
          } else {
            this.finish(job, outcome);
          }
        },
        () => undefined,
      );
    })().catch((err: unknown) => {
      logger.warn('API command failed', { keyId: key.id, reason: err instanceof Error ? err.message : String(err) });
      this.finish(job, { status: 'error', reason: 'Internal error.' });
    });
    void work.finally(() => {
      this.active = false;
    });
    return { job, work };
  }

  /** The job as a key may see it. Output only with commands:read. */
  private view(job: ApiJob, withOutput: boolean): Record<string, unknown> {
    if (job.state === 'approval_required' && job.approval !== undefined && job.approval.expiresAt <= this.now()) {
      job.state = 'expired';
      job.finishedAt = job.approval.expiresAt;
    }
    const base: Record<string, unknown> = {
      id: job.id,
      status: job.state === 'finished' ? job.result?.status ?? 'error' : job.state,
      request: job.request,
      createdAt: new Date(job.createdAt).toISOString(),
      ...(job.finishedAt === undefined ? {} : { finishedAt: new Date(job.finishedAt).toISOString() }),
    };
    if (job.approval !== undefined) {
      base['approvalId'] = job.approval.id;
      base['approval'] = {
        command: job.approval.command,
        description: job.approval.description,
        reasons: job.approval.reasons,
        isDestructive: job.approval.isDestructive,
        expiresAt: new Date(job.approval.expiresAt).toISOString(),
      };
      if (job.state === 'approval_required') base['message'] = job.approval.routed ? API_APPROVAL_MESSAGE : NO_APPROVER_MESSAGE;
      if (job.state === 'denied') base['message'] = 'A person denied this command. Nothing was run.';
      if (job.state === 'expired') base['message'] = 'Nobody approved this command in time. Nothing was run.';
    }
    if (job.state === 'running') base['message'] = 'Still running. Poll GET /v1/commands/' + job.id + '.';
    const result = job.result;
    if (job.state !== 'finished' || result === undefined) return base;

    const hasOutput = result.output !== undefined;
    return {
      ...base,
      success: (result.status === 'completed') || (result.status === 'tool_result' && result.isError !== true),
      ...(result.command === undefined ? {} : { command: result.command }),
      ...(result.tool === undefined ? {} : { tool: result.tool }),
      ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
      ...(result.attempts === undefined ? {} : { attempts: result.attempts }),
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      ...(result.message === undefined ? {} : { message: result.message }),
      ...(result.upgradeUrl === undefined ? {} : { upgradeUrl: result.upgradeUrl }),
      ...(hasOutput && withOutput ? { output: result.output } : {}),
      ...(hasOutput && withOutput && result.outputTruncated === true ? { outputTruncated: true } : {}),
      ...(hasOutput && !withOutput ? { outputOmitted: true } : {}),
    };
  }

  private rateAllowed(res: http.ServerResponse, id: string): boolean {
    const now = this.now();
    const recent = (this.attempts.get(id) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
    if (recent.length >= this.limit) {
      this.attempts.set(id, recent);
      const retry = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - (recent[0] ?? now))) / 1000));
      this.send(
        res,
        429,
        { error: 'rate_limited', message: 'Too many requests for this key. Try again in ' + retry + ' s.' },
        { 'Retry-After': String(retry) },
      );
      return false;
    }
    recent.push(now);
    this.attempts.set(id, recent);
    for (const [key, times] of this.attempts) {
      if (key !== id && times.every((at) => now - at >= RATE_WINDOW_MS)) this.attempts.delete(key);
    }
    return true;
  }
}

/**
 * Start the API server, or log why not and return undefined: a port in use
 * must not take the daemon down with it.
 */
export async function startApiServer(options: ApiServerOptions): Promise<ApiServer | undefined> {
  const server = new ApiServer(options);
  try {
    await server.start();
    return server;
  } catch (err) {
    logger.warn('API server did not start; the daemon keeps running without it', {
      host: options.host,
      port: options.port,
      reason: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}
