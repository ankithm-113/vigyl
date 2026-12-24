/**
 * Shared plumbing for the CI servers (GitLab, Jenkins, CircleCI, Azure DevOps).
 *
 * The rules every one of them keeps:
 * - the base URL is https; plain http only for 127.0.0.1 and [::1];
 * - tokens come from the environment and travel only in headers;
 * - redirects are never followed (they would resend the headers elsewhere);
 * - a request may not leave the configured base, whatever a path or a URL in
 *   a reply says;
 * - job and build logs are untrusted text: cleaned of terminal control codes,
 *   cut to their LAST lines, capped in bytes and fenced. CI self-heal reads
 *   exactly that tail.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { riskAnnotations, riskLabel, type Risk } from './risk';
import { asUntrustedData, capSize, errorResult } from './untrusted';

export type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_LOG_LINES = 300;
export const MAX_LOG_LINES = 2000;
/** Bytes of log text a tool returns; under untrusted.ts's 24 kB cap, which would cut the END. */
export const LOG_RESULT_BYTES = 20_000;
/** Raw bytes kept from the end of a streamed log, before cleaning and cutting to lines. */
export const LOG_KEEP_BYTES = 256 * 1024;
/** A log longer than this is refused rather than streamed for ever. */
export const MAX_LOG_STREAM_BYTES = 256 * 1024 * 1024;

export class CiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

/**
 * Read a base URL from the environment. Throws (the server refuses to start)
 * on anything but https, or http to the loopback address. The message names
 * the variable, never its value.
 */
export function parseBaseUrl(raw: string | undefined, variable: string, fallback?: string): string {
  const value = raw?.trim() || fallback;
  if (!value) throw new CiError(variable + ' is not set.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CiError(variable + ' is not a valid URL.');
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new CiError(variable + ' must use https (plain http only for 127.0.0.1 or [::1]).');
  }
  if (url.username || url.password) {
    throw new CiError(variable + ' must not contain a user name or password; use the token variables.');
  }
  if (url.search || url.hash) throw new CiError(variable + ' must not contain a query or a fragment.');
  let path = url.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  return url.origin + path;
}

export type Query = Record<string, string | number | boolean | undefined>;

export interface HttpRequest {
  method: 'GET' | 'POST';
  /** Appended to the base; callers build it from encoded segments. */
  path: string;
  query?: Query;
  json?: unknown;
  form?: Record<string, string>;
  /** A raw body with its own content type (Azure's JSON patch). */
  body?: string;
  contentType?: string;
  headers?: Record<string, string>;
  accept?: string;
  /** Keep only the end of a long text body (logs). */
  tail?: boolean;
}

export interface HttpReply {
  status: number;
  headers: Headers;
  text: string;
  /** Bytes the service sent; more than text holds when tail cut the front. */
  totalBytes: number;
  /** True when tail dropped the start of the body. */
  cut: boolean;
}

export interface ServiceOptions {
  /** "GitLab", used in every message. */
  service: string;
  base: string;
  /** [variable, value]; an empty value makes every call say "<variable> is not set." */
  credentials: Array<[string, string]>;
  authHeaders: () => Record<string, string>;
  /** Added to the 401 message: "Check GITLAB_TOKEN." */
  authHint: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

export interface HttpClient {
  readonly service: string;
  readonly base: string;
  request(req: HttpRequest): Promise<HttpReply>;
  json<T>(req: HttpRequest): Promise<T>;
  /** A URL from a reply as a path inside the base, or undefined if it points anywhere else. */
  inside(url: string): string | undefined;
  readonly timeoutMs: number;
}

function retryAfter(response: Response): string {
  const value = response.headers.get('retry-after')?.trim();
  if (!value || value.length > 10) return '';
  for (const char of value) if (char < '0' || char > '9') return '';
  return ' Retry after ' + Number(value) + ' seconds.';
}

/** Read a body with a hard byte cap, so a huge reply cannot exhaust memory before parsing. */
export async function readCapped(response: Response, max: number, service: string): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new CiError(service + ' response was too large.');
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new CiError(service + ' response was too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Stream a body and keep only its last `keep` bytes. */
async function readTail(response: Response, keep: number, service: string): Promise<{ text: string; total: number; cut: boolean }> {
  if (!response.body) return { text: '', total: 0, cut: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_LOG_STREAM_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new CiError(service + ' log is larger than ' + MAX_LOG_STREAM_BYTES / (1024 * 1024) + ' MB; too large to read.');
    }
    chunks.push(value);
    kept += value.byteLength;
    while (chunks.length > 1 && kept - chunks[0]!.byteLength >= keep) kept -= chunks.shift()!.byteLength;
  }
  let buffer = Buffer.concat(chunks);
  if (buffer.byteLength > keep) buffer = buffer.subarray(buffer.byteLength - keep);
  return { text: buffer.toString('utf8'), total, cut: total > buffer.byteLength };
}

/** The error strings a service put in a 4xx body, if it is JSON. */
function errorMessages(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const out: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string') out.push(value);
    else if (value && typeof value === 'object') out.push(JSON.stringify(value));
  };
  const p = parsed as { message?: unknown; error?: unknown; errors?: unknown };
  push(p.message);
  push(p.error);
  if (Array.isArray(p.errors)) p.errors.slice(0, 5).forEach(push);
  else push(p.errors);
  return out.slice(0, 5);
}

export function createHttpClient(options: ServiceOptions): HttpClient {
  const { service, base, credentials, authHeaders, authHint } = options;
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const baseUrl = new URL(base);
  const basePath = baseUrl.pathname === '/' ? '' : baseUrl.pathname;
  const secrets = credentials.map(([, value]) => value).filter((value) => value.length >= 4);

  const redact = (text: string): string => {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join('[redacted]');
    return out;
  };

  const within = (url: URL): boolean =>
    url.origin === baseUrl.origin &&
    (basePath === '' || url.pathname === basePath || url.pathname.startsWith(basePath + '/'));

  const inside = (raw: string): string | undefined => {
    let url: URL;
    try {
      url = new URL(raw, baseUrl.origin);
    } catch {
      return undefined;
    }
    if (!within(url)) return undefined;
    return url.pathname.slice(basePath.length) + url.search;
  };

  const request = async (req: HttpRequest): Promise<HttpReply> => {
    for (const [variable, value] of credentials) {
      if (!value) throw new CiError(variable + ' is not set.');
    }

    const url = new URL(base + req.path);
    for (const [name, value] of Object.entries(req.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    // Never let a path or parameter move the request off the configured base.
    if (!within(url)) throw new CiError('Refused a request outside the ' + service + ' base URL.');

    const headers: Record<string, string> = { Accept: req.accept ?? 'application/json', ...authHeaders(), ...(req.headers ?? {}) };
    let body: string | undefined;
    if (req.json !== undefined) {
      body = JSON.stringify(req.json);
      headers['Content-Type'] = 'application/json';
    } else if (req.form) {
      body = new URLSearchParams(req.form).toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (req.body !== undefined) {
      body = req.body;
      headers['Content-Type'] = req.contentType ?? 'text/plain';
    }

    // Logs can be long: they get twice the time.
    const limit = req.tail ? timeoutMs * 2 : timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limit);
    const tooSlow = service + ' did not answer within ' + Math.round(limit / 1000) + ' seconds.';
    try {
      let response: Response;
      try {
        response = await fetcher(url.toString(), {
          method: req.method,
          headers,
          body,
          // A redirect would resend the token headers to wherever it points.
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch {
        throw new CiError(controller.signal.aborted ? tooSlow : 'Could not reach ' + service + '.');
      }

      const status = response.status;
      if (status === 0 || (status >= 300 && status < 400)) {
        throw new CiError(service + ' answered with a redirect (HTTP ' + status + '); not followed. Check the base URL.', status);
      }
      // Azure DevOps answers a bad PAT with a 203 sign-in page instead of a 401.
      if (status === 401 || status === 203) {
        throw new CiError(service + ' rejected the credentials (HTTP ' + status + '). ' + authHint, status);
      }
      if (status === 403) throw new CiError(service + ' refused access (HTTP 403). The token lacks a permission for this call.', status);
      if (status === 404) throw new CiError(service + ' found nothing there (HTTP 404). Check the names and numbers, and that the token can see them.', status);
      if (status === 429) throw new CiError(service + ' rate limited the request (HTTP 429).' + retryAfter(response), status);
      if (status >= 500) throw new CiError(service + ' had a server error (HTTP ' + status + '). Try again later.', status);

      let text: string;
      let totalBytes: number;
      let cut = false;
      try {
        if (req.tail && status >= 200 && status < 300) {
          const tail = await readTail(response, LOG_KEEP_BYTES, service);
          text = tail.text;
          totalBytes = tail.total;
          cut = tail.cut;
        } else {
          text = await readCapped(response, MAX_RESPONSE_BYTES, service);
          totalBytes = Buffer.byteLength(text, 'utf8');
        }
      } catch (error) {
        if (error instanceof CiError) throw error;
        throw new CiError(controller.signal.aborted ? tooSlow : 'Could not read the ' + service + ' response.');
      }

      if (status < 200 || status >= 300) {
        const head = service + ' rejected the request (HTTP ' + status + ').';
        const messages = errorMessages(text);
        if (messages.length === 0) throw new CiError(head, status);
        throw new CiError(head + NL + asUntrustedData(service.toLowerCase() + ' error', capSize(redact(messages.join(NL)), 1000)), status);
      }
      return { status, headers: response.headers, text, totalBytes, cut };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    service,
    base,
    timeoutMs,
    inside,
    request,
    async json<T>(req: HttpRequest): Promise<T> {
      const reply = await request(req);
      if (!reply.text.trim()) return {} as T;
      try {
        return JSON.parse(reply.text) as T;
      } catch {
        throw new CiError(service + ' returned a response that is not JSON.');
      }
    },
  };
}

// ---------------------------------------------------------------- validation

export function printable(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 32 || (code >= 127 && code <= 159) ||
        code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

/** Printable, plus newlines and tabs: comments, descriptions, queries. */
export function multiline(value: string): boolean {
  for (const char of value) {
    if (char === NL || char === TAB || char === CR) continue;
    if (!printable(char)) return false;
  }
  return true;
}

const SEGMENT_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-';

/** One path segment of letters, digits, _ . - (plus `extra`), never "." or "..". */
export function safeSegment(value: string, extra = '', max = 100): boolean {
  if (value.length < 1 || value.length > max || value === '.' || value === '..') return false;
  for (const char of value) if (!SEGMENT_CHARS.includes(char) && !extra.includes(char)) return false;
  return true;
}

export const shortText = (max: number) => z.string().min(1).max(max).refine(printable);
export const positiveId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
export const lines = z.number().int().min(1).max(MAX_LOG_LINES).default(DEFAULT_LOG_LINES);

const HEX = '0123456789abcdefABCDEF';
export function isUuid(value: string): boolean {
  if (value.length !== 36) return false;
  for (let i = 0; i < 36; i++) {
    const dash = i === 8 || i === 13 || i === 18 || i === 23;
    if (dash ? value[i] !== '-' : !HEX.includes(value[i]!)) return false;
  }
  return true;
}

// ---------------------------------------------------------------- reply fields

/** A string field from a reply, cleaned of control codes and capped. */
export function str(value: unknown, max = 300): string | undefined {
  return typeof value === 'string' ? stripControls(value).slice(0, max) : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

// ---------------------------------------------------------------- logs

/** Drop terminal escapes and control characters from one line; tabs stay. */
export function stripControls(line: string): string {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (char === ESC) {
      const next = line[i + 1];
      if (next === '[') {
        // CSI: parameters, then one final byte from @ to ~.
        let j = i + 2;
        while (j < line.length && !(line.charCodeAt(j) >= 0x40 && line.charCodeAt(j) <= 0x7e)) j++;
        i = j;
      } else if (next === ']') {
        // OSC: up to BEL or ESC backslash.
        let j = i + 2;
        while (j < line.length && line[j] !== BEL && line[j] !== ESC) j++;
        if (line[j] === ESC) j++;
        i = j;
      } else {
        i++;
      }
      continue;
    }
    if (char === TAB) {
      out += char;
      continue;
    }
    const code = line.charCodeAt(i);
    if (code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029) continue;
    out += char;
  }
  return out;
}

/**
 * Split a log into clean lines. A carriage return inside a line is a terminal
 * overwrite (progress bars, GitLab's section markers), so only the text after
 * the last one is what a person saw.
 */
export function cleanLog(raw: string): string[] {
  const out: string[] = [];
  for (let line of raw.split(NL)) {
    if (line.endsWith(CR)) line = line.slice(0, -1);
    const lastCr = line.lastIndexOf(CR);
    if (lastCr >= 0) line = line.slice(lastCr + 1);
    out.push(stripControls(line));
  }
  if (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out;
}

export interface LogTail {
  log: string;
  shownLines: number;
  totalLines: number;
  /** False when only the end of the log was read, so totalLines is a floor. */
  totalKnown: boolean;
}

/**
 * The last `wanted` lines, at most `maxBytes` bytes. `cutFront` says the text
 * starts mid-log (its first line is partial and is dropped); `complete: false`
 * says earlier parts were never read.
 */
export function tailLog(
  raw: string,
  wanted: number,
  opts: { cutFront?: boolean; complete?: boolean; maxBytes?: number } = {},
): LogTail {
  const maxBytes = opts.maxBytes ?? LOG_RESULT_BYTES;
  const all = cleanLog(raw);
  if (opts.cutFront && all.length > 0) all.shift();
  let start = Math.max(0, all.length - wanted);
  let bytes = 0;
  for (let i = start; i < all.length; i++) bytes += Buffer.byteLength(all[i]!, 'utf8') + 1;
  while (all.length - start > 1 && bytes > maxBytes) {
    bytes -= Buffer.byteLength(all[start]!, 'utf8') + 1;
    start++;
  }
  const shown = all.slice(start);
  if (shown.length === 1 && bytes > maxBytes) {
    // One giant line: keep its end. A UTF-16 unit is at most 3 bytes.
    shown[0] = shown[0]!.slice(-Math.floor((maxBytes - 1) / 3));
  }
  return {
    log: shown.join(NL),
    shownLines: shown.length,
    totalLines: all.length,
    totalKnown: !opts.cutFront && opts.complete !== false,
  };
}

/** A fenced log result: a few facts, then the tail. */
export function logResult(label: string, facts: Record<string, string | number | boolean | undefined>, tail: LogTail): ToolResult {
  const head: string[] = [];
  for (const [key, value] of Object.entries(facts)) {
    if (value !== undefined) head.push(key + ': ' + (typeof value === 'string' ? stripControls(value).slice(0, 200) : String(value)));
  }
  head.push('lines: last ' + tail.shownLines + (tail.totalKnown
    ? ' of ' + tail.totalLines
    : ' (only the end of a longer log was read)'));
  head.push('---');
  return { content: [{ type: 'text', text: asUntrustedData(label, head.join(NL) + NL + tail.log) }] };
}

// ---------------------------------------------------------------- tools

type RegisterTool = (
  name: string,
  config: {
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  },
  handler: (args: never) => Promise<ToolResult>,
) => void;

export interface ToolSpec<S extends z.ZodObject> {
  title: string;
  description: string;
  schema: S;
  /** What the model sees for input that fails the schema. */
  invalid: string;
}

/**
 * Register tools with their declared risk: annotations from risk.ts, the risk
 * at the start of the description, input checked again inside the handler,
 * and only our own error messages relayed.
 */
export function toolDefiner(server: McpServer, service: string, risks: Readonly<Record<string, Risk>>) {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  return <S extends z.ZodObject>(name: string, spec: ToolSpec<S>, run: (args: z.output<S>) => Promise<ToolResult>): void => {
    const risk = risks[name];
    if (!risk) throw new Error('No risk declared for ' + name + '.');
    registerTool(
      name,
      {
        title: spec.title,
        description: riskLabel(risk) + spec.description + (risk === 'read' ? '' : ' Requires approval.'),
        inputSchema: spec.schema.shape,
        annotations: { ...riskAnnotations(risk) },
      },
      async (raw: never): Promise<ToolResult> => {
        const parsed = spec.schema.safeParse(raw ?? {});
        if (!parsed.success) return errorResult(spec.invalid);
        try {
          return await run(parsed.data);
        } catch (error) {
          return errorResult(error instanceof CiError ? error.message : 'The ' + service + ' request failed.');
        }
      },
    );
  };
}

/** Startup failures: only our own messages, which name variables, never values. */
export function startupMessage(error: unknown, service: string): string {
  return error instanceof CiError ? error.message : service + ' startup failed.';
}
