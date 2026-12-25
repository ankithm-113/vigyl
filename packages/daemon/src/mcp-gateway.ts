/**
 * The MCP gateway (part 3, feature 128): one local Streamable HTTP endpoint
 * in front of every configured MCP server, for other MCP clients (Claude
 * Desktop, Cursor, an IDE agent) on this machine.
 *
 *   POST /mcp   JSON-RPC over Streamable HTTP, stateless, JSON responses.
 *
 * It runs inside the daemon (config `mcp_gateway`), because that is where
 * the hub, the policy engine, the approval store and the owner's app are.
 * What it enforces, per call:
 *
 *   - loopback only: it listens on 127.0.0.1 / ::1 / localhost (the schema
 *     refuses anything else), and a request whose Host or Origin is not
 *     loopback is refused, so a web page cannot reach it by DNS rebinding.
 *   - a Vigyl API key with the `mcp:gateway` scope, as `Authorization:
 *     Bearer` only (vigyl api-key create --scope mcp:gateway). One 401 for
 *     missing, unknown, expired or revoked.
 *   - a per-key rate limit over every request.
 *   - the daemon's own rules (daemon.gatewayToolCall): mcp_access, the policy
 *     file, the tool gate, the deploy error budget. A call that needs a person
 *     is filed as an ordinary approval for owner api:<keyId> and shown to the
 *     machine owner; the client waits for the answer. No tool here approves,
 *     and the approval store refuses any claim by an api: owner.
 *   - every call in the audit log (mcp_gateway_call), with the outcome.
 *   - results pass through the hub, which strips vault-resolved secrets and
 *     masks personal data (mcp-guy.ts); credential-shaped text is redacted
 *     once more here before it leaves.
 */
import * as http from 'http';
import * as path from 'path';
import { ApiKeyStore, type AuthenticatedKey } from './api-keys';
import { apiOwner, bearerToken, type ApiKeyLookup, type ApprovalOutcome } from './api-server';
import { audit } from './audit-log';
import type { ApprovalRequiredResult, CommandResult } from './daemon';
import type { ApprovalDelegate } from './hitl';
import { logger, redactSecrets } from './logger';
import type { McpTool, McpToolCall } from './mcp-guy';
import { isLoopbackHostname } from './mcp-remote';
import { DEFAULT_MCP_GATEWAY_PORT } from './mcp-gateway-config';

export const MCP_GATEWAY_PATH = '/mcp';
export const MCP_GATEWAY_SCOPE = 'mcp:gateway';
export const MAX_GATEWAY_BODY_BYTES = 256 * 1024;
const RATE_WINDOW_MS = 60_000;
/** Longest text returned for one call. */
export const MAX_GATEWAY_RESULT_CHARS = 48_000;

/** What the gateway needs from the daemon. VigylDaemon has it; tests fake it. */
export interface GatewayDaemon {
  gatewayTools(): readonly McpTool[];
  gatewayToolCall(call: McpToolCall, owner: string, delegates: readonly ApprovalDelegate[]): Promise<CommandResult>;
}

export interface McpGatewayOptions {
  daemon: GatewayDaemon;
  /** The workspace: .vigyl/api-keys.json and the audit log live there. */
  workspaceRoot: string;
  keys?: ApiKeyLookup;
  host?: string;
  port?: number;
  requestsPerMinute?: number;
  /**
   * Who may approve what a client asks for: the machine owner's chats and app
   * devices, read on every call. Never the client's key.
   */
  approvers?: () => readonly ApprovalDelegate[];
  /** Show an approval to the owner; resolves with their answer (run.ts askOwner). */
  requestApproval?: (result: ApprovalRequiredResult, requestedBy: string) => Promise<ApprovalOutcome> | undefined;
  /** How long a call waits for that answer. */
  approvalWaitMs?: number;
  /** Where audit entries go (tests). Default: audit() in the workspace's .vigyl. */
  audit?: (entry: { actor: string; target: string; outcome: 'success' | 'failure' | 'denied' | 'pending'; detail: Record<string, unknown> }) => void;
  now?: () => number;
}

/** An MCP tool result. */
export interface GatewayToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

function textResult(text: string, isError = false): GatewayToolResult {
  let body = String(redactSecrets(text));
  if (body.length > MAX_GATEWAY_RESULT_CHARS) body = body.slice(0, MAX_GATEWAY_RESULT_CHARS) + ' … (truncated)';
  return { content: [{ type: 'text', text: body }], ...(isError ? { isError: true } : {}) };
}

/** The words a client is given when a person must decide. Never "approved". */
export const GATEWAY_WAITING_TEXT =
  'This call needs a person to approve it. It has been sent to the machine owner; this client cannot approve it.';

/** Turn the daemon's answer into what the client sees. */
export function gatewayResultFrom(result: CommandResult | 'denied' | 'timeout' | 'unrouted'): GatewayToolResult {
  if (result === 'denied') return textResult('A person denied this call. Nothing was run.', true);
  if (result === 'timeout') {
    return textResult('Nobody answered the approval in time. Nothing has run yet; if the owner approves it later it runs then, and this client will not see the result.', true);
  }
  if (result === 'unrouted') return textResult(GATEWAY_WAITING_TEXT + ' No approver is set up to receive it, so it will expire.', true);
  const value = result as unknown as Record<string, unknown>;
  switch (value['status']) {
    case 'tool_result':
      return textResult(String(value['text'] ?? ''), value['isError'] === true);
    case 'rejected':
      return textResult('Refused: ' + String(value['reason'] ?? 'not allowed'), true);
    case 'approval_required':
      return textResult(GATEWAY_WAITING_TEXT, true);
    default:
      return textResult('The call did not complete (' + String(value['status'] ?? 'unknown') + ').', true);
  }
}

/** Is this Host header (or Origin's host) on this machine? */
export function loopbackAuthority(value: string | undefined): boolean {
  if (value === undefined || value === '') return false;
  let host = value;
  if (host.includes('://')) {
    try {
      host = new URL(host).host;
    } catch {
      return false;
    }
  }
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end > 0 && isLoopbackHostname(host.slice(0, end + 1));
  }
  const colon = host.lastIndexOf(':');
  return isLoopbackHostname(colon >= 0 ? host.slice(0, colon) : host);
}

export class McpGateway {
  private server?: http.Server;
  private readonly keys: ApiKeyLookup;
  private readonly limit: number;
  private readonly attempts = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(private readonly options: McpGatewayOptions) {
    this.keys = options.keys ?? new ApiKeyStore(options.workspaceRoot);
    this.limit = options.requestsPerMinute ?? 60;
    this.now = options.now ?? Date.now;
  }

  get port(): number | undefined {
    const address = this.server?.address();
    return address !== null && typeof address === 'object' ? address.port : undefined;
  }

  async start(): Promise<void> {
    const host = this.options.host ?? '127.0.0.1';
    if (!isLoopbackHostname(host === '::1' ? '[::1]' : host)) throw new Error('The MCP gateway listens only on a loopback address.');
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        logger.warn('MCP gateway request failed', { reason: error instanceof Error ? error.message : String(error) });
        if (!res.headersSent) this.json(res, 500, { error: 'internal' });
        else res.end();
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port ?? DEFAULT_MCP_GATEWAY_PORT, host, () => resolve());
    });
    logger.info('MCP gateway listening', { host, port: this.port });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (server === undefined) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
    res.end(JSON.stringify(body));
  }

  private rateAllowed(id: string): number | undefined {
    const now = this.now();
    const recent = (this.attempts.get(id) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
    if (recent.length >= this.limit) {
      this.attempts.set(id, recent);
      return Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - (recent[0] ?? now))) / 1000));
    }
    recent.push(now);
    this.attempts.set(id, recent);
    return undefined;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // DNS rebinding: a page on another site that resolves to 127.0.0.1 still sends its own Host.
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!loopbackAuthority(req.headers.host) || (origin !== undefined && !loopbackAuthority(origin))) {
      req.resume();
      this.json(res, 403, { error: 'forbidden', message: 'The MCP gateway accepts requests from this machine only.' });
      return;
    }
    if (url.pathname !== MCP_GATEWAY_PATH) {
      req.resume();
      this.json(res, 404, { error: 'not_found' });
      return;
    }
    const key = this.authenticate(req);
    if (key === undefined) {
      req.resume();
      this.json(res, 401, { error: 'unauthorized', message: 'Missing or invalid key.' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }
    const retry = this.rateAllowed(key.id);
    if (retry !== undefined) {
      req.resume();
      this.json(res, 429, { error: 'rate_limited', message: 'Too many requests for this key. Try again in ' + retry + ' s.' }, { 'Retry-After': String(retry) });
      return;
    }
    if (req.method !== 'POST') {
      // Stateless: no GET stream and no session to DELETE.
      req.resume();
      this.json(res, 405, { error: 'method', message: 'POST only.' }, { Allow: 'POST' });
      return;
    }
    const body = await readJsonBody(req);
    if (!body.ok) {
      this.json(res, body.status, { jsonrpc: '2.0', id: null, error: { code: -32700, message: body.message } });
      return;
    }
    this.keys.touch?.(key.id);
    await this.serve(req, res, body.value, key);
  }

  private authenticate(req: http.IncomingMessage): AuthenticatedKey | undefined {
    const key = this.keys.authenticate(bearerToken(req.headers.authorization));
    if (key === undefined) return undefined;
    return (key.scopes as readonly string[]).includes(MCP_GATEWAY_SCOPE) ? key : undefined;
  }

  /** One request through a fresh stateless SDK server, with this key's identity in the handlers. */
  private async serve(req: http.IncomingMessage, res: http.ServerResponse, body: unknown, key: AuthenticatedKey): Promise<void> {
    /* eslint-disable @typescript-eslint/no-var-requires */
    const { Server } = require('@modelcontextprotocol/sdk/server/index.js') as {
      Server: new (info: { name: string; version: string }, options: { capabilities: object }) => {
        setRequestHandler(schema: unknown, handler: (request: { params: Record<string, unknown> }) => Promise<unknown>): void;
        connect(transport: unknown): Promise<void>;
        close(): Promise<void>;
      };
    };
    const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js') as {
      StreamableHTTPServerTransport: new (options: { sessionIdGenerator: undefined; enableJsonResponse: boolean }) => {
        handleRequest(req: http.IncomingMessage, res: http.ServerResponse, body: unknown): Promise<void>;
        close(): Promise<void>;
      };
    };
    const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js') as {
      ListToolsRequestSchema: unknown;
      CallToolRequestSchema: unknown;
    };
    /* eslint-enable @typescript-eslint/no-var-requires */
    const server = new Server({ name: 'vigyl-gateway', version: '2.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.listTools() }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => this.callTool(request.params, key));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  /** The tools as clients see them; readOnlyHint is Vigyl's verdict, not the server's claim. */
  listTools(): Array<Record<string, unknown>> {
    return this.options.daemon.gatewayTools().map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema !== undefined && typeof tool.inputSchema === 'object' && Object.keys(tool.inputSchema).length > 0 ? tool.inputSchema : { type: 'object' },
      annotations: { readOnlyHint: tool.readOnly === true && tool.destructive !== true, destructiveHint: tool.destructive === true },
    }));
  }

  /** One tools/call: the daemon decides, a person approves if asked, the audit log hears all of it. */
  async callTool(params: Record<string, unknown>, key: AuthenticatedKey): Promise<GatewayToolResult> {
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    const rawArgs = params['arguments'];
    const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
    const owner = apiOwner(key.id);
    const tool = this.options.daemon.gatewayTools().find((candidate) => candidate.name === name);
    if (tool === undefined) {
      this.record(owner, name, 'denied', { client: key.id, reason: 'unknown tool' });
      return textResult('"' + name.slice(0, 80) + '" is not a tool this gateway offers.', true);
    }
    const call: McpToolCall = {
      tool: tool.name,
      serverId: tool.serverId,
      args,
      description: 'MCP gateway client "' + key.name + '" calls ' + tool.name,
    };
    const first = await this.options.daemon.gatewayToolCall(call, owner, this.options.approvers?.() ?? []);
    if (first.status !== 'approval_required') {
      const outcome = first.status === 'rejected' ? 'denied' : first.status === 'tool_result' && first.isError !== true ? 'success' : 'failure';
      this.record(owner, tool.name, outcome, { client: key.id, server: tool.serverId, status: first.status });
      return gatewayResultFrom(first);
    }
    this.record(owner, tool.name, 'pending', { client: key.id, server: tool.serverId, approvalId: first.approvalId });
    const answer = await this.waitForPerson(first, key);
    const outcome =
      answer === 'denied' ? 'denied' : answer === 'timeout' || answer === 'unrouted' ? 'failure' : answer.status === 'tool_result' && answer.isError !== true ? 'success' : 'failure';
    this.record(owner, tool.name, outcome, {
      client: key.id,
      server: tool.serverId,
      approvalId: first.approvalId,
      decided: typeof answer === 'string' ? answer : answer.status,
    });
    return gatewayResultFrom(answer);
  }

  private async waitForPerson(first: ApprovalRequiredResult, key: AuthenticatedKey): Promise<CommandResult | 'denied' | 'timeout' | 'unrouted'> {
    // Nobody to ask: say so now rather than hold the client until the approval expires.
    if ((this.options.approvers?.() ?? []).length === 0) return 'unrouted';
    const pending = this.options.requestApproval?.(first, 'MCP gateway client "' + key.name + '" (' + key.id + ')');
    if (pending === undefined) return 'unrouted';
    const waitMs = this.options.approvalWaitMs ?? Math.max(0, first.expiresAt - this.now());
    let timer: NodeJS.Timeout | undefined;
    // Not unref'd: the call awaits this deadline, and it is always cleared.
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), waitMs);
    });
    try {
      return await Promise.race([pending, deadline]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private record(actor: string, target: string, outcome: 'success' | 'failure' | 'denied' | 'pending', detail: Record<string, unknown>): void {
    const entry = { actor, target: target.slice(0, 200), outcome, detail };
    try {
      if (this.options.audit) this.options.audit(entry);
      else audit(path.join(this.options.workspaceRoot, '.vigyl'), { type: 'mcp_gateway_call', ...entry });
    } catch (error) {
      logger.warn('Could not audit an MCP gateway call', { reason: error instanceof Error ? error.message : String(error) });
    }
  }
}

type JsonBody = { ok: true; value: unknown } | { ok: false; status: number; message: string };

function readJsonBody(req: http.IncomingMessage): Promise<JsonBody> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_GATEWAY_BODY_BYTES) {
        settled = true;
        resolve({ ok: false, status: 413, message: 'Request body too large.' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch {
        resolve({ ok: false, status: 400, message: 'The body is not valid JSON.' });
      }
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400, message: 'Could not read the request.' });
    });
  });
}

/** Start the gateway, or log why not: a port in use must not take the daemon down. */
export async function startMcpGateway(options: McpGatewayOptions): Promise<McpGateway | undefined> {
  const gateway = new McpGateway(options);
  try {
    await gateway.start();
    return gateway;
  } catch (err) {
    logger.warn('MCP gateway did not start; the daemon keeps running without it', {
      port: options.port,
      reason: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}
