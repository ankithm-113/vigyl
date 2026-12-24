/**
 * The incoming-webhook listener (Month 6): POST /webhook/<id> runs one Vigyl
 * request, so Zapier, n8n or Make can trigger the daemon.
 *
 * Off by default (webhooks.enabled) and a separate listener from the
 * dashboard, which stays 127.0.0.1-only. The host is a setting because Zapier
 * is in the cloud and needs an address it can reach; a non-loopback host gets
 * a warning, since this is plain HTTP.
 *
 * What the Month 6 guide's version got wrong, and what this one does:
 *   - `approved: true` in the body skipped the approval gate on any webhook.
 *     Here a command the daemon wants approved runs only when the webhook's
 *     allowDestructive is on AND the body says approved: true; otherwise the
 *     approval is denied and the answer is 403.
 *   - the signature was optional "for testing". Here it is always required,
 *     covers a timestamp that must be within 5 minutes, is compared in
 *     constant time, and a signature already used is refused (replay).
 *   - GET /api/webhooks listed every webhook with no authentication. Listing
 *     is CLI-only; this server has one route.
 *   - its own destructive-command regex decided what needed approval. Here
 *     the daemon decides: commands go through daemon.handleCommand, so the
 *     command policy, the approval store, the free tier, self-heal and
 *     history are the same as from Telegram.
 *
 * Month 12: a webhook whose source is "github" or "gitlab" takes that
 * provider's CI events for CI self-heal (ci-heal.ts). Its body is verified the
 * provider's way (X-Hub-Signature-256 HMAC, or X-Gitlab-Token compared in
 * constant time) before it is parsed; a body that fails is dropped with 401
 * and logged without any of its content. A verified event is handed to the
 * `ci` option and answered 202 at once: the heal itself asks a person.
 */
import * as http from 'http';
import type { CommandResult } from './daemon';
import { summarizeResult, validCommandText, MAX_COMMAND_CHARS } from './dashboard-terminal';
import { logger } from './logger';
import type { ProgressReporter } from './self-heal';
import { isLoopbackHost } from './ws-server';
import {
  GITHUB_DELIVERY_HEADER,
  GITHUB_EVENT_HEADER,
  GITHUB_SIGNATURE_HEADER,
  GITLAB_EVENT_HEADER,
  GITLAB_EVENT_UUID_HEADER,
  GITLAB_TOKEN_HEADER,
  verifyGithubSignature,
  verifyGitlabToken,
} from './ci-heal';
import {
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WebhookStore,
  parseWebhookSignature,
  parseWebhookTimestamp,
  verifyWebhookSignature,
  type WebhookRecord,
} from './webhooks';

/** The three daemon calls a webhook needs. VigylDaemon has them; tests fake them. */
export interface WebhookCommands {
  handleCommand(text: string, onProgress: ProgressReporter, options: { owner: string }): Promise<CommandResult>;
  approve(approvalId: string, onProgress: ProgressReporter, options: { owner: string }): Promise<CommandResult>;
  deny(approvalId: string, options: { owner: string }): boolean;
}

/** A verified CI event (Month 12), for the daemon's CI heal. */
export interface CiWebhookInput {
  source: 'github' | 'gitlab';
  /** X-GitHub-Event or X-Gitlab-Event. */
  eventName: string | undefined;
  body: unknown;
  webhookId: string;
}

export type CiWebhookHandler = (input: CiWebhookInput) => { accepted: boolean; reason?: string };

/** Where the server looks webhooks up. WebhookStore has it. */
export interface WebhookLookup {
  find(id: string): WebhookRecord | undefined;
}

export interface WebhookServerOptions {
  daemon: WebhookCommands;
  /** The workspace whose .vigyl/webhooks.json is read, or a lookup (tests). */
  workspaceRoot?: string;
  store?: WebhookLookup;
  host?: string;
  port?: number;
  /** Accepted requests per webhook per minute. */
  requestsPerMinute?: number;
  /** Answer 202 when the command has not finished by then (Zapier gives up at 30 s). */
  responseTimeoutMs?: number;
  /** How far the timestamp may be from now, either way. */
  toleranceSeconds?: number;
  /** Clock in ms, for tests. */
  now?: () => number;
  /** Takes verified github/gitlab events (Month 12). Without it they are acknowledged and ignored. */
  ci?: CiWebhookHandler;
  /**
   * Extra POST routes by exact path (Month 14: /teams/messages). Each does its
   * own authentication; none is added unless its feature is enabled.
   */
  routes?: Readonly<Record<string, WebhookRoute>>;
  /**
   * Routes outside /webhook/<id> that read the request themselves (Month 14:
   * /whatsapp/webhook, /email/inbound). Each verifies its own sender.
   */
  rawRoutes?: readonly RawWebhookRoute[];
}

/** What an extra route receives, and what it answers. */
export interface WebhookRouteRequest {
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** A route that handles the whole request, method and body included. */
export interface RawWebhookRoute {
  matches(pathname: string): boolean;
  handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
}

export interface WebhookRouteResponse {
  status: number;
  body?: unknown;
}

export type WebhookRoute = (request: WebhookRouteRequest) => Promise<WebhookRouteResponse>;

/** Body cap for extra routes: Bot Framework activities are larger than a webhook call. */
export const MAX_ROUTE_BODY_BYTES = 256 * 1024;

export const DEFAULT_WEBHOOK_PORT = 8474;
export const WEBHOOK_PATH_PREFIX = '/webhook/';
export const MAX_WEBHOOK_BODY_BYTES = 8 * 1024;
/** A workflow_run payload is tens of kB; GitLab pipeline hooks list every job. */
export const MAX_CI_WEBHOOK_BODY_BYTES = 512 * 1024;
/** How long a CI delivery id is remembered, so a redelivery is not handled twice. */
const CI_DELIVERY_TTL_MS = 60 * 60 * 1000;
export const WEBHOOK_TOLERANCE_SECONDS = 300;
export const WEBHOOK_RESPONSE_TIMEOUT_MS = 25_000;
const DEFAULT_REQUESTS_PER_MINUTE = 30;
const RATE_WINDOW_MS = 60_000;
/** Signatures remembered for replay checks. Only signed requests add one. */
const MAX_SEEN_SIGNATURES = 10_000;
const ID_SEGMENT = new RegExp('^/webhook/([A-Za-z0-9_-]{1,64})$');
/** Used when the id is unknown, so a miss costs the same HMAC as a hit. */
const DUMMY_SECRET = 'whsec_' + '0'.repeat(48);

/** The owner key a webhook's commands, history and approvals are filed under. */
export function webhookOwner(id: string): string {
  return 'webhook:' + id;
}

export const WEBHOOK_APPROVAL_MESSAGE =
  'This command needs approval. A webhook only runs it when allowDestructive is on for this webhook ' +
  '(vigyl webhook allow-destructive <id> on) and the request says approved: true.';

const UNAUTHORIZED = { error: 'unauthorized', message: 'Missing or invalid webhook signature.' } as const;

/** The warning logged when webhooks.host is not loopback, or null when it is. */
export function webhookBindingWarning(host: string): string | null {
  if (isLoopbackHost(host)) return null;
  const where = host === '0.0.0.0' || host === '::' ? 'every network interface' : host;
  return (
    'Webhook server is listening on ' + where + ', reachable from the network. ' +
    'Traffic is plain HTTP with no TLS: anyone on the path can read commands and output. ' +
    'Put it behind TLS (a reverse proxy such as Caddy or nginx, or a tunnel such as cloudflared), ' +
    'or set webhooks.host to 127.0.0.1 and expose only the tunnel.'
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

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export type BodyResult = { ok: true; body: Buffer } | { ok: false; status: number; message: string };

function readBody(req: http.IncomingMessage, max = MAX_WEBHOOK_BODY_BYTES): Promise<BodyResult> {
  const tooLarge = 'Request body too large (' + Math.round(max / 1024) + ' KB at most).';
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > max) {
      req.resume();
      resolve({ ok: false, status: 413, message: tooLarge });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > max) {
        settled = true;
        resolve({ ok: false, status: 413, message: tooLarge });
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

/** The capped body reader, for raw routes. */
export const readWebhookBody = readBody;

/** The response body for a finished command, and its HTTP status. */
export function webhookResponse(result: CommandResult): { status: number; body: Record<string, unknown> } {
  const summary = summarizeResult(result);
  switch (summary.status) {
    case 'completed':
    case 'failed':
      return {
        status: 200,
        body: {
          success: summary.status === 'completed',
          status: summary.status,
          command: summary.command,
          exitCode: summary.exitCode,
          attempts: summary.attempts,
          output: summary.output,
          ...(summary.outputTruncated === true ? { outputTruncated: true } : {}),
          ...(summary.reason === undefined ? {} : { reason: summary.reason }),
          ...(summary.message === undefined ? {} : { message: summary.message }),
        },
      };
    case 'tool_result':
      return {
        status: 200,
        body: {
          success: summary.isError !== true,
          status: summary.status,
          tool: summary.tool,
          output: summary.output,
          ...(summary.outputTruncated === true ? { outputTruncated: true } : {}),
        },
      };
    case 'limit_reached':
      return {
        status: 402,
        body: {
          success: false,
          status: summary.status,
          message: summary.message,
          ...(summary.upgradeUrl === undefined ? {} : { upgradeUrl: summary.upgradeUrl }),
        },
      };
    case 'rejected':
      return {
        status: 422,
        body: {
          success: false,
          status: summary.status,
          ...(summary.command === undefined ? {} : { command: summary.command }),
          reason: summary.reason,
        },
      };
    case 'busy':
      return { status: 409, body: { success: false, status: 'busy', reason: summary.reason } };
    case 'approval_required':
      // Never sent: the server denies or approves first. Kept total for the type.
      return { status: 403, body: { success: false, error: 'approval_required', message: WEBHOOK_APPROVAL_MESSAGE } };
    case 'error':
    default:
      return { status: 500, body: { success: false, status: 'error', reason: summary.reason } };
  }
}

export class WebhookServer {
  private server: http.Server | undefined;
  private readonly store: WebhookLookup;
  private readonly now: () => number;
  private readonly limit: number;
  private readonly responseTimeoutMs: number;
  private readonly toleranceSeconds: number;
  /** id -> accepted request times in the last minute. */
  private readonly attempts = new Map<string, number[]>();
  /** id:signature -> when it stops mattering (the timestamp leaves the window). */
  private readonly seen = new Map<string, number>();
  private active = false;

  constructor(private readonly options: WebhookServerOptions) {
    if (options.store !== undefined) this.store = options.store;
    else if (options.workspaceRoot !== undefined) this.store = new WebhookStore(options.workspaceRoot);
    else throw new Error('WebhookServer needs a workspaceRoot or a store');
    this.now = options.now ?? Date.now;
    this.limit = options.requestsPerMinute ?? DEFAULT_REQUESTS_PER_MINUTE;
    this.responseTimeoutMs = options.responseTimeoutMs ?? WEBHOOK_RESPONSE_TIMEOUT_MS;
    this.toleranceSeconds = options.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS;
  }

  /** Whether a webhook command is still running. */
  get busy(): boolean {
    return this.active;
  }

  /** Listen; resolves with the bound port. Rejects when the port cannot be bound. */
  async start(): Promise<number> {
    if (this.server) throw new Error('Webhook server already started');
    const host = this.options.host ?? '127.0.0.1';
    const port = this.options.port ?? DEFAULT_WEBHOOK_PORT;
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
    server.on('error', (err) => logger.warn('Webhook server error', { reason: err.message }));
    this.server = server;
    const actual = (server.address() as { port: number } | null)?.port ?? port;
    logger.info('Webhook server started', { host, port: actual });
    const warning = webhookBindingWarning(host);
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
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://webhook.invalid').pathname;
    } catch {
      req.resume();
      this.send(res, 400, { error: 'bad_request', message: 'Bad request.' });
      return;
    }
    const routes = this.options.routes;
    if (routes !== undefined && Object.prototype.hasOwnProperty.call(routes, pathname)) {
      const route = routes[pathname] as WebhookRoute;
      void this.extraRoute(req, res, route).catch((err: unknown) => {
        logger.warn('Webhook route failed', { path: pathname, reason: err instanceof Error ? err.message : String(err) });
        this.send(res, 500, { error: 'internal', message: 'Internal error.' });
      });
      return;
    }
    const match = ID_SEGMENT.exec(pathname);
    if (match === null || match[1] === undefined) {
      const raw = this.options.rawRoutes?.find((route) => route.matches(pathname));
      if (raw !== undefined) {
        void raw.handle(req, res).catch((err: unknown) => {
          logger.warn('Webhook route failed', { path: pathname, reason: err instanceof Error ? err.message : String(err) });
          this.send(res, 500, { error: 'internal', message: 'Internal error.' });
        });
        return;
      }
      req.resume();
      this.send(res, 404, { error: 'not_found', message: 'Not found.' });
      return;
    }
    if (req.method !== 'POST') {
      req.resume();
      this.send(res, 405, { error: 'method', message: 'Method not allowed.' }, { Allow: 'POST' });
      return;
    }
    const id = match[1];
    void this.post(req, res, id).catch((err: unknown) => {
      logger.warn('Webhook request failed', { reason: err instanceof Error ? err.message : String(err) });
      this.send(res, 500, { error: 'internal', message: 'Internal error.' });
    });
  }

  /** An extra route: POST, JSON, its own body cap; the route authenticates. */
  private async extraRoute(req: http.IncomingMessage, res: http.ServerResponse, route: WebhookRoute): Promise<void> {
    if (req.method !== 'POST') {
      req.resume();
      this.send(res, 405, { error: 'method', message: 'Method not allowed.' }, { Allow: 'POST' });
      return;
    }
    if (!isJsonContentType(headerValue(req.headers['content-type']))) {
      req.resume();
      this.send(res, 415, { error: 'content_type', message: 'Send application/json.' });
      return;
    }
    const body = await readBody(req, MAX_ROUTE_BODY_BYTES);
    if (!body.ok) {
      this.send(res, body.status, { error: 'body', message: body.message }, { Connection: 'close' });
      return;
    }
    const answer = await route({ headers: req.headers, body: body.body });
    if (answer.body === undefined) {
      if (!res.headersSent) {
        res.writeHead(answer.status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end();
      }
      return;
    }
    this.send(res, answer.status, answer.body);
  }

  /**
   * The checks, in order: JSON content type, the size cap, then the signature
   * (unknown id, disabled webhook, bad or stale timestamp, wrong signature and
   * replay all give the same 401), then the body, the rate limit and busy.
   */
  private async post(req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
    const ciRecord = this.store.find(id);
    if (ciRecord !== undefined && (ciRecord.source === 'github' || ciRecord.source === 'gitlab')) {
      await this.postCi(req, res, ciRecord, ciRecord.source);
      return;
    }
    if (!isJsonContentType(headerValue(req.headers['content-type']))) {
      req.resume();
      this.send(res, 415, { error: 'content_type', message: 'Send application/json.' });
      return;
    }
    const body = await readBody(req);
    if (!body.ok) {
      this.send(res, body.status, { error: 'body', message: body.message }, { Connection: 'close' });
      return;
    }

    const webhook = this.authenticate(req, id, body.body);
    if (webhook === undefined) {
      this.send(res, 401, UNAUTHORIZED);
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
    const unknownKeys = Object.keys(fields).filter((key) => key !== 'command' && key !== 'approved');
    if (unknownKeys.length > 0) {
      this.send(res, 400, { error: 'body', message: 'Only "command" and "approved" are accepted.' });
      return;
    }
    if (!validCommandText(fields['command'])) {
      this.send(res, 400, {
        error: 'command',
        message: '"command" is 1 to ' + MAX_COMMAND_CHARS + ' characters on one line.',
      });
      return;
    }
    const approved = fields['approved'];
    if (approved !== undefined && typeof approved !== 'boolean') {
      this.send(res, 400, { error: 'approved', message: '"approved" must be true or false.' });
      return;
    }
    if (!this.rateAllowed(res, webhook.id)) return;
    if (this.active) {
      this.send(res, 409, { success: false, status: 'busy', reason: 'A webhook command is already running. Try again shortly.' });
      return;
    }

    // Spent only now, synchronously with the replay check in authenticate():
    // a request refused above for its body, rate or busy may be sent again.
    this.remember(webhook.id, req);
    const command = fields['command'].trim();
    logger.info('Webhook request accepted', { webhookId: webhook.id, name: webhook.name });
    await this.run(res, webhook, command, approved === true);
  }

  /** The webhook, when every part of the signature checks out; undefined otherwise. */
  private authenticate(req: http.IncomingMessage, id: string, body: Buffer): WebhookRecord | undefined {
    const timestampHeader = headerValue(req.headers[WEBHOOK_TIMESTAMP_HEADER]);
    const timestamp = parseWebhookTimestamp(timestampHeader);
    const signature = parseWebhookSignature(headerValue(req.headers[WEBHOOK_SIGNATURE_HEADER]));
    const record = this.store.find(id);
    // The HMAC is computed even for an unknown id, so the time taken does not say which ids exist.
    const valid =
      signature !== undefined &&
      timestampHeader !== undefined &&
      verifyWebhookSignature(record?.secret ?? DUMMY_SECRET, timestampHeader, body, signature);
    const fresh = timestamp !== undefined && Math.abs(this.now() / 1000 - timestamp) <= this.toleranceSeconds;
    const ciSource = record?.source === 'github' || record?.source === 'gitlab';
    if (record === undefined || ciSource || !record.enabled || !valid || !fresh || signature === undefined) {
      logger.warn('Webhook request refused', { webhookId: record === undefined ? 'unknown' : record.id });
      return undefined;
    }
    this.pruneSeen();
    if (this.seen.has(record.id + ':' + signature.toString('hex'))) {
      logger.warn('Webhook request refused: signature already used', { webhookId: record.id });
      return undefined;
    }
    if (this.seen.size >= MAX_SEEN_SIGNATURES) {
      // Full of live entries: refuse rather than forget one and allow its replay.
      logger.warn('Webhook replay cache is full; refusing until entries expire');
      return undefined;
    }
    return record;
  }

  /**
   * A github/gitlab webhook (Month 12): verify first, then acknowledge and
   * hand the event on. The body is never logged; a failure says only which
   * webhook refused it.
   */
  private async postCi(req: http.IncomingMessage, res: http.ServerResponse, record: WebhookRecord, source: 'github' | 'gitlab'): Promise<void> {
    if (!isJsonContentType(headerValue(req.headers['content-type']))) {
      req.resume();
      this.send(res, 415, { error: 'content_type', message: 'Send application/json (in GitHub, set the content type to application/json).' });
      return;
    }
    const body = await readBody(req, MAX_CI_WEBHOOK_BODY_BYTES);
    if (!body.ok) {
      this.send(res, body.status, { error: 'body', message: body.message }, { Connection: 'close' });
      return;
    }
    const verified = record.enabled && (source === 'github'
      ? verifyGithubSignature(record.secret, body.body, headerValue(req.headers[GITHUB_SIGNATURE_HEADER]))
      : verifyGitlabToken(record.secret, headerValue(req.headers[GITLAB_TOKEN_HEADER])));
    if (!verified) {
      logger.warn('CI webhook refused: verification failed', { webhookId: record.id, source });
      this.send(res, 401, UNAUTHORIZED);
      return;
    }
    const delivery = headerValue(req.headers[source === 'github' ? GITHUB_DELIVERY_HEADER : GITLAB_EVENT_UUID_HEADER]);
    const deliveryKey = delivery !== undefined && delivery.length > 0 && delivery.length <= 100 ? record.id + ':delivery:' + delivery : undefined;
    this.pruneSeen();
    if (deliveryKey !== undefined && this.seen.has(deliveryKey)) {
      this.send(res, 200, { status: 'duplicate', message: 'This delivery was already received.' });
      return;
    }
    if (!this.rateAllowed(res, record.id)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.body.toString('utf8'));
    } catch {
      this.send(res, 400, { error: 'json', message: 'The body is not valid JSON.' });
      return;
    }
    if (deliveryKey !== undefined && this.seen.size < MAX_SEEN_SIGNATURES) this.seen.set(deliveryKey, this.now() + CI_DELIVERY_TTL_MS);
    const eventName = headerValue(req.headers[source === 'github' ? GITHUB_EVENT_HEADER : GITLAB_EVENT_HEADER]);
    const handler = this.options.ci;
    if (handler === undefined) {
      this.send(res, 200, { status: 'ignored', reason: 'CI heal is not running on this daemon.' });
      return;
    }
    let reply: { accepted: boolean; reason?: string };
    try {
      reply = handler({ source, eventName, body: parsed, webhookId: record.id });
    } catch (err) {
      logger.warn('CI webhook handler failed', { webhookId: record.id, reason: err instanceof Error ? err.message : String(err) });
      this.send(res, 500, { error: 'internal', message: 'Internal error.' });
      return;
    }
    logger.info('CI webhook received', { webhookId: record.id, source, accepted: reply.accepted });
    if (reply.accepted) this.send(res, 202, { status: 'accepted' });
    else this.send(res, 200, { status: 'ignored', ...(reply.reason === undefined ? {} : { reason: reply.reason }) });
  }

  private remember(id: string, req: http.IncomingMessage): void {
    const signature = parseWebhookSignature(headerValue(req.headers[WEBHOOK_SIGNATURE_HEADER]));
    const timestamp = parseWebhookTimestamp(headerValue(req.headers[WEBHOOK_TIMESTAMP_HEADER]));
    if (signature === undefined || timestamp === undefined) return;
    this.seen.set(id + ':' + signature.toString('hex'), (timestamp + this.toleranceSeconds) * 1000);
  }

  private pruneSeen(): void {
    const now = this.now();
    for (const [key, until] of this.seen) {
      if (until < now) this.seen.delete(key);
    }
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
        { error: 'rate_limited', message: 'Too many requests for this webhook. Try again in ' + retry + ' s.' },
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

  /**
   * Run through the daemon. When it asks for approval, the webhook's own
   * setting and the request together decide; the approval store still checks
   * the owner, expiry and single use when it is claimed.
   */
  private async run(res: http.ServerResponse, webhook: WebhookRecord, command: string, approved: boolean): Promise<void> {
    const owner = webhookOwner(webhook.id);
    const onProgress: ProgressReporter = () => undefined;
    this.active = true;

    const work = (async (): Promise<{ status: number; body: Record<string, unknown> }> => {
      const first = await this.options.daemon.handleCommand(command, onProgress, { owner });
      if (first.status !== 'approval_required') return webhookResponse(first);
      if (webhook.allowDestructive && approved) {
        logger.info('Webhook approved a command (allowDestructive on, approved: true)', { webhookId: webhook.id });
        return webhookResponse(await this.options.daemon.approve(first.approvalId, onProgress, { owner }));
      }
      this.options.daemon.deny(first.approvalId, { owner });
      return {
        status: 403,
        body: { success: false, error: 'approval_required', message: WEBHOOK_APPROVAL_MESSAGE },
      };
    })().catch((err: unknown) => {
      logger.warn('Webhook command failed', {
        webhookId: webhook.id,
        reason: err instanceof Error ? err.message : String(err),
      });
      return { status: 500, body: { success: false, status: 'error', reason: 'Internal error.' } };
    });

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.responseTimeoutMs);
      timer.unref?.();
    });

    void work.finally(() => {
      this.active = false;
    });

    const outcome = await Promise.race([work, timeout]);
    if (timer) clearTimeout(timer);
    if (outcome === 'timeout') {
      this.send(res, 202, { status: 'running', message: 'Still running; see history (vigyl dashboard) for the result.' });
      void work.then((late) => {
        logger.info('Webhook command finished after the response', { webhookId: webhook.id, status: late.body['status'] });
      });
      return;
    }
    this.send(res, outcome.status, outcome.body);
  }
}

/**
 * Start the webhook server, or log why not and return undefined: a port in use
 * must not take the daemon down with it.
 */
export async function startWebhookServer(options: WebhookServerOptions): Promise<WebhookServer | undefined> {
  const server = new WebhookServer(options);
  try {
    await server.start();
    return server;
  } catch (err) {
    logger.warn('Webhook server did not start; the daemon keeps running without it', {
      host: options.host,
      port: options.port,
      reason: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}
