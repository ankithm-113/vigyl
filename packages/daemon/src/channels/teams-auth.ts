/**
 * Bot Framework authentication for the Teams channel, with node:crypto only.
 *
 * Inbound: every POST /teams/messages carries `Authorization: Bearer <JWT>`
 * signed by the Bot Connector. verifyBotFrameworkJwt checks, in order: the
 * shape, alg RS256, a known key id (keys fetched from Microsoft's OpenID
 * metadata and cached; an unknown kid refetches at most every 5 minutes),
 * the RS256 signature, issuer https://api.botframework.com, audience = our
 * app id, exp and nbf with 5 minutes of clock skew, the serviceurl claim
 * matching the activity's serviceUrl (so a token cannot be replayed onto a
 * body that sends our replies elsewhere), and the key's endorsements
 * including the activity's channelId when the key lists any.
 *
 * Outbound: replies need a client-credentials token for MICROSOFT_APP_ID and
 * MICROSOFT_APP_PASSWORD (.env only), cached until 5 minutes before expiry.
 */
import * as crypto from 'crypto';
import { logger } from '../logger';
import type { FetchLike } from './discord';

export const BOT_FRAMEWORK_OPENID_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
export const BOT_FRAMEWORK_ISSUER = 'https://api.botframework.com';
export const BOT_FRAMEWORK_SCOPE = 'https://api.botframework.com/.default';
const CLOCK_SKEW_SECONDS = 300;
const KEY_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_REFETCH_MS = 5 * 60 * 1000;
/** Even with no keys yet, unauthenticated requests cannot make us fetch more often than this. */
const MIN_RETRY_MS = 10 * 1000;
const MAX_TOKEN_CHARS = 16 * 1024;

export interface BotFrameworkJwk {
  kty: string;
  kid: string;
  n: string;
  e: string;
  endorsements?: string[];
}

export type JwtFailure =
  | 'missing'
  | 'malformed'
  | 'alg'
  | 'unknown_kid'
  | 'signature'
  | 'issuer'
  | 'audience'
  | 'expired'
  | 'not_yet_valid'
  | 'service_url'
  | 'endorsement';

export type JwtVerdict = { ok: true; claims: Record<string, unknown> } | { ok: false; failure: JwtFailure };

/** Where signing keys come from. BotFrameworkKeys fetches them; tests pass a fixed set. */
export interface SigningKeySource {
  getKey(kid: string): Promise<BotFrameworkJwk | undefined>;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function getJson(fetchImpl: FetchLike, url: string): Promise<unknown> {
  const response = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error('GET ' + url + ' answered ' + response.status);
  return JSON.parse(await response.text());
}

/** Microsoft's signing keys, from the OpenID metadata's jwks_uri, cached. */
export class BotFrameworkKeys implements SigningKeySource {
  private keys = new Map<string, BotFrameworkJwk>();
  private fetchedAt = 0;
  private lastAttempt = 0;
  private pending: Promise<void> | undefined;

  constructor(
    private readonly options: { fetch?: FetchLike; openIdUrl?: string; now?: () => number } = {},
  ) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  async getKey(kid: string): Promise<BotFrameworkJwk | undefined> {
    const sinceAttempt = this.now - this.lastAttempt;
    const stale = this.now - this.fetchedAt > KEY_TTL_MS && sinceAttempt > MIN_RETRY_MS;
    if (stale || (!this.keys.has(kid) && sinceAttempt > MIN_REFETCH_MS)) {
      await this.refresh().catch((err: unknown) => {
        logger.warn('Could not fetch the Bot Framework signing keys', { reason: err instanceof Error ? err.message : String(err) });
      });
    }
    return this.keys.get(kid);
  }

  refresh(): Promise<void> {
    if (this.pending !== undefined) return this.pending;
    this.lastAttempt = this.now;
    const fetchImpl = this.options.fetch ?? ((url, init) => fetch(url, init));
    this.pending = (async () => {
      const meta = await getJson(fetchImpl, this.options.openIdUrl ?? BOT_FRAMEWORK_OPENID_URL);
      const jwksUri = isRecord(meta) && typeof meta.jwks_uri === 'string' ? meta.jwks_uri : '';
      if (!jwksUri.startsWith('https://')) throw new Error('the OpenID metadata has no https jwks_uri');
      const jwks = await getJson(fetchImpl, jwksUri);
      const list = isRecord(jwks) && Array.isArray(jwks.keys) ? jwks.keys : [];
      const next = new Map<string, BotFrameworkJwk>();
      for (const key of list) {
        if (!isRecord(key) || key.kty !== 'RSA') continue;
        if (typeof key.kid !== 'string' || typeof key.n !== 'string' || typeof key.e !== 'string') continue;
        const endorsements = Array.isArray(key.endorsements) ? key.endorsements.filter((x): x is string => typeof x === 'string') : undefined;
        next.set(key.kid, { kty: 'RSA', kid: key.kid, n: key.n, e: key.e, ...(endorsements === undefined ? {} : { endorsements }) });
      }
      if (next.size === 0) throw new Error('the key set is empty');
      this.keys = next;
      this.fetchedAt = this.now;
    })().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
}

function decodeSegment(segment: string): JsonRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const BASE64URL = new RegExp('^[A-Za-z0-9_-]+$');

export interface VerifyOptions {
  appId: string;
  keys: SigningKeySource;
  /** The activity's serviceUrl; the token's serviceurl claim must equal it. */
  serviceUrl: string | undefined;
  /** The activity's channelId ('msteams'); checked against the key's endorsements. */
  channelId: string | undefined;
  now?: () => number;
}

/** Verify a Bot Connector request's Authorization header. */
export async function verifyBotFrameworkJwt(authorization: string | undefined, options: VerifyOptions): Promise<JwtVerdict> {
  if (authorization === undefined || authorization === '') return { ok: false, failure: 'missing' };
  if (authorization.length > MAX_TOKEN_CHARS || !authorization.startsWith('Bearer ')) return { ok: false, failure: 'malformed' };
  const token = authorization.slice('Bearer '.length).trim();
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !BASE64URL.test(part))) return { ok: false, failure: 'malformed' };
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeSegment(headerPart);
  const claims = decodeSegment(payloadPart);
  if (header === undefined || claims === undefined) return { ok: false, failure: 'malformed' };
  if (header.alg !== 'RS256') return { ok: false, failure: 'alg' };
  if (typeof header.kid !== 'string' || header.kid === '') return { ok: false, failure: 'unknown_kid' };

  const jwk = await options.keys.getKey(header.kid);
  if (jwk === undefined) return { ok: false, failure: 'unknown_kid' };
  let valid = false;
  try {
    const key = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    valid = crypto.verify('RSA-SHA256', Buffer.from(headerPart + '.' + payloadPart), key, Buffer.from(signaturePart, 'base64url'));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, failure: 'signature' };

  if (claims.iss !== BOT_FRAMEWORK_ISSUER) return { ok: false, failure: 'issuer' };
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (options.appId === '' || !audiences.includes(options.appId)) return { ok: false, failure: 'audience' };
  const nowSeconds = (options.now ?? Date.now)() / 1000;
  if (typeof claims.exp !== 'number' || nowSeconds > claims.exp + CLOCK_SKEW_SECONDS) return { ok: false, failure: 'expired' };
  if (typeof claims.nbf === 'number' && nowSeconds < claims.nbf - CLOCK_SKEW_SECONDS) return { ok: false, failure: 'not_yet_valid' };
  const claimedUrl = typeof claims.serviceurl === 'string' ? claims.serviceurl : claims.serviceUrl;
  if (typeof claimedUrl !== 'string' || options.serviceUrl === undefined || claimedUrl !== options.serviceUrl) {
    return { ok: false, failure: 'service_url' };
  }
  if (jwk.endorsements !== undefined && jwk.endorsements.length > 0) {
    if (options.channelId === undefined || !jwk.endorsements.includes(options.channelId)) return { ok: false, failure: 'endorsement' };
  }
  return { ok: true, claims };
}

/** Client-credentials tokens for replying through the Bot Connector. */
export class BotTokenClient {
  private cached: { token: string; expiresAt: number } | undefined;
  private pending: Promise<string> | undefined;

  constructor(
    private readonly options: {
      appId: string;
      appPassword: string;
      /** '' for a multi-tenant bot (the botframework.com tenant). */
      tenantId: string;
      fetch?: FetchLike;
      now?: () => number;
    },
  ) {}

  private get now(): number {
    return (this.options.now ?? Date.now)();
  }

  async getToken(): Promise<string> {
    if (this.cached !== undefined && this.cached.expiresAt - 5 * 60 * 1000 > this.now) return this.cached.token;
    if (this.pending !== undefined) return this.pending;
    const fetchImpl = this.options.fetch ?? ((url, init) => fetch(url, init));
    const tenant = this.options.tenantId === '' ? 'botframework.com' : this.options.tenantId;
    this.pending = (async () => {
      const form = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.options.appId,
        client_secret: this.options.appPassword,
        scope: BOT_FRAMEWORK_SCOPE,
      });
      const response = await fetchImpl('https://login.microsoftonline.com/' + encodeURIComponent(tenant) + '/oauth2/v2.0/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
      if (!response.ok) throw new Error('the token endpoint answered ' + response.status);
      const parsed: unknown = JSON.parse(await response.text());
      const token = isRecord(parsed) && typeof parsed.access_token === 'string' ? parsed.access_token : '';
      const expiresIn = isRecord(parsed) && typeof parsed.expires_in === 'number' ? parsed.expires_in : 3600;
      if (token === '') throw new Error('the token endpoint gave no access_token');
      this.cached = { token, expiresAt: this.now + expiresIn * 1000 };
      return token;
    })().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
}
