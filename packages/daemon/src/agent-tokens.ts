/**
 * Short-lived, scoped credentials (part 3, features 136 and 137).
 *
 * POST /v1/tokens trades a REST API key for a JWT signed by the daemon's
 * issuer key (agent-identity.ts): Ed25519, at most 15 minutes, scopes a
 * subset of the key's, aud "vigyl", optionally bound to one task id. It is
 * accepted wherever an API key is, and refused once it expires or once the
 * key it came from is revoked or expires: the parent is looked up again on
 * every request, and the token's scopes must still be a subset of the
 * parent's current ones.
 *
 * Standards used (docs/AGENT-IDENTITY-STATUS.md):
 *   - JWT (RFC 7519) with a fully specified "Ed25519" alg (RFC 9864, which
 *     deprecates the polymorphic "EdDSA" of RFC 8037). Verification accepts
 *     exactly that alg, typ "JWT" and this daemon's kid; "none", HS256 and
 *     every other alg are refused before any signature is checked.
 *   - The claims of OAuth 2.0 Token Exchange (RFC 8693): `scope` as a space
 *     separated string, `client_id`, and `act` for delegation. A delegation
 *     token has sub = the human who approved and act.sub = the agent. Only
 *     the outermost act is set: Vigyl never chains actors.
 *
 * What a token cannot do: mint another token (a token is short-lived by
 * design and must not extend itself), carry a scope its key does not have,
 * outlive 15 minutes, or be used as an API credential when it is a
 * delegation token (those are for third parties and carry `act`).
 */
import { randomBytes } from 'node:crypto';
import { API_OWNER_PREFIX } from './hitl';
import { isApiScope, looksLikeApiKey, type ApiKeyStore, type ApiScope, type AuthenticatedKey } from './api-keys';
import { ISSUER_ID, isAgentId, verifyEd25519, type Signer } from './agent-identity';

export const TOKEN_AUDIENCE = 'vigyl';
export const TOKEN_ALG = 'Ed25519';
export const MAX_TOKEN_TTL_SECONDS = 900;
export const DEFAULT_TOKEN_TTL_SECONDS = 300;
/** iat and nbf may be this far in the future (clock drift between processes). */
export const TOKEN_CLOCK_SKEW_SECONDS = 30;
export const MAX_TOKEN_CHARS = 4096;
const SEGMENT = '[A-Za-z0-9_-]+';
const JWT_PATTERN = new RegExp('^' + SEGMENT + '[.]' + SEGMENT + '[.]' + SEGMENT + '$');
const TASK_PATTERN = new RegExp('^[A-Za-z0-9._:-]{1,128}$');
const JTI_PATTERN = new RegExp('^tok_[A-Za-z0-9_-]{16}$');

export interface TokenClaims {
  iss: string;
  sub: string;
  aud: string;
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
  /** RFC 8693 / RFC 6749: space-separated. */
  scope: string;
  /** The API key the token came from (RFC 8693 client_id). */
  client_id?: string;
  task?: string;
  /** RFC 8693 actor: the agent acting for `sub`. */
  act?: { sub: string };
}

export function looksLikeJwt(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TOKEN_CHARS && JWT_PATTERN.test(value);
}

export function isTaskId(value: unknown): value is string {
  return typeof value === 'string' && TASK_PATTERN.test(value);
}

function b64json(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** Sign claims as a compact JWT with the issuer's key. */
export function signJwt(signer: Signer, claims: TokenClaims): string {
  const header = { alg: TOKEN_ALG, typ: 'JWT', kid: signer.keyId };
  const input = b64json(header) + '.' + b64json(claims);
  return input + '.' + signer.sign(Buffer.from(input, 'utf8')).toString('base64url');
}

export type JwtCheck = { ok: true; claims: TokenClaims } | { ok: false; reason: string };

function parseSegment(segment: string): unknown {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

/**
 * Check a compact JWT against one issuer key: header first (exact alg, typ
 * and kid), then the signature, then the claims (iss, aud, times, lifetime).
 * Nothing in the token chooses how it is verified.
 */
export function verifyJwt(
  token: string,
  issuer: { publicKey: string; keyId: string },
  options: { nowMs: number; audience: string },
): JwtCheck {
  if (!looksLikeJwt(token)) return { ok: false, reason: 'malformed' };
  const [h, c, s] = token.split('.') as [string, string, string];
  const header = parseSegment(h) as Record<string, unknown> | undefined;
  if (header === undefined) return { ok: false, reason: 'malformed header' };
  const keys = Object.keys(header).sort().join(',');
  if (keys !== 'alg,kid,typ' || header['alg'] !== TOKEN_ALG || header['typ'] !== 'JWT' || header['kid'] !== issuer.keyId) {
    return { ok: false, reason: 'wrong header' };
  }
  const signature = Buffer.from(s, 'base64url');
  if (signature.toString('base64url') !== s) return { ok: false, reason: 'malformed signature' };
  if (!verifyEd25519(issuer.publicKey, Buffer.from(h + '.' + c, 'utf8'), signature)) return { ok: false, reason: 'bad signature' };
  const raw = parseSegment(c) as Record<string, unknown> | undefined;
  if (raw === undefined) return { ok: false, reason: 'malformed claims' };
  const { iss, sub, aud, iat, nbf, exp, jti, scope } = raw;
  if (iss !== ISSUER_ID) return { ok: false, reason: 'wrong issuer' };
  if (typeof sub !== 'string' || sub === '' || sub.length > 256) return { ok: false, reason: 'bad sub' };
  if (aud !== options.audience) return { ok: false, reason: 'wrong audience' };
  if (!isInt(iat) || !isInt(nbf) || !isInt(exp)) return { ok: false, reason: 'bad times' };
  if (typeof jti !== 'string' || !JTI_PATTERN.test(jti)) return { ok: false, reason: 'bad jti' };
  if (typeof scope !== 'string') return { ok: false, reason: 'bad scope' };
  const now = Math.floor(options.nowMs / 1000);
  if (exp <= now) return { ok: false, reason: 'expired' };
  if (iat > now + TOKEN_CLOCK_SKEW_SECONDS || nbf > now + TOKEN_CLOCK_SKEW_SECONDS) return { ok: false, reason: 'not yet valid' };
  if (exp - iat > MAX_TOKEN_TTL_SECONDS || exp <= iat || nbf < iat) return { ok: false, reason: 'lifetime too long' };
  const claims: TokenClaims = { iss, sub, aud, iat, nbf, exp, jti, scope };
  if (raw['client_id'] !== undefined) {
    if (typeof raw['client_id'] !== 'string') return { ok: false, reason: 'bad client_id' };
    claims.client_id = raw['client_id'];
  }
  if (raw['task'] !== undefined) {
    if (!isTaskId(raw['task'])) return { ok: false, reason: 'bad task' };
    claims.task = raw['task'];
  }
  if (raw['act'] !== undefined) {
    const act = raw['act'] as Record<string, unknown> | null;
    if (act === null || typeof act !== 'object' || typeof act['sub'] !== 'string' || !isAgentId(act['sub'])) return { ok: false, reason: 'bad act' };
    claims.act = { sub: act['sub'] };
  }
  return { ok: true, claims };
}

/** A key the server knows, by id: live (not revoked, not expired) or undefined. */
export interface ParentKeyLookup {
  lookup(id: string): AuthenticatedKey | undefined;
}

export interface MintRequest {
  scopes?: readonly string[];
  ttlSeconds?: number;
  task?: string;
}

export type MintResult =
  | { ok: true; token: string; claims: TokenClaims; scopes: ApiScope[]; expiresAt: string }
  | { ok: false; reason: string };

export interface TokenEvent {
  step: 'minted' | 'delegated';
  keyId?: string;
  tokenId: string;
  scopes: readonly string[];
  expiresAt: string;
  task?: string;
  act?: string;
  sub?: string;
}

export interface TokenServiceOptions {
  keys: ParentKeyLookup;
  /** The daemon's issuer key (AgentKeyStore.issuer). */
  issuer: () => Signer;
  now?: () => number;
  /** Told about every token made, for the audit log. Never sees the token. */
  onIssued?: (event: TokenEvent) => void;
}

export class TokenService {
  private readonly now: () => number;

  constructor(private readonly options: TokenServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  /** A token for a plain API key. Scopes default to all of the key's; asking for more is refused. */
  mint(parent: AuthenticatedKey, request: MintRequest = {}): MintResult {
    if (parent.via === 'token') return { ok: false, reason: 'A short-lived token cannot mint another token; use the API key.' };
    const live = this.options.keys.lookup(parent.id);
    if (live === undefined) return { ok: false, reason: 'The API key is no longer valid.' };
    const requested = request.scopes === undefined ? [...live.scopes] : [...new Set(request.scopes)];
    if (requested.length === 0) return { ok: false, reason: 'Ask for at least one scope.' };
    for (const scope of requested) {
      if (!isApiScope(scope)) return { ok: false, reason: 'Unknown scope "' + String(scope).slice(0, 40) + '".' };
      if (!live.scopes.includes(scope)) return { ok: false, reason: 'The key does not have the scope ' + scope + '; a token can only narrow it.' };
    }
    const ttl = request.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TOKEN_TTL_SECONDS) {
      return { ok: false, reason: 'ttl_seconds is a whole number from 1 to ' + MAX_TOKEN_TTL_SECONDS + '.' };
    }
    if (request.task !== undefined && !isTaskId(request.task)) return { ok: false, reason: 'task is 1 to 128 of A-Z a-z 0-9 . _ : -' };
    const issued = this.issue({
      sub: API_OWNER_PREFIX + live.id,
      aud: TOKEN_AUDIENCE,
      scope: requested.join(' '),
      ttl,
      client_id: live.id,
      ...(request.task === undefined ? {} : { task: request.task }),
    });
    this.notify({
      step: 'minted',
      keyId: live.id,
      tokenId: issued.claims.jti,
      scopes: requested,
      expiresAt: issued.expiresAt,
      ...(request.task === undefined ? {} : { task: request.task }),
    });
    return { ok: true, token: issued.token, claims: issued.claims, scopes: requested as ApiScope[], expiresAt: issued.expiresAt };
  }

  /**
   * The token accepted in place of an API key, or undefined. Refused when it
   * does not verify, has expired, carries `act` (a delegation token), or its
   * key is gone or no longer has every scope the token names.
   */
  authenticate(token: string | undefined): AuthenticatedKey | undefined {
    if (!looksLikeJwt(token)) return undefined;
    let issuer: Signer;
    try {
      issuer = this.options.issuer();
    } catch {
      return undefined;
    }
    const checked = verifyJwt(token, issuer, { nowMs: this.now(), audience: TOKEN_AUDIENCE });
    if (!checked.ok) return undefined;
    const claims = checked.claims;
    if (claims.act !== undefined || claims.client_id === undefined) return undefined;
    if (claims.sub !== API_OWNER_PREFIX + claims.client_id) return undefined;
    const parent = this.options.keys.lookup(claims.client_id);
    if (parent === undefined) return undefined;
    const scopes = claims.scope.split(' ').filter((scope) => scope !== '');
    if (scopes.length === 0) return undefined;
    for (const scope of scopes) {
      if (!isApiScope(scope) || !parent.scopes.includes(scope)) return undefined;
    }
    return {
      id: parent.id,
      name: parent.name,
      scopes: scopes as ApiScope[],
      via: 'token',
      tokenId: claims.jti,
      ...(claims.task === undefined ? {} : { task: claims.task }),
    };
  }

  /**
   * Feature 137: a token for a third party that says who really authorised
   * the call: sub = the human approver, act.sub = the agent. Sent only to a
   * server that opted in (agent-identity.ts agentHeaders / agentMeta).
   */
  delegation(input: { approver: string; agent: string; audience: string; scope?: string; ttlSeconds?: number; task?: string }): string {
    if (!isAgentId(input.agent)) throw new Error('Not an agent id: ' + input.agent);
    if (input.approver === '' || input.approver.startsWith(API_OWNER_PREFIX)) throw new Error('A delegation needs a human approver');
    if (input.audience === '' || input.audience === TOKEN_AUDIENCE) throw new Error('A delegation token is for a third party, not for Vigyl itself');
    const ttl = Math.min(MAX_TOKEN_TTL_SECONDS, Math.max(1, Math.floor(input.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS)));
    const issued = this.issue({
      sub: input.approver.slice(0, 256),
      aud: input.audience.slice(0, 256),
      scope: input.scope ?? '',
      ttl,
      act: { sub: input.agent },
      ...(input.task !== undefined && isTaskId(input.task) ? { task: input.task } : {}),
    });
    this.notify({ step: 'delegated', tokenId: issued.claims.jti, scopes: issued.claims.scope === '' ? [] : issued.claims.scope.split(' '), expiresAt: issued.expiresAt, act: input.agent, sub: issued.claims.sub });
    return issued.token;
  }

  private issue(input: { sub: string; aud: string; scope: string; ttl: number; client_id?: string; task?: string; act?: { sub: string } }): { token: string; claims: TokenClaims; expiresAt: string } {
    const now = Math.floor(this.now() / 1000);
    const claims: TokenClaims = {
      iss: ISSUER_ID,
      sub: input.sub,
      aud: input.aud,
      iat: now,
      nbf: now,
      exp: now + input.ttl,
      jti: 'tok_' + randomBytes(12).toString('base64url'),
      scope: input.scope,
      ...(input.client_id === undefined ? {} : { client_id: input.client_id }),
      ...(input.task === undefined ? {} : { task: input.task }),
      ...(input.act === undefined ? {} : { act: { sub: input.act.sub } }),
    };
    return { token: signJwt(this.options.issuer(), claims), claims, expiresAt: new Date(claims.exp * 1000).toISOString() };
  }

  private notify(event: TokenEvent): void {
    try {
      this.options.onIssued?.(event);
    } catch {
      // An audit hook must not break the request it describes.
    }
  }
}

/**
 * What the API server authenticates with: a plain key or a short-lived token.
 * Either way the request is filed under the key's id, so a token sees the
 * same jobs and the same rate limit as its key.
 */
export class ApiCredentials {
  constructor(private readonly store: Pick<ApiKeyStore, 'authenticate' | 'touch'>, private readonly tokens: TokenService) {}

  authenticate(presented: string | undefined): AuthenticatedKey | undefined {
    if (looksLikeJwt(presented) && !looksLikeApiKey(presented)) return this.tokens.authenticate(presented);
    const key = this.store.authenticate(presented);
    return key === undefined ? undefined : { ...key, via: 'key' };
  }

  touch(id: string): void {
    this.store.touch(id);
  }

  mint(parent: AuthenticatedKey, request: MintRequest): MintResult {
    return this.tokens.mint(parent, request);
  }
}
