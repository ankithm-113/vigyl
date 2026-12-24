/**
 * Incoming webhooks (Month 6): the store of webhook ids and their secrets,
 * and the signature scheme a caller (Zapier, n8n, Make, curl) must follow.
 *
 * The store is <workspace>/.vigyl/webhooks.json, owner-only (0600), replaced
 * atomically (temp file + rename). The secret has to be kept to check an HMAC,
 * so the file is protected like authorized_devices.json: whoever reads it can
 * call the webhook. Nothing but `vigyl webhook create` ever prints a secret.
 *
 * Signature: X-Vigyl-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + '.' + rawBody)>
 * with X-Vigyl-Timestamp: <unix seconds>. The timestamp is inside the signed
 * text, so an old request cannot be re-sent with a fresh timestamp.
 *
 * Month 12: an entry may have a `source`. "github" and "gitlab" entries take
 * CI webhooks for CI self-heal instead of commands, verified the provider's
 * way (ci-heal.ts): X-Hub-Signature-256 or X-Gitlab-Token, with the entry's
 * secret. An entry without a source is the original kind.
 *
 * The Month 6 guide kept the file in the home directory with the default
 * permissions, called the signature optional "for testing", and compared hex
 * strings of possibly different lengths. Each of those is fixed here.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { logger } from './logger';
import { audit } from './audit-log';

export const WEBHOOKS_FILENAME = 'webhooks.json';
export const WEBHOOK_SECRET_PREFIX = 'whsec_';
export const WEBHOOK_SIGNATURE_HEADER = 'x-vigyl-signature';
export const WEBHOOK_TIMESTAMP_HEADER = 'x-vigyl-timestamp';
export const MAX_WEBHOOK_NAME_CHARS = 64;
export const DEFAULT_WEBHOOK_NAME = 'webhook';

/** 16 random bytes, base64url: 22 characters. */
const ID_PATTERN = new RegExp('^[A-Za-z0-9_-]{22}$');
/** whsec_ and 24 random bytes in hex. */
const SECRET_PATTERN = new RegExp('^' + WEBHOOK_SECRET_PREFIX + '[0-9a-f]{48}$');
const SIGNATURE_PATTERN = new RegExp('^sha256=([0-9a-fA-F]{64})$');
const DIGITS_PATTERN = new RegExp('^[0-9]{1,12}$');

/** What a webhook accepts: Vigyl-signed commands (the default) or a CI provider's failure events. */
export type WebhookSource = 'vigyl' | 'github' | 'gitlab';
export const WEBHOOK_SOURCES: readonly WebhookSource[] = ['vigyl', 'github', 'gitlab'];

export interface WebhookRecord {
  id: string;
  name: string;
  secret: string;
  allowDestructive: boolean;
  enabled: boolean;
  /** ISO 8601. */
  createdAt: string;
  /** Absent means 'vigyl'. */
  source?: WebhookSource;
}

/** What may be shown: everything except the secret. */
export type WebhookSummary = Omit<WebhookRecord, 'secret'>;

export function isWebhookId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

/** 1-64 characters, none of them control characters. */
export function validWebhookName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_WEBHOOK_NAME_CHARS) return false;
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 32 || (code >= 127 && code < 160)) return false;
  }
  return true;
}

const RecordSchema = z
  .object({
    id: z.string().regex(ID_PATTERN),
    name: z.string().refine(validWebhookName),
    secret: z.string().regex(SECRET_PATTERN),
    allowDestructive: z.boolean(),
    enabled: z.boolean(),
    createdAt: z.string(),
    source: z.enum(WEBHOOK_SOURCES).optional(),
  })
  .strict();

export function webhooksPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', WEBHOOKS_FILENAME);
}

function summarize(record: WebhookRecord): WebhookSummary {
  return {
    id: record.id,
    name: record.name,
    allowDestructive: record.allowDestructive,
    enabled: record.enabled,
    createdAt: record.createdAt,
    ...(record.source === undefined ? {} : { source: record.source }),
  };
}

/**
 * The webhook file. Read fresh on every call: the CLI writes it while the
 * daemon runs, and a disable or delete must take effect on the next request,
 * not at the next restart.
 */
export class WebhookStore {
  public readonly file: string;
  private readonly now: () => Date;

  constructor(workspaceRoot: string, options: { now?: () => Date } = {}) {
    this.file = webhooksPath(workspaceRoot);
    this.now = options.now ?? (() => new Date());
  }

  /** Create a webhook. The returned record is the only time the secret leaves this module. */
  create(name?: string, source: WebhookSource = 'vigyl'): WebhookRecord {
    const label = name === undefined || name.trim() === '' ? DEFAULT_WEBHOOK_NAME : name.trim();
    if (!validWebhookName(label)) {
      throw new Error('A webhook name is 1 to ' + MAX_WEBHOOK_NAME_CHARS + ' printable characters.');
    }
    const records = this.load();
    const record: WebhookRecord = {
      id: randomBytes(16).toString('base64url'),
      name: label,
      secret: WEBHOOK_SECRET_PREFIX + randomBytes(24).toString('hex'),
      allowDestructive: false,
      enabled: true,
      createdAt: this.now().toISOString(),
      ...(source === 'vigyl' ? {} : { source }),
    };
    records.push(record);
    this.save(records);
    audit(path.dirname(this.file), { type: 'webhook_created', actor: 'owner', target: record.id, outcome: 'success', detail: { name: label, ...(source === 'vigyl' ? {} : { source }) } });
    return record;
  }

  /** Every webhook, oldest first, without secrets. */
  list(): WebhookSummary[] {
    return this.load().map(summarize);
  }

  /** The full record, secret included, for checking a signature. Server use only. */
  find(id: string): WebhookRecord | undefined {
    if (!isWebhookId(id)) return undefined;
    return this.load().find((record) => record.id === id);
  }

  delete(id: string): boolean {
    const records = this.load();
    const kept = records.filter((record) => record.id !== id);
    if (kept.length === records.length) return false;
    this.save(kept);
    audit(path.dirname(this.file), { type: 'webhook_deleted', actor: 'owner', target: id, outcome: 'success' });
    return true;
  }

  setEnabled(id: string, enabled: boolean): WebhookSummary | undefined {
    return this.update(id, (record) => {
      record.enabled = enabled;
    });
  }

  setAllowDestructive(id: string, allow: boolean): WebhookSummary | undefined {
    return this.update(id, (record) => {
      record.allowDestructive = allow;
    });
  }

  private update(id: string, change: (record: WebhookRecord) => void): WebhookSummary | undefined {
    const records = this.load();
    const record = records.find((candidate) => candidate.id === id);
    if (record === undefined) return undefined;
    change(record);
    this.save(records);
    return summarize(record);
  }

  /** Missing file: no webhooks. A bad entry is skipped (and said), never half-trusted. */
  private load(): WebhookRecord[] {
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
      logger.warn(WEBHOOKS_FILENAME + ' is not valid JSON; no webhooks loaded');
      return [];
    }
    if (!Array.isArray(parsed)) {
      logger.warn(WEBHOOKS_FILENAME + ' should be an array; no webhooks loaded');
      return [];
    }
    const records: WebhookRecord[] = [];
    for (const entry of parsed) {
      const result = RecordSchema.safeParse(entry);
      if (result.success) records.push(result.data);
      else logger.warn('Ignoring an invalid entry in ' + WEBHOOKS_FILENAME);
    }
    return records;
  }

  private save(records: WebhookRecord[]): void {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = this.file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(records, null, 2), { mode: 0o600 });
      // The mode above is subject to the umask and ignored for an existing path.
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, this.file);
    } catch (err) {
      fs.rmSync(temporary, { force: true });
      throw err;
    }
  }
}

/** The signature header value for a body: what Zapier's Code step must produce. */
export function signWebhookPayload(secret: string, timestamp: string, rawBody: string | Buffer): string {
  const hmac = createHmac('sha256', secret);
  hmac.update(timestamp + '.', 'utf8');
  hmac.update(rawBody);
  return 'sha256=' + hmac.digest('hex');
}

/** The timestamp header as unix seconds, or undefined when it is not plain digits. */
export function parseWebhookTimestamp(header: unknown): number | undefined {
  if (typeof header !== 'string' || !DIGITS_PATTERN.test(header)) return undefined;
  return Number(header);
}

/** The 32 signature bytes from the header, or undefined when it is not sha256=<64 hex>. */
export function parseWebhookSignature(header: unknown): Buffer | undefined {
  if (typeof header !== 'string') return undefined;
  const match = SIGNATURE_PATTERN.exec(header.trim());
  if (match === null || match[1] === undefined) return undefined;
  return Buffer.from(match[1].toLowerCase(), 'hex');
}

/**
 * Check a signature in constant time. Both sides are 32 raw bytes, so
 * timingSafeEqual always gets equal lengths; a header of the wrong shape never
 * reaches the comparison.
 */
export function verifyWebhookSignature(
  secret: string,
  timestamp: string,
  rawBody: string | Buffer,
  given: Buffer,
): boolean {
  const hmac = createHmac('sha256', secret);
  hmac.update(timestamp + '.', 'utf8');
  hmac.update(rawBody);
  const expected = hmac.digest();
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}
