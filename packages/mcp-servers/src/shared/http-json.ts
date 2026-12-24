/**
 * A small JSON-over-HTTP client for self-hosted services (Prometheus, Grafana).
 *
 * Unlike Datadog, these live at a URL the operator chooses, so the URL itself
 * is the thing to check: https always, plain http only to the loopback address
 * (127.0.0.1 or [::1]), no credentials or query in the URL, no redirects, a
 * timeout, a byte cap and redaction of the configured secrets from any
 * upstream text that is relayed.
 */
import { asUntrustedData, capSize } from './untrusted';

const NL = String.fromCharCode(10);

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Thrown for anything the tool should report as its own error text. */
export class ServiceError extends Error {}

/** Loopback hosts allowed over plain http. `localhost` is not: it can resolve elsewhere. */
const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', '[::1]'];

/**
 * Check a configured base URL and return it without a trailing slash.
 * Throws an Error whose message starts with the variable name (safe to print:
 * it never contains the value).
 */
export function parseServiceUrl(variable: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(variable + ' is not a valid URL.');
  }
  if (url.username || url.password) {
    throw new Error(variable + ' must not contain a user name or password; use the credential variables.');
  }
  if (url.search || url.hash) throw new Error(variable + ' must not contain a query or fragment.');
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.includes(url.hostname)) {
      throw new Error(variable + ' must use https (plain http is allowed only for 127.0.0.1 and [::1]).');
    }
  } else if (url.protocol !== 'https:') {
    throw new Error(variable + ' must use https (plain http is allowed only for 127.0.0.1 and [::1]).');
  }
  let path = url.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  return url.origin + path;
}

/** PUT, DELETE and HEAD are for servers made by `vigyl mcp generate` (Month 16). */
export type Method = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type Query = Record<string, string | number | boolean | undefined>;
export type JsonApi = <T>(method: Method, path: string, query?: Query, body?: object) => Promise<T>;

export interface JsonClientOptions {
  /** Shown in messages, e.g. "Prometheus". */
  service: string;
  /** From parseServiceUrl, or '' when the URL variable is unset. */
  base: string;
  /** Message used when base is '' (names the variable). */
  missingBase: string;
  /** A configuration problem found at start that each tool should report, or ''. */
  configError?: string;
  headers: Record<string, string>;
  /** Values that must never appear in relayed text. */
  secrets: string[];
  /** What to check on HTTP 401, e.g. "GRAFANA_TOKEN". */
  authHint: string;
  /** Extra sentence for HTTP 403. */
  forbiddenHint: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

function retryAfter(response: Response): string {
  const value = response.headers.get('retry-after')?.trim();
  if (!value || value.length > 10) return '';
  for (const char of value) if (char < '0' || char > '9') return '';
  return ' Retry after ' + Number(value) + ' seconds.';
}

async function readCapped(response: Response, max: number, service: string): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new ServiceError(service + ' response was too large.');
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
      throw new ServiceError(service + ' response was too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The explanation strings from an error body: JSON error/message/errors, or plain text (Loki). */
function errorStrings(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    if (parsed && typeof parsed === 'object') {
      const out: string[] = [];
      for (const key of ['error', 'message']) {
        if (typeof parsed[key] === 'string') out.push(parsed[key] as string);
      }
      // Google and Azure nest it: { error: { code, message } }.
      const nested = parsed.error as Record<string, unknown> | null | undefined;
      if (nested && typeof nested === 'object' && typeof nested.message === 'string') out.push(nested.message);
      if (Array.isArray(parsed.errors)) {
        for (const e of parsed.errors.slice(0, 5)) if (typeof e === 'string') out.push(e);
      }
      return out;
    }
    return [];
  } catch {
    const trimmed = text.trim();
    return trimmed && !trimmed.startsWith('<') ? [trimmed.slice(0, 1000)] : [];
  }
}

export function createJsonClient(options: JsonClientOptions): JsonApi {
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const { service, base } = options;
  const secrets = options.secrets.filter((s) => s.length > 0);

  const redact = (text: string): string => {
    let out = text;
    for (const secret of secrets) out = out.split(secret).join('[redacted]');
    return out;
  };

  return async <T>(method: Method, path: string, query: Query = {}, body?: object): Promise<T> => {
    if (!base) throw new ServiceError(options.missingBase);
    if (options.configError) throw new ServiceError(options.configError);

    const baseUrl = new URL(base);
    const url = new URL(base + path);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    // Never let a path or parameter move the request to another host or out of the base path.
    const basePath = baseUrl.pathname === '/' ? '' : baseUrl.pathname;
    if (url.origin !== baseUrl.origin || !url.pathname.startsWith(basePath + '/')) {
      throw new ServiceError('Refused a request outside the configured ' + service + ' URL.');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const late = (): string => service + ' did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.';
    try {
      let response: Response;
      try {
        response = await fetcher(url.toString(), {
          method,
          headers: {
            Accept: 'application/json',
            ...options.headers,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          // A redirect would resend the credentials to wherever it points.
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch {
        throw new ServiceError(controller.signal.aborted ? late() : 'Could not reach ' + service + '.');
      }

      const status = response.status;
      if (status === 0 || (status >= 300 && status < 400)) {
        await response.body?.cancel().catch(() => undefined);
        throw new ServiceError(service + ' answered with a redirect (HTTP ' + status + '); not followed. Check the URL.');
      }
      if (status === 401) throw new ServiceError(service + ' rejected the credentials (HTTP 401). Check ' + options.authHint + '.');
      if (status === 403) throw new ServiceError(service + ' refused access (HTTP 403). ' + options.forbiddenHint);
      if (status === 429) throw new ServiceError(service + ' rate limited the request (HTTP 429).' + retryAfter(response));
      if (status >= 500) throw new ServiceError(service + ' had a server error (HTTP ' + status + '). Try again later.');

      let text: string;
      try {
        text = await readCapped(response, maxBytes, service);
      } catch (error) {
        if (error instanceof ServiceError) throw error;
        throw new ServiceError(controller.signal.aborted ? late() : 'Could not read the ' + service + ' response.');
      }

      if (status < 200 || status >= 300) {
        // 4xx bodies explain a bad query; relay only their error strings, fenced, capped and redacted.
        const messages = errorStrings(text);
        const head = service + ' rejected the request (HTTP ' + status + ').';
        if (messages.length === 0) throw new ServiceError(head);
        throw new ServiceError(head + NL + asUntrustedData(service.toLowerCase() + ' error', capSize(redact(messages.join(NL)), 1000)));
      }

      if (!text) return {} as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new ServiceError(service + ' returned a response that is not JSON.');
      }
    } finally {
      clearTimeout(timer);
    }
  };
}

/** True when the text has no control, line-separator or lone-surrogate characters. */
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

/** A label set, trimmed to a bounded size. */
export function labelSet(value: unknown, maxLabels = 30, max = 200): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, v] of Object.entries(value as Record<string, unknown>).slice(0, maxLabels)) {
    if (typeof v === 'string') out[key.slice(0, max)] = v.slice(0, max);
  }
  return out;
}

/** Basic auth header value from a user name and password. */
export function basicAuth(user: string, password: string): string {
  return 'Basic ' + Buffer.from(user + ':' + password, 'utf8').toString('base64');
}
