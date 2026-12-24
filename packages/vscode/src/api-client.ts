/**
 * A client for the local daemon's REST API (docs/API.md): run a request,
 * list and poll this key's commands, read the status. Nothing more.
 *
 * There is no approve call, because the API has none: an API key can never
 * approve, so neither can anything built on one. A command that needs a
 * person comes back as approval_required and waits for the phone or Telegram.
 */
import * as http from 'node:http';
import * as https from 'node:https';
import { DEFAULT_API_PORT, loopbackUrl } from './loopback';

export const MAX_COMMAND_CHARS = 2000;
export const REQUEST_TIMEOUT_MS = 35_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const COMMAND_ID = new RegExp('^cmd_[A-Za-z0-9_-]{16}$');

export interface ApprovalView {
  command?: string;
  description?: string;
  reasons?: string[];
  isDestructive?: boolean;
  expiresAt?: string;
}

export interface CommandView {
  id: string;
  status: string;
  request?: string;
  createdAt?: string;
  finishedAt?: string;
  success?: boolean;
  command?: string;
  tool?: string;
  exitCode?: number;
  attempts?: number;
  reason?: string;
  message?: string;
  output?: string;
  outputTruncated?: boolean;
  outputOmitted?: boolean;
  approvalId?: string;
  approval?: ApprovalView;
}

export interface StatusView {
  version?: string;
  uptimeSeconds?: number;
  plan?: string;
  busy?: boolean;
  pendingApprovals?: number;
  agents?: Record<string, string>;
}

export type ApiErrorKind = 'no_key' | 'unreachable' | 'timeout' | 'unauthorized' | 'forbidden' | 'http' | 'bad_response' | 'bad_input';

export class ApiError extends Error {
  constructor(readonly kind: ApiErrorKind, message: string, readonly status?: number) {
    super(message);
    this.name = 'ApiError';
  }
}

export function isCommandId(value: unknown): value is string {
  return typeof value === 'string' && COMMAND_ID.test(value);
}

/** The same rule the daemon applies: 1 to 2000 characters on one line, no control bytes. */
export function validRequestText(text: unknown): text is string {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_COMMAND_CHARS) return false;
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 32 || (code >= 127 && code < 160)) return false;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function toCommand(value: unknown): CommandView | undefined {
  if (!isRecord(value) || typeof value['id'] !== 'string' || typeof value['status'] !== 'string') return undefined;
  const approval = isRecord(value['approval']) ? value['approval'] : undefined;
  const view: CommandView = { id: value['id'], status: value['status'] };
  for (const name of ['request', 'createdAt', 'finishedAt', 'command', 'tool', 'reason', 'message', 'output', 'approvalId'] as const) {
    const text = str(value[name]);
    if (text !== undefined) view[name] = text;
  }
  if (typeof value['success'] === 'boolean') view.success = value['success'];
  if (typeof value['exitCode'] === 'number') view.exitCode = value['exitCode'];
  if (typeof value['attempts'] === 'number') view.attempts = value['attempts'];
  if (value['outputTruncated'] === true) view.outputTruncated = true;
  if (value['outputOmitted'] === true) view.outputOmitted = true;
  if (approval !== undefined) {
    view.approval = {
      ...(str(approval['command']) === undefined ? {} : { command: str(approval['command']) }),
      ...(str(approval['description']) === undefined ? {} : { description: str(approval['description']) }),
      ...(Array.isArray(approval['reasons']) ? { reasons: approval['reasons'].filter((r): r is string => typeof r === 'string') } : {}),
      ...(typeof approval['isDestructive'] === 'boolean' ? { isDestructive: approval['isDestructive'] } : {}),
      ...(str(approval['expiresAt']) === undefined ? {} : { expiresAt: str(approval['expiresAt']) }),
    };
  }
  return view;
}

export type Transport = (options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => http.ClientRequest;

export interface ApiClientOptions {
  /** A loopback URL (loopback.ts); anything else is refused here too. */
  baseUrl: string;
  key: () => PromiseLike<string | undefined>;
  timeoutMs?: number;
}

interface Answer {
  status: number;
  body: unknown;
}

export class VigylApiClient {
  private readonly protocol: 'http:' | 'https:';
  private readonly host: string;
  private readonly port: number;
  readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: ApiClientOptions) {
    const checked = loopbackUrl(options.baseUrl, DEFAULT_API_PORT);
    if (!checked.ok) throw new ApiError('bad_input', checked.reason);
    this.protocol = checked.protocol;
    // node:http wants an IPv6 host without its brackets.
    this.host = checked.host.startsWith('[') ? checked.host.slice(1, -1) : checked.host;
    this.port = checked.port;
    this.baseUrl = checked.url;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  async status(): Promise<StatusView> {
    const answer = await this.request('GET', '/v1/status');
    if (answer.status !== 200 || !isRecord(answer.body)) throw this.failure(answer);
    const body = answer.body;
    const agents: Record<string, string> = {};
    if (isRecord(body['agents'])) {
      for (const [name, state] of Object.entries(body['agents'])) if (typeof state === 'string') agents[name] = state;
    }
    return {
      ...(str(body['version']) === undefined ? {} : { version: str(body['version']) }),
      ...(typeof body['uptimeSeconds'] === 'number' ? { uptimeSeconds: body['uptimeSeconds'] } : {}),
      ...(str(body['plan']) === undefined ? {} : { plan: str(body['plan']) }),
      ...(typeof body['busy'] === 'boolean' ? { busy: body['busy'] } : {}),
      ...(typeof body['pendingApprovals'] === 'number' ? { pendingApprovals: body['pendingApprovals'] } : {}),
      agents,
    };
  }

  /** This key's recent commands, newest first. */
  async commands(): Promise<CommandView[]> {
    const answer = await this.request('GET', '/v1/commands');
    if (answer.status !== 200 || !isRecord(answer.body) || !Array.isArray(answer.body['commands'])) throw this.failure(answer);
    return answer.body['commands'].map(toCommand).filter((view): view is CommandView => view !== undefined);
  }

  async command(id: string): Promise<CommandView> {
    if (!isCommandId(id)) throw new ApiError('bad_input', 'Not a command id.');
    const answer = await this.request('GET', '/v1/commands/' + id);
    const view = answer.status === 200 ? toCommand(answer.body) : undefined;
    if (view === undefined) throw this.failure(answer);
    return view;
  }

  /**
   * POST /v1/commands with {"command"} and nothing else. Any answer that
   * describes a command (200 finished, 202 running or waiting for a person,
   * 402, 409, 422) is returned as is; the caller shows it.
   */
  async run(text: string): Promise<CommandView> {
    if (!validRequestText(text)) throw new ApiError('bad_input', 'A request is 1 to ' + MAX_COMMAND_CHARS + ' characters on one line.');
    const answer = await this.request('POST', '/v1/commands', JSON.stringify({ command: text.trim() }));
    const view = toCommand(answer.body);
    if (view === undefined) throw this.failure(answer);
    return view;
  }

  private failure(answer: Answer): ApiError {
    const message = isRecord(answer.body) ? str(answer.body['message']) : undefined;
    switch (answer.status) {
      case 401:
        return new ApiError('unauthorized', 'The daemon refused the API key (missing, expired or revoked). Run "Vigyl: Set API key".', 401);
      case 403:
        return new ApiError('forbidden', message ?? 'This API key does not have the scope for that.', 403);
      default:
        if (answer.status >= 200 && answer.status < 300) return new ApiError('bad_response', 'The daemon sent an answer this extension does not understand.', answer.status);
        return new ApiError('http', (message ?? 'The daemon answered ' + answer.status + '.'), answer.status);
    }
  }

  private async request(method: 'GET' | 'POST', path: string, body?: string): Promise<Answer> {
    const key = await this.options.key();
    if (key === undefined || key === '') throw new ApiError('no_key', 'No API key yet. Run "Vigyl: Set API key".');
    const headers: Record<string, string> = { Authorization: 'Bearer ' + key, Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(body));
    }
    const transport: Transport = this.protocol === 'https:' ? https.request : http.request;
    const where = this.baseUrl;
    return new Promise<Answer>((resolve, reject) => {
      let settled = false;
      const done = (error: ApiError | undefined, answer?: Answer): void => {
        if (settled) return;
        settled = true;
        if (error !== undefined) reject(error);
        else if (answer !== undefined) resolve(answer);
      };
      const req = transport({ host: this.host, port: this.port, path, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            done(new ApiError('bad_response', 'The daemon sent too much.'));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            done(new ApiError('bad_response', 'The daemon did not answer with JSON.', res.statusCode));
            return;
          }
          done(undefined, { status: res.statusCode ?? 0, body: parsed });
        });
        res.on('error', () => done(new ApiError('unreachable', 'The connection to the daemon broke.')));
      });
      // Not unref'd: the promise above waits on it.
      req.setTimeout(this.timeoutMs, () => {
        done(new ApiError('timeout', 'The daemon did not answer within ' + Math.round(this.timeoutMs / 1000) + ' s.'));
        req.destroy();
      });
      req.on('error', () => {
        done(new ApiError('unreachable', 'Nothing is answering at ' + where + '. Is the daemon running with api.enabled (docs/API.md)?'));
      });
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
}
