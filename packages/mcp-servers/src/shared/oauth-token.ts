/**
 * OAuth access tokens for the cloud servers (GCP, Azure).
 *
 * A token is fetched from a fixed endpoint with a form POST, cached until 60
 * seconds before it expires, and shared by concurrent calls so a burst of
 * tool calls makes one token request. Redirects are never followed (they
 * would resend the credential), the reply is capped and timed out, and the
 * only upstream text relayed is the OAuth `error` code when it is a plain
 * word: descriptions can echo identifiers and are left out.
 */
import { ServiceError, createJsonClient, type Method, type Query } from './http-json';

export const TOKEN_TIMEOUT_MS = 15_000;
export const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
/** Refresh this long before the token's stated expiry. */
export const TOKEN_REFRESH_MARGIN_MS = 60_000;

export interface AccessToken {
  token: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

export interface TokenRequest {
  /** Shown in messages, e.g. "Google". */
  service: string;
  url: string;
  form: Record<string, string>;
  /** What to check when the endpoint refuses the credentials. */
  authHint: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

/** An OAuth error code is relayed only when it is a short lowercase word with underscores. */
function oauthCode(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: unknown } | null;
    const code = parsed && typeof parsed === 'object' ? parsed.error : undefined;
    if (typeof code !== 'string' || code.length < 1 || code.length > 40) return '';
    for (const char of code) if (!((char >= 'a' && char <= 'z') || char === '_')) return '';
    return code;
  } catch {
    return '';
  }
}

/** True when every character is printable ASCII, as a bearer token must be. */
function tokenShaped(value: string): boolean {
  if (value.length < 1 || value.length > 16_384) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 32 || code >= 127) return false;
  }
  return true;
}

export async function requestToken(request: TokenRequest): Promise<AccessToken> {
  const fetcher = request.fetcher ?? fetch;
  const timeoutMs = request.timeoutMs ?? TOKEN_TIMEOUT_MS;
  const now = request.now ?? Date.now;
  const { service } = request;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const late = (): string => service + ' sign-in did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.';
  try {
    let response: Response;
    try {
      response = await fetcher(request.url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(request.form).toString(),
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch {
      throw new ServiceError(controller.signal.aborted ? late() : 'Could not reach the ' + service + ' sign-in endpoint.');
    }
    const status = response.status;
    if (status === 0 || (status >= 300 && status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      throw new ServiceError(service + ' sign-in answered with a redirect (HTTP ' + status + '); not followed.');
    }
    if (status === 429) throw new ServiceError(service + ' sign-in rate limited the request (HTTP 429).');
    if (status >= 500) throw new ServiceError(service + ' sign-in had a server error (HTTP ' + status + '). Try again later.');

    let text = '';
    try {
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_TOKEN_RESPONSE_BYTES) throw new ServiceError(service + ' sign-in response was too large.');
      if (response.body) {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_TOKEN_RESPONSE_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new ServiceError(service + ' sign-in response was too large.');
          }
          chunks.push(value);
        }
        text = Buffer.concat(chunks).toString('utf8');
      }
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(controller.signal.aborted ? late() : 'Could not read the ' + service + ' sign-in response.');
    }

    if (status < 200 || status >= 300) {
      const code = oauthCode(text);
      throw new ServiceError(service + ' refused the sign-in (HTTP ' + status + (code ? ': ' + code : '') + '). Check ' + request.authHint + '.');
    }
    let parsed: { access_token?: unknown; expires_in?: unknown; token_type?: unknown };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      throw new ServiceError(service + ' sign-in returned a response that is not JSON.');
    }
    const token = parsed?.access_token;
    if (typeof token !== 'string' || !tokenShaped(token)) throw new ServiceError(service + ' sign-in returned no usable access token.');
    if (parsed.token_type !== undefined && String(parsed.token_type).toLowerCase() !== 'bearer') {
      throw new ServiceError(service + ' sign-in returned a token that is not a bearer token.');
    }
    // expires_in is seconds; Azure sends it as a string. Out-of-range values fall back to an hour.
    const seconds = Number(parsed.expires_in);
    const lifetime = Number.isFinite(seconds) && seconds > 0 && seconds <= 86_400 ? seconds : 3600;
    return { token, expiresAt: now() + lifetime * 1000 };
  } finally {
    clearTimeout(timer);
  }
}

/** Caches one access token and shares an in-flight request between concurrent callers. */
export class TokenCache {
  private current: AccessToken | undefined;
  private pending: Promise<string> | undefined;

  constructor(
    private readonly fetchToken: () => Promise<AccessToken>,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<string> {
    if (this.current && this.now() < this.current.expiresAt - TOKEN_REFRESH_MARGIN_MS) return this.current.token;
    if (!this.pending) {
      this.pending = this.fetchToken()
        .then((fresh) => {
          this.current = fresh;
          return fresh.token;
        })
        .finally(() => {
          this.pending = undefined;
        });
    }
    return this.pending;
  }

  /** Drop the cached token (after an HTTP 401) so the next call signs in again. */
  invalidate(): void {
    this.current = undefined;
  }

  /** The cached token, for redaction only. */
  peek(): string {
    return this.current?.token ?? '';
  }
}

export interface BearerApiOptions<H extends string> {
  service: string;
  /** Base URL per host key: fixed in production, pointed at fakes only by tests. */
  bases: Readonly<Record<H, string>>;
  /** A configuration problem every tool reports before sending anything, or ''. */
  configError: string;
  cache: TokenCache;
  /** Configured secrets to redact from relayed text (the token is added per call). */
  secrets: string[];
  authHint: string;
  forbiddenHint: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

export type HostApi<H extends string> = <T>(host: H, method: Method, path: string, query?: Query, body?: object) => Promise<T>;

/** JSON calls to fixed cloud hosts with a cached bearer token; a 401 drops the token so the next call signs in again. */
export function createBearerApi<H extends string>(options: BearerApiOptions<H>): HostApi<H> {
  return async <T>(host: H, method: Method, path: string, query?: Query, body?: object): Promise<T> => {
    if (options.configError) throw new ServiceError(options.configError);
    const token = await options.cache.get();
    const client = createJsonClient({
      service: options.service,
      base: options.bases[host],
      missingBase: options.service + ' endpoint is not configured.',
      headers: { Authorization: 'Bearer ' + token },
      secrets: [token, ...options.secrets],
      authHint: options.authHint,
      forbiddenHint: options.forbiddenHint,
      fetcher: options.fetcher,
      timeoutMs: options.timeoutMs,
    });
    try {
      return await client<T>(method, path, query, body);
    } catch (error) {
      if (error instanceof ServiceError && error.message.includes('(HTTP 401)')) options.cache.invalidate();
      throw error;
    }
  };
}
