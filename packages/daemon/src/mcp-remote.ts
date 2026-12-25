/**
 * Remote MCP servers over Streamable HTTP, with OAuth 2.1 (part 3, feature 124).
 *
 * The SDK does the protocol work: `StreamableHTTPClientTransport`, and
 * `auth()` for RFC 9728 resource metadata, RFC 8414 / OpenID discovery,
 * Client ID Metadata Documents or dynamic registration, PKCE (S256), the
 * RFC 8707 `resource` parameter, refresh, and a retry on 403
 * `insufficient_scope`. What Vigyl adds:
 *
 *   - https only. Plain http is accepted for a loopback host and nowhere
 *     else, and a URL with a user name, password or fragment is refused.
 *   - tokens, the PKCE verifier and the client registration live in one
 *     0600 file per server under .vigyl/mcp-oauth, are never logged, and are
 *     scrubbed from any error text that could reach a log or a chat.
 *   - the authorization response's `iss` is checked against the issuer the
 *     metadata named (RFC 9207, a MUST in 2026-07-28) and `state` against the
 *     value sent, before the code is redeemed.
 *   - incremental consent: a tool that needs more than was granted gets a 403
 *     naming the scopes; they are recorded and requested at the next
 *     `vigyl mcp login`, together with every scope already granted (the
 *     spec's step-up union), so consent grows only as tools need it. The SDK
 *     on its own answers that 403 with a refresh, which cannot widen a grant.
 *   - the daemon never opens a browser: a server that needs sign-in fails to
 *     connect with the command to run.
 *
 * A remote server is somebody else's computer, so its tools are treated as a
 * plugin's are (mcp-guy.ts): a readOnlyHint is a claim, and only the
 * operator's trust_tools makes a tool read-only; every result is fenced.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import type { McpClientLike, McpServerConfig } from './mcp-guy';
import { explainVersionRefusal, watchProtocolVersion, type ProtocolInfo } from './mcp-compat';

export const MCP_OAUTH_DIRNAME = 'mcp-oauth';
export const DEFAULT_OAUTH_REDIRECT_PORT = 8477;
/** How long `vigyl mcp login` waits for the browser to come back. */
export const LOGIN_TIMEOUT_MS = 5 * 60_000;

/** The `oauth` block of a remote server entry. */
export interface RemoteOAuthConfig {
  /** A client id registered with the authorization server in advance. */
  client_id?: string;
  /** An https URL serving Vigyl's client metadata document (CIMD), if you host one. */
  client_metadata_url?: string;
  /** Scopes asked for at the first sign-in. Leave empty to use what the server names. */
  scopes?: readonly string[];
  /** The loopback port the browser returns to. */
  redirect_port?: number;
}

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true;
  const parts = host.split('.');
  if (parts.length !== 4 || parts[0] !== '127') return false;
  return parts.every((part) => part !== '' && part.length <= 3 && [...part].every((ch) => ch >= '0' && ch <= '9') && Number(part) <= 255);
}

export type RemoteUrlCheck = { ok: true; url: URL } | { ok: false; error: string };

/** https anywhere, http only on this machine; no credentials or fragment in the URL. */
export function checkRemoteUrl(raw: string | undefined): RemoteUrlCheck {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, error: 'a remote server needs a url' };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'the url is not a valid URL' };
  }
  if (url.username !== '' || url.password !== '') return { ok: false, error: 'the url must not contain a user name or password' };
  if (url.hash !== '') return { ok: false, error: 'the url must not contain a fragment (#)' };
  if (url.protocol === 'https:') return { ok: true, url };
  if (url.protocol === 'http:' && isLoopbackHostname(url.hostname)) return { ok: true, url };
  if (url.protocol === 'http:') return { ok: false, error: 'a remote server must use https (plain http is allowed only for 127.0.0.1, ::1 or localhost)' };
  return { ok: false, error: 'a remote server must use https' };
}

// ---------------------------------------------------------------------------
// The token file
// ---------------------------------------------------------------------------

/** What is kept per server. Shapes are the SDK's; Vigyl never reads the token values. */
export interface OAuthFileState {
  clientInformation?: Record<string, unknown>;
  tokens?: Record<string, unknown> & { access_token?: string; refresh_token?: string; scope?: string };
  codeVerifier?: string;
  state?: string;
  discovery?: Record<string, unknown>;
  /** Scopes granted so far, from token responses. */
  grantedScopes?: string[];
  /** Scopes a tool asked for (403 insufficient_scope) that the next sign-in requests. */
  pendingScopes?: string[];
}

/** A file name for a server: its name with anything unusual spelt as _hex. Never a path. */
export function oauthFileName(server: string): string {
  let out = '';
  for (const ch of server) {
    const c = ch.charCodeAt(0);
    const plain = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45;
    out += plain ? ch : '_' + c.toString(16).padStart(2, '0');
  }
  return (out === '' ? '_' : out) + '.json';
}

export function oauthFilePath(stateDir: string, server: string): string {
  return path.join(stateDir, MCP_OAUTH_DIRNAME, oauthFileName(server));
}

export class OAuthFileStore {
  constructor(readonly file: string) {}

  read(): OAuthFileState {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as OAuthFileState) : {};
    } catch {
      return {};
    }
  }

  update(change: (state: OAuthFileState) => OAuthFileState): void {
    const next = change(this.read());
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = this.file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
      // The mode above is subject to the umask and ignored for an existing path.
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, this.file);
    } catch (err) {
      fs.rmSync(temporary, { force: true });
      throw err;
    }
  }

  /** The secret values in the file, to scrub from error text. */
  secrets(): string[] {
    const state = this.read();
    const values = [state.tokens?.access_token, state.tokens?.refresh_token, state.codeVerifier, state.state, state.clientInformation?.['client_secret']];
    return values.filter((v): v is string => typeof v === 'string' && v.length >= 6);
  }
}

export function splitScopes(text: unknown): string[] {
  if (typeof text !== 'string') return [];
  return text.split(' ').map((s) => s.trim()).filter((s) => s !== '');
}

export function unionScopes(...lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const out: string[] = [];
  for (const list of lists) for (const scope of list ?? []) if (!out.includes(scope)) out.push(scope);
  return out;
}

/** Remove every known secret from a line of text. */
export function scrubText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 6) out = out.split(secret).join('[redacted]');
  return out;
}

// ---------------------------------------------------------------------------
// The SDK's OAuthClientProvider
// ---------------------------------------------------------------------------

export interface VigylOAuthProviderOptions {
  server: string;
  store: OAuthFileStore;
  oauth: RemoteOAuthConfig;
  /** Called with the authorization URL; the daemon only records that sign-in is needed. */
  onAuthorizationUrl?: (url: URL) => void;
  /** During `vigyl mcp login`: ignore stored tokens so a new grant is made rather than a refresh. */
  forceAuthorization?: boolean;
  /** Extra scopes this sign-in asks for (step-up). */
  extraScopes?: readonly string[];
}

/**
 * The provider the SDK calls. Typed structurally (the SDK is an optional
 * dependency), and deliberately silent: nothing here logs.
 */
export class VigylOAuthProvider {
  constructor(private readonly options: VigylOAuthProviderOptions) {}

  get redirectUrl(): string {
    return 'http://127.0.0.1:' + (this.options.oauth.redirect_port ?? DEFAULT_OAUTH_REDIRECT_PORT) + '/callback';
  }

  get clientMetadataUrl(): string | undefined {
    const url = this.options.oauth.client_metadata_url;
    return typeof url === 'string' && url.startsWith('https://') ? url : undefined;
  }

  /** The scopes this sign-in asks for: configured, already granted, pending, and extra. */
  requestedScopes(): string[] {
    const state = this.options.store.read();
    return unionScopes(this.options.oauth.scopes, state.grantedScopes, state.pendingScopes, this.options.extraScopes);
  }

  get clientMetadata(): Record<string, unknown> {
    const scopes = this.requestedScopes();
    return {
      client_name: 'Vigyl',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      // A public client: PKCE is the proof, there is no secret to keep.
      token_endpoint_auth_method: 'none',
      ...(scopes.length > 0 ? { scope: scopes.join(' ') } : {}),
    };
  }

  state(): string {
    const value = randomBytes(16).toString('base64url');
    this.options.store.update((s) => ({ ...s, state: value }));
    return value;
  }

  clientInformation(): Record<string, unknown> | undefined {
    if (typeof this.options.oauth.client_id === 'string' && this.options.oauth.client_id !== '') {
      return { client_id: this.options.oauth.client_id };
    }
    return this.options.store.read().clientInformation;
  }

  saveClientInformation(info: Record<string, unknown>): void {
    this.options.store.update((s) => ({ ...s, clientInformation: info }));
  }

  tokens(): Record<string, unknown> | undefined {
    if (this.options.forceAuthorization === true) return undefined;
    return this.options.store.read().tokens;
  }

  saveTokens(tokens: Record<string, unknown>): void {
    const granted = splitScopes(tokens['scope']);
    this.options.store.update((s) => {
      const grantedScopes = unionScopes(s.grantedScopes, granted);
      // Whatever was waiting for consent and is now granted no longer waits.
      const pendingScopes = (s.pendingScopes ?? []).filter((scope) => !grantedScopes.includes(scope));
      const next: OAuthFileState = { ...s, tokens: tokens as OAuthFileState['tokens'], grantedScopes };
      if (pendingScopes.length > 0) next.pendingScopes = pendingScopes;
      else delete next.pendingScopes;
      delete next.codeVerifier;
      return next;
    });
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    // Step-up keeps what was granted before (2026-07-28, Step-Up Authorization Flow).
    const scopes = unionScopes(splitScopes(authorizationUrl.searchParams.get('scope')), this.requestedScopes());
    if (scopes.length > 0) authorizationUrl.searchParams.set('scope', scopes.join(' '));
    this.options.onAuthorizationUrl?.(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.options.store.update((s) => ({ ...s, codeVerifier }));
  }

  codeVerifier(): string {
    const verifier = this.options.store.read().codeVerifier;
    if (typeof verifier !== 'string' || verifier === '') throw new Error('No sign-in is in progress for ' + this.options.server + '.');
    return verifier;
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    this.options.store.update((s) => {
      const next = { ...s };
      if (scope === 'all' || scope === 'client') delete next.clientInformation;
      if (scope === 'all' || scope === 'tokens') delete next.tokens;
      if (scope === 'all' || scope === 'verifier') delete next.codeVerifier;
      if (scope === 'all' || scope === 'discovery') delete next.discovery;
      return next;
    });
  }

  discoveryState(): Record<string, unknown> | undefined {
    return this.options.store.read().discovery;
  }

  saveDiscoveryState(state: Record<string, unknown>): void {
    this.options.store.update((s) => ({ ...s, discovery: state }));
  }
}

// ---------------------------------------------------------------------------
// Insufficient scope: what a tool asked for
// ---------------------------------------------------------------------------

/** A WWW-Authenticate parameter's value (quoted or token form). */
export function wwwAuthenticateParam(header: string, name: string): string | undefined {
  const lower = header.toLowerCase();
  let from = 0;
  for (;;) {
    const at = lower.indexOf(name.toLowerCase() + '=', from);
    if (at < 0) return undefined;
    const before = at === 0 ? ' ' : header.charAt(at - 1);
    from = at + name.length + 1;
    if (before !== ' ' && before !== ',') continue;
    if (header.charAt(from) === '"') {
      const end = header.indexOf('"', from + 1);
      return end < 0 ? undefined : header.slice(from + 1, end);
    }
    let end = from;
    while (end < header.length && header.charAt(end) !== ',' && header.charAt(end) !== ' ') end += 1;
    return header.slice(from, end);
  }
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * A fetch that notes the scopes a 403 `insufficient_scope` names, so the next
 * sign-in can ask for them. It reads only the response header; the request,
 * with its bearer token, passes through untouched and is never logged.
 */
export function scopeRecordingFetch(store: OAuthFileStore, base: FetchLike = fetch): FetchLike {
  return async (input, init) => {
    const response = await base(input, init);
    if (response.status === 403) {
      const header = response.headers.get('www-authenticate') ?? '';
      if (wwwAuthenticateParam(header, 'error') === 'insufficient_scope') {
        const needed = splitScopes(wwwAuthenticateParam(header, 'scope'));
        if (needed.length > 0) {
          store.update((s) => {
            const pending = unionScopes(s.pendingScopes, needed).filter((scope) => !(s.grantedScopes ?? []).includes(scope));
            return pending.length > 0 ? { ...s, pendingScopes: pending } : s;
          });
        }
      }
    }
    return response;
  };
}

// ---------------------------------------------------------------------------
// Connecting
// ---------------------------------------------------------------------------

export interface RemoteFactoryContext {
  stateDir: string;
  fetch?: FetchLike;
  onProtocol?: (info: ProtocolInfo) => void;
}

/** The Error the hub reports for a remote server, secrets removed. */
export function remoteError(config: Pick<McpServerConfig, 'name'>, error: unknown, store: OAuthFileStore | undefined): Error {
  const secrets = store?.secrets() ?? [];
  const name = (error as { name?: unknown })?.name;
  const pending = store?.read().pendingScopes ?? [];
  const text = error instanceof Error ? error.message : String(error);
  if (pending.length > 0 && (name === 'UnauthorizedError' || text.includes('403'))) {
    return new Error(config.name + ' needs more access (' + pending.join(' ') + '): run "vigyl mcp login ' + config.name + '" to grant it.');
  }
  if (name === 'UnauthorizedError') return new Error(config.name + ' needs you to sign in: run "vigyl mcp login ' + config.name + '".');
  const explained = explainVersionRefusal(error);
  const message = explained ?? text;
  return new Error(scrubText(message, secrets));
}

/** Connect to a remote server. Called by the hub's default factory when the entry has a url. */
export async function remoteClientFactory(config: McpServerConfig, context: RemoteFactoryContext): Promise<McpClientLike> {
  const checked = checkRemoteUrl(config.url);
  if (!checked.ok) throw new Error(config.name + ': ' + checked.error);
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js') as {
    Client: new (info: { name: string; version: string }, options: { capabilities: object }) => McpClientLike & {
      connect(transport: unknown): Promise<void>;
    };
  };
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js') as {
    StreamableHTTPClientTransport: new (url: URL, options: Record<string, unknown>) => {
      setProtocolVersion?(version: string): void;
    };
  };
  /* eslint-enable @typescript-eslint/no-var-requires */

  const store = config.oauth === undefined ? undefined : new OAuthFileStore(oauthFilePath(context.stateDir, config.name));
  const baseFetch: FetchLike = context.fetch ?? fetch;
  const provider =
    store === undefined || config.oauth === undefined
      ? undefined
      : new VigylOAuthProvider({ server: config.name, store, oauth: config.oauth });
  const transport = new StreamableHTTPClientTransport(checked.url, {
    ...(provider === undefined ? {} : { authProvider: provider }),
    fetch: store === undefined ? baseFetch : scopeRecordingFetch(store, baseFetch),
    // A redirect to another origin (and so possibly to plain http) is not followed.
    redirectPolicy: 'same-origin',
  });
  watchProtocolVersion(transport, 'streamable-http', context.onProtocol);

  const client = new Client({ name: 'vigyl-daemon', version: '1.6.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close().catch(() => undefined);
    throw remoteError(config, error, store);
  }
  return {
    listTools: () => client.listTools(),
    callTool: async (request, resultSchema, options) => {
      try {
        return await client.callTool(request, resultSchema, options);
      } catch (error) {
        throw remoteError(config, error, store);
      }
    },
    close: () => client.close(),
    ...(client.readResource === undefined ? {} : { readResource: (request: { uri: string }) => client.readResource!(request) }),
  };
}

// ---------------------------------------------------------------------------
// vigyl mcp login
// ---------------------------------------------------------------------------

export interface LoginOptions {
  stateDir: string;
  /** Shown or opened for the person: the authorization URL. */
  open: (url: string) => void;
  /** More scopes to ask for now, besides the ones recorded. */
  scopes?: readonly string[];
  timeoutMs?: number;
  fetch?: FetchLike;
}

export type LoginOutcome = { ok: true; scopes: string[] } | { ok: false; error: string };

interface CallbackResult {
  code?: string;
  state?: string;
  iss?: string;
  error?: string;
}

/**
 * RFC 9207 as 2026-07-28 tabulates it: compare a present `iss` with the
 * recorded issuer exactly; when the server advertises the parameter, its
 * absence is a rejection.
 */
export function checkIssuer(metadata: Record<string, unknown> | undefined, iss: string | undefined): string | undefined {
  const issuer = typeof metadata?.['issuer'] === 'string' ? (metadata['issuer'] as string) : undefined;
  const advertised = metadata?.['authorization_response_iss_parameter_supported'] === true;
  if (iss !== undefined) {
    if (issuer === undefined || iss !== issuer) return 'the authorization response came from a different issuer than the one discovered';
    return undefined;
  }
  return advertised ? 'the authorization server promised an iss parameter and the response had none' : undefined;
}

function waitForCallback(port: number, timeoutMs: number): { ready: Promise<void>; result: Promise<CallbackResult>; close: () => void } {
  let resolveResult: (value: CallbackResult) => void = () => undefined;
  const result = new Promise<CallbackResult>((resolve) => {
    resolveResult = resolve;
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    const p = url.searchParams;
    const out: CallbackResult = {};
    for (const key of ['code', 'state', 'iss', 'error'] as const) {
      const value = p.get(key);
      if (value !== null) out[key] = value;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(out.code !== undefined ? 'Vigyl received the sign-in. You can close this tab.' : 'Sign-in did not complete. You can close this tab.');
    resolveResult(out);
  });
  // Not unref'd: the login awaits this deadline, and it is always cleared.
  const timer = setTimeout(() => resolveResult({ error: 'timeout' }), timeoutMs);
  const ready = new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    ready,
    result,
    close: () => {
      clearTimeout(timer);
      server.close();
    },
  };
}

/** Sign in to a remote server in the browser and store its tokens. */
export async function loginRemoteServer(config: McpServerConfig, options: LoginOptions): Promise<LoginOutcome> {
  const checked = checkRemoteUrl(config.url);
  if (!checked.ok) return { ok: false, error: checked.error };
  if (config.oauth === undefined) return { ok: false, error: config.name + ' has no oauth block: it does not sign in' };
  /* eslint-disable @typescript-eslint/no-var-requires */
  const { auth } = require('@modelcontextprotocol/sdk/client/auth.js') as {
    auth(provider: unknown, options: { serverUrl: URL; authorizationCode?: string; scope?: string; fetchFn?: FetchLike }): Promise<'AUTHORIZED' | 'REDIRECT'>;
  };
  /* eslint-enable @typescript-eslint/no-var-requires */
  const store = new OAuthFileStore(oauthFilePath(options.stateDir, config.name));
  let authorizationUrl: URL | undefined;
  const provider = new VigylOAuthProvider({
    server: config.name,
    store,
    oauth: config.oauth,
    forceAuthorization: true,
    ...(options.scopes === undefined ? {} : { extraScopes: options.scopes }),
    onAuthorizationUrl: (url) => {
      authorizationUrl = url;
    },
  });
  const port = config.oauth.redirect_port ?? DEFAULT_OAUTH_REDIRECT_PORT;
  const callback = waitForCallback(port, options.timeoutMs ?? LOGIN_TIMEOUT_MS);
  try {
    await callback.ready;
    const scope = provider.requestedScopes();
    const first = await auth(provider, {
      serverUrl: checked.url,
      ...(scope.length > 0 ? { scope: scope.join(' ') } : {}),
      ...(options.fetch === undefined ? {} : { fetchFn: options.fetch }),
    });
    if (first === 'AUTHORIZED') return { ok: true, scopes: store.read().grantedScopes ?? [] };
    if (authorizationUrl === undefined) return { ok: false, error: 'the server did not give an authorization URL' };
    const sentState = authorizationUrl.searchParams.get('state') ?? undefined;
    options.open(authorizationUrl.toString());
    const answer = await callback.result;
    if (answer.error === 'timeout') return { ok: false, error: 'nobody finished the sign-in in time' };
    const issuerProblem = checkIssuer(
      (store.read().discovery?.['authorizationServerMetadata'] as Record<string, unknown> | undefined) ?? undefined,
      answer.iss,
    );
    // On an issuer mismatch nothing the response says is acted on or shown, not even its error.
    if (issuerProblem !== undefined) return { ok: false, error: issuerProblem };
    if (answer.error !== undefined) return { ok: false, error: 'the authorization server refused: ' + cleanParam(answer.error) };
    if (sentState === undefined || answer.state !== sentState) return { ok: false, error: 'the sign-in response did not match the request (state)' };
    if (answer.code === undefined || answer.code === '') return { ok: false, error: 'the sign-in response had no code' };
    const second = await auth(provider, {
      serverUrl: checked.url,
      authorizationCode: answer.code,
      ...(options.fetch === undefined ? {} : { fetchFn: options.fetch }),
    });
    if (second !== 'AUTHORIZED') return { ok: false, error: 'the code was not accepted' };
    return { ok: true, scopes: store.read().grantedScopes ?? [] };
  } catch (error) {
    return { ok: false, error: scrubText(error instanceof Error ? error.message : String(error), store.secrets()) };
  } finally {
    callback.close();
  }
}

function cleanParam(text: string): string {
  let out = '';
  for (const ch of text.slice(0, 80)) {
    const c = ch.charCodeAt(0);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
    out += ok ? ch : '_';
  }
  return out;
}

/** Forget a server's tokens and registration. */
export function logoutRemoteServer(stateDir: string, server: string): boolean {
  const file = oauthFilePath(stateDir, server);
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  return true;
}
