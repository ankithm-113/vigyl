/**
 * REST API keys (Month 9): the store behind `vigyl api-key` and the API
 * server's authentication.
 *
 * A key is `vgk_` + 32 random bytes in base64url. It is shown once, by
 * `vigyl api-key create`, and only its SHA-256 is kept, in
 * <workspace>/.vigyl/api-keys.json (owner-only 0600, replaced atomically,
 * every entry validated). A plain hash is enough: the key is 256 random bits,
 * so there is nothing to guess and no password to stretch.
 *
 * When a key was last used is kept apart, in api-key-usage.json, written only
 * by the server. If the server rewrote api-keys.json to stamp a time, a key
 * revoked by the CLI between its read and its write would come back.
 *
 * What the Month 9 guide did and this does not: a nanoid key stored in clear,
 * a '*' superscope that skipped approval, keys created over HTTP with the
 * licence key, and a comparison with ===.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { logger } from './logger';

export const API_KEYS_FILENAME = 'api-keys.json';
export const API_KEY_USAGE_FILENAME = 'api-key-usage.json';
export const API_KEY_PREFIX = 'vgk_';
export const MAX_API_KEY_NAME_CHARS = 64;
export const MAX_API_KEY_EXPIRY_DAYS = 3650;
/** A key's last-used time is written at most this often. */
export const USAGE_WRITE_INTERVAL_MS = 60_000;

// Part 3 feature 181: paid:read reaches only the read-only /v1/paid/* capabilities, for metered pay-per-call use.
export const API_SCOPES = ['commands:run', 'commands:read', 'status:read', 'metrics:read', 'mcp:gateway', 'a2a:call', 'paid:read'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** 32 random bytes in base64url: 43 characters. */
const KEY_PATTERN = new RegExp('^' + API_KEY_PREFIX + '[A-Za-z0-9_-]{43}$');
/** key_ and 9 random bytes in base64url: 12 characters. */
const ID_PATTERN = new RegExp('^key_[A-Za-z0-9_-]{12}$');
const HASH_PATTERN = new RegExp('^[0-9a-f]{64}$');
/** Hashed in place of a malformed or missing key, so every refusal costs the same work. */
const DUMMY_HASH = Buffer.alloc(32);

export interface ApiKeyRecord {
  id: string;
  name: string;
  /** Hex SHA-256 of the key. The key itself is never stored. */
  hash: string;
  scopes: ApiScope[];
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601, or null for a key that does not expire. */
  expiresAt: string | null;
}

/** What may be shown: no hash, plus when it was last used. */
export interface ApiKeySummary {
  id: string;
  name: string;
  scopes: ApiScope[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  expired: boolean;
}

/** What the server knows about the key on a request. */
export interface AuthenticatedKey {
  id: string;
  name: string;
  scopes: readonly ApiScope[];
  /** Part 3 feature 136: how the request proved it: the key itself or a short-lived token from it. */
  via?: 'key' | 'token';
  /** The token's jti, when via is 'token'. */
  tokenId?: string;
  /** The task the token was bound to, if any. */
  task?: string;
}

export function isApiKeyId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

export function isApiScope(value: unknown): value is ApiScope {
  return typeof value === 'string' && (API_SCOPES as readonly string[]).includes(value);
}

/** Only the shape: whether it is a key that exists is the store's question. */
export function looksLikeApiKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

/** 1-64 characters, none of them control characters. */
export function validApiKeyName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_API_KEY_NAME_CHARS) return false;
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 32 || (code >= 127 && code < 160)) return false;
  }
  return true;
}

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

const RecordSchema = z
  .object({
    id: z.string().regex(ID_PATTERN),
    name: z.string().refine(validApiKeyName),
    hash: z.string().regex(HASH_PATTERN),
    scopes: z.array(z.enum(API_SCOPES)).min(1),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime().nullable(),
  })
  .strict();

const UsageSchema = z.record(z.string().regex(ID_PATTERN), z.iso.datetime());

export function apiKeysPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', API_KEYS_FILENAME);
}

export function apiKeyUsagePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', API_KEY_USAGE_FILENAME);
}

/** Owner-only, temp file + rename, so a reader never sees half a file. */
function writeAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
    // The mode above is subject to the umask and ignored for an existing path.
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}

export interface CreateApiKeyOptions {
  name: string;
  scopes: readonly string[];
  /** Days until it stops working; undefined for never. */
  expiresInDays?: number;
}

export interface CreatedApiKey {
  /** The key itself. Returned once; only its hash is stored. */
  key: string;
  record: ApiKeySummary;
}

/**
 * The key file. Read fresh on every call: the CLI writes it while the daemon
 * runs, and a revoke must take effect on the next request, not at a restart.
 */
export class ApiKeyStore {
  public readonly file: string;
  public readonly usageFile: string;
  private readonly now: () => Date;
  /** id -> when its last-used time was last written, in this process. */
  private readonly usageWritten = new Map<string, number>();

  constructor(workspaceRoot: string, options: { now?: () => Date } = {}) {
    this.file = apiKeysPath(workspaceRoot);
    this.usageFile = apiKeyUsagePath(workspaceRoot);
    this.now = options.now ?? (() => new Date());
  }

  create(options: CreateApiKeyOptions): CreatedApiKey {
    const name = options.name.trim();
    if (!validApiKeyName(name)) {
      throw new Error('An API key name is 1 to ' + MAX_API_KEY_NAME_CHARS + ' printable characters.');
    }
    const scopes = [...new Set(options.scopes.map((scope) => scope.trim()))];
    if (scopes.length === 0) throw new Error('Give at least one scope: ' + API_SCOPES.join(', ') + '.');
    for (const scope of scopes) {
      if (!isApiScope(scope)) throw new Error('Unknown scope "' + scope + '". Scopes: ' + API_SCOPES.join(', ') + '.');
    }
    const days = options.expiresInDays;
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > MAX_API_KEY_EXPIRY_DAYS)) {
      throw new Error('Expiry is a whole number of days, 1 to ' + MAX_API_KEY_EXPIRY_DAYS + '.');
    }
    const now = this.now();
    const key = API_KEY_PREFIX + randomBytes(32).toString('base64url');
    const record: ApiKeyRecord = {
      id: 'key_' + randomBytes(9).toString('base64url'),
      name,
      hash: hashApiKey(key),
      scopes: scopes as ApiScope[],
      createdAt: now.toISOString(),
      expiresAt: days === undefined ? null : new Date(now.getTime() + days * 86_400_000).toISOString(),
    };
    const records = this.load();
    records.push(record);
    writeAtomic(this.file, records);
    return { key, record: this.summarize(record, {}) };
  }

  /** Every key, oldest first, without hashes. */
  list(): ApiKeySummary[] {
    const usage = this.loadUsage();
    return this.load().map((record) => this.summarize(record, usage));
  }

  /** Remove a key. Requests with it get 401 from the next one on. */
  revoke(id: string): boolean {
    if (!isApiKeyId(id)) return false;
    const records = this.load();
    const kept = records.filter((record) => record.id !== id);
    if (kept.length === records.length) return false;
    writeAtomic(this.file, kept);
    return true;
  }

  /**
   * The key's record, when the presented key matches one that has not
   * expired; undefined otherwise. The presented key is hashed and compared
   * with every stored hash in constant time, without stopping at a match, so
   * the time taken does not say how many keys exist or which one matched.
   */
  authenticate(presented: string | undefined): AuthenticatedKey | undefined {
    const wellFormed = looksLikeApiKey(presented);
    const given = wellFormed ? Buffer.from(hashApiKey(presented), 'hex') : DUMMY_HASH;
    let match: ApiKeyRecord | undefined;
    for (const record of this.load()) {
      const stored = Buffer.from(record.hash, 'hex');
      // Both are 32 bytes: the schema allows only 64 hex characters.
      if (timingSafeEqual(given, stored) && match === undefined) match = record;
    }
    if (!wellFormed || match === undefined) return undefined;
    if (match.expiresAt !== null && Date.parse(match.expiresAt) <= this.now().getTime()) return undefined;
    return { id: match.id, name: match.name, scopes: [...match.scopes] };
  }

  /**
   * Part 3 feature 136: a live key by id (not revoked, not expired), for a
   * short-lived token checking its parent on every request. Undefined otherwise.
   */
  lookup(id: string): AuthenticatedKey | undefined {
    if (!isApiKeyId(id)) return undefined;
    const record = this.load().find((candidate) => candidate.id === id);
    if (record === undefined) return undefined;
    if (record.expiresAt !== null && Date.parse(record.expiresAt) <= this.now().getTime()) return undefined;
    return { id: record.id, name: record.name, scopes: [...record.scopes] };
  }

  /**
   * Record that a key was used. Written at most once a minute per key, and to
   * the usage file only. A failure is logged, never fatal to the request.
   */
  touch(id: string): void {
    const now = this.now().getTime();
    const last = this.usageWritten.get(id);
    if (last !== undefined && now - last < USAGE_WRITE_INTERVAL_MS) return;
    this.usageWritten.set(id, now);
    try {
      const live = new Set(this.load().map((record) => record.id));
      if (!live.has(id)) return;
      const usage = this.loadUsage();
      const next: Record<string, string> = {};
      for (const [key, at] of Object.entries(usage)) if (live.has(key)) next[key] = at;
      next[id] = new Date(now).toISOString();
      writeAtomic(this.usageFile, next);
    } catch (err) {
      logger.warn('Could not record API key use', { keyId: id, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  private summarize(record: ApiKeyRecord, usage: Record<string, string>): ApiKeySummary {
    return {
      id: record.id,
      name: record.name,
      scopes: [...record.scopes],
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      lastUsedAt: usage[record.id] ?? null,
      expired: record.expiresAt !== null && Date.parse(record.expiresAt) <= this.now().getTime(),
    };
  }

  /** Missing file: no keys. A bad entry is skipped (and said), never half-trusted. */
  private load(): ApiKeyRecord[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      logger.warn(API_KEYS_FILENAME + ' is not valid JSON; no API keys loaded');
      return [];
    }
    if (!Array.isArray(parsed)) {
      logger.warn(API_KEYS_FILENAME + ' should be an array; no API keys loaded');
      return [];
    }
    const records: ApiKeyRecord[] = [];
    for (const entry of parsed) {
      const result = RecordSchema.safeParse(entry);
      if (result.success) records.push(result.data);
      else logger.warn('Ignoring an invalid entry in ' + API_KEYS_FILENAME);
    }
    return records;
  }

  private loadUsage(): Record<string, string> {
    try {
      const result = UsageSchema.safeParse(JSON.parse(fs.readFileSync(this.usageFile, 'utf8')));
      return result.success ? result.data : {};
    } catch {
      return {};
    }
  }
}
