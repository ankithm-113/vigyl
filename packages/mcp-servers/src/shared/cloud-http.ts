/**
 * The JSON-over-HTTPS client and tool registration shared by the Month 12
 * vendor servers (Cloudflare, DigitalOcean, Hetzner, Sentry, New Relic and
 * Better Stack). It is the Datadog server's request path, made reusable:
 *
 * - one fixed vendor host per server; a path can never move a request off it
 * - the token goes in a header, never the URL, and redirects are not followed
 *   (a redirect would resend the token to wherever it points)
 * - a hard timeout and a byte cap on the body, enforced while streaming
 * - upstream error strings are fenced as untrusted data, capped and redacted
 * - every tool declares a risk, which becomes its MCP annotations
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { riskAnnotations, riskLabel } from './risk';
import type { Risk } from './risk';
import { asUntrustedData, capSize, errorResult } from './untrusted';

const NL = String.fromCharCode(10);

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** A failure whose message is ours and safe to show. */
export class VendorError extends Error {}

/** A configuration problem found at start; its message names variables, never values. */
export class ConfigError extends Error {}

export type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type Query = Record<string, string | number | boolean | undefined>;

export interface RequestOptions {
  query?: Query;
  body?: unknown;
}

export interface JsonApi {
  <T>(method: Method, path: string, options?: RequestOptions): Promise<T>;
  /** Replace every configured credential in a text with [redacted]. */
  redact(text: string): string;
  readonly vendor: string;
}

/**
 * Tests only. The vendor hosts are fixed in code; a test points them at a
 * local fake server through this constructor argument. No environment
 * variable or config field reaches it, so a user cannot redirect the token.
 */
export interface TestHooks {
  baseUrl?: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface JsonApiConfig {
  vendor: string;
  /** The fixed https base, for example https://api.cloudflare.com/client/v4. */
  base: string;
  /** Every variable the requests need; a missing one is named, its value never shown. */
  credentials: ReadonlyArray<{ name: string; value: string }>;
  headers: Record<string, string>;
  /** Appended to the HTTP 401 message, for example "Check HCLOUD_TOKEN." */
  authHint: string;
  hooks?: TestHooks;
}

function retryAfter(response: Response): string {
  const value = response.headers.get('retry-after')?.trim();
  if (!value || value.length > 10) return '';
  for (const char of value) if (char < '0' || char > '9') return '';
  return ' Retry after ' + Number(value) + ' seconds.';
}

/** Read the body with a hard byte cap, so a huge reply cannot exhaust memory before parsing. */
async function readCapped(response: Response, max: number, vendor: string): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new VendorError(vendor + ' response was too large.');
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
      throw new VendorError(vendor + ' response was too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Pull human-readable error strings out of the shapes these vendors use:
 * Cloudflare {errors:[{message}]}, DigitalOcean {message}, Hetzner
 * {error:{message}}, Sentry {detail}, GraphQL {errors:[{message}]} and
 * Better Stack {errors: "..." | {field: [...]}}.
 */
export function errorStrings(body: unknown): string[] {
  const out: string[] = [];
  const add = (value: unknown): void => {
    if (out.length >= 5) return;
    if (typeof value === 'string' && value.trim()) out.push(value.slice(0, 300));
    else if (Array.isArray(value)) for (const item of value) add(item);
    else if (value && typeof value === 'object') {
      const o = value as Record<string, unknown>;
      if (typeof o.message === 'string') add(o.message);
      else if (typeof o.detail === 'string') add(o.detail);
      else for (const inner of Object.values(o)) add(inner);
    }
  };
  if (!body || typeof body !== 'object') return out;
  const o = body as Record<string, unknown>;
  // Jira puts its sentences in errorMessages, next to a per-field errors object.
  for (const key of ['errorMessages', 'errors', 'error', 'message', 'detail']) if (key in o) add(o[key]);
  return out;
}

/** A rejection with the vendor's own words fenced as data, capped and redacted. */
export function rejection(api: JsonApi, head: string, body: unknown): VendorError {
  const messages = errorStrings(body);
  if (messages.length === 0) return new VendorError(head);
  return new VendorError(head + NL + asUntrustedData(api.vendor.toLowerCase() + ' error', capSize(api.redact(messages.join(NL)), 1000)));
}

export function createJsonApi(config: JsonApiConfig): JsonApi {
  const { vendor, authHint } = config;
  const hooks = config.hooks ?? {};
  const fetcher = hooks.fetcher ?? fetch;
  const timeoutMs = hooks.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxBytes = hooks.maxBytes ?? MAX_RESPONSE_BYTES;
  const baseUrl = new URL(hooks.baseUrl ?? config.base);
  const origin = baseUrl.origin;
  const basePath = baseUrl.pathname.endsWith('/') ? baseUrl.pathname.slice(0, -1) : baseUrl.pathname;
  const secrets = config.credentials.map((c) => c.value).filter((v) => v.length > 0);
  const slow = vendor + ' did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.';
  const outside = 'Refused a request outside the ' + vendor + ' API host.';

  const redact = (text: string): string => {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join('[redacted]');
    return out;
  };

  const call = async <T>(method: Method, path: string, options: RequestOptions = {}): Promise<T> => {
    for (const credential of config.credentials) {
      if (!credential.value) throw new VendorError(credential.name + ' is not set.');
    }
    if (!path.startsWith('/')) throw new VendorError(outside);
    const url = new URL(origin + basePath + path);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    // Never let a path or parameter move the request to another host or out of the API.
    if (url.origin !== origin || !url.pathname.startsWith(basePath + '/')) throw new VendorError(outside);

    const hasBody = options.body !== undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetcher(url.toString(), {
          method,
          headers: {
            Accept: 'application/json',
            ...config.headers,
            ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
          },
          body: hasBody ? JSON.stringify(options.body) : undefined,
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch {
        throw new VendorError(controller.signal.aborted ? slow : 'Could not reach the ' + vendor + ' API.');
      }

      const status = response.status;
      if (status === 0 || (status >= 300 && status < 400)) {
        await response.body?.cancel().catch(() => undefined);
        throw new VendorError(vendor + ' answered with a redirect (HTTP ' + status + '); not followed.');
      }
      if (status === 401) throw new VendorError(vendor + ' rejected the token (HTTP 401). ' + authHint);
      if (status === 403) throw new VendorError(vendor + ' refused access (HTTP 403). The token lacks a permission for this call.');
      if (status === 429) throw new VendorError(vendor + ' rate limited the request (HTTP 429).' + retryAfter(response));
      if (status >= 500) throw new VendorError(vendor + ' had a server error (HTTP ' + status + '). Try again later.');

      let text: string;
      try {
        text = await readCapped(response, maxBytes, vendor);
      } catch (error) {
        if (error instanceof VendorError) throw error;
        throw new VendorError(controller.signal.aborted ? slow : 'Could not read the ' + vendor + ' response.');
      }

      if (status < 200 || status >= 300) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch { /* not JSON */ }
        throw rejection(api, vendor + ' rejected the request (HTTP ' + status + ').', parsed);
      }

      if (!text) return {} as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new VendorError(vendor + ' returned a response that is not JSON.');
      }
    } finally {
      clearTimeout(timer);
    }
  };

  const api = Object.assign(call, { redact, vendor }) as JsonApi;
  return api;
}

/** POST a GraphQL query (variables, never string-built values) and fail on any GraphQL error. */
export async function graphql<T>(api: JsonApi, path: string, query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await api<{ data?: T | null; errors?: unknown }>('POST', path, { body: { query, variables } });
  if (Array.isArray(res.errors) && res.errors.length > 0) {
    throw rejection(api, api.vendor + ' rejected the query.', { errors: res.errors });
  }
  if (!res.data) throw new VendorError(api.vendor + ' returned no data.');
  return res.data;
}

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
  /** Shown when the arguments fail validation; nothing is sent. */
  invalid: string;
}

export type DefineTool = <S extends z.ZodObject>(
  name: string,
  spec: ToolSpec<S>,
  run: (args: z.infer<S>) => Promise<ToolResult>,
) => void;

/**
 * Register tools with their declared risk: the description starts with the
 * risk label, the annotations come from riskAnnotations, the arguments are
 * validated before anything is sent, and only our own messages reach the model.
 */
export function toolRegistrar(server: McpServer, vendor: string, risks: Readonly<Record<string, Risk>>): DefineTool {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  return (name, spec, run) => {
    const risk = risks[name];
    if (!risk) throw new Error('No risk declared for ' + name);
    registerTool(
      name,
      {
        title: spec.title,
        description: riskLabel(risk) + spec.description,
        inputSchema: spec.schema.shape,
        annotations: { ...riskAnnotations(risk) },
      },
      async (raw: never): Promise<ToolResult> => {
        const parsed = spec.schema.safeParse(raw ?? {});
        if (!parsed.success) return errorResult(spec.invalid);
        try {
          return await run(parsed.data);
        } catch (error) {
          return errorResult(error instanceof VendorError ? error.message : 'The ' + vendor + ' request failed.');
        }
      },
    );
  };
}

/** Start a server on stdio. Only ConfigError messages are printed; they name variables, never values. */
export function runMain(name: string, version: string, register: (server: McpServer) => void): void {
  const main = async (): Promise<void> => {
    const server = new McpServer({ name, version });
    register(server);
    await server.connect(new StdioServerTransport());
    process.stderr.write(name + ' ready' + NL);
  };
  main().catch((error: unknown) => {
    const message = error instanceof ConfigError ? error.message : 'startup failed.';
    process.stderr.write(name + ' failed to start: ' + message + NL);
    process.exit(1);
  });
}

/** No control characters, line separators or lone surrogates. */
export function printable(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 32 || (code >= 127 && code <= 159) ||
        code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

export function str(value: unknown, max = 500): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function bool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function strings(value: unknown, maxItems = 20, maxLength = 100): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string').slice(0, maxItems).map((v) => v.slice(0, maxLength))
    : [];
}

/** A positive integer id, as droplets and Hetzner servers use. */
export const positiveId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/** A printable string of bounded length. */
export function text(min: number, max: number) {
  return z.string().min(min).max(max).refine(printable);
}
