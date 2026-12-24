/**
 * Fleets (part 2 feature 115): many small devices (Raspberry Pis, IoT
 * gateways) run as cluster members, each with its own Vigyl and API key.
 * A fleet is a cluster (cluster-store.ts) plus, in <config dir>/.vigyl/fleet.json:
 *
 *   - tags per member, so a request can go to one group ("garage", "pi4");
 *   - what was last learned about each member: online, offline or error,
 *     when it was last seen, its /v1/status facts, and the last OS update
 *     check. Results are kept per member, so one flaky device never hides
 *     the others' answers.
 *
 * Small devices sit on flaky Wi-Fi and cellular links, so a health check
 * retries each member with exponential backoff (full jitter, capped) before
 * calling it offline, and an offline member keeps its last-seen time.
 * Retrying is only for reads: GET /v1/status here, and the `apt-get -s` dry
 * run in `vigyl fleet updates`. A real upgrade is sent once and goes to that
 * member's own approval; nothing here can approve.
 *
 * Same file rules as clusters.json: owner-only 0600, replaced atomically,
 * validated on read, and anything shaped like an API key is refused.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { looksLikeApiKey } from './api-keys';
import { containsApiKeyLike, defaultClusterDir, type Cluster, type ClusterMember } from './cluster-store';

export const FLEET_FILENAME = 'fleet.json';
export const MAX_TAGS_PER_MEMBER = 16;
export const DEFAULT_HEALTH_ATTEMPTS = 3;
export const MAX_HEALTH_ATTEMPTS = 8;
export const DEFAULT_BACKOFF_BASE_MS = 1000;
export const DEFAULT_BACKOFF_MAX_MS = 8000;
export const HEALTH_TIMEOUT_MS = 10_000;
const MAX_STATUS_BYTES = 64 * 1024;
const MAX_PACKAGES = 100;

const TAG_PATTERN = new RegExp('^[a-z0-9][a-z0-9_-]{0,31}$');
const NAME_PATTERN = new RegExp('^[a-z0-9][a-z0-9._-]{0,63}$');
const DIGITS = new RegExp('^[0-9]{1,5}$');

export class FleetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FleetError';
  }
}

export type FleetMemberState = 'online' | 'offline' | 'error' | 'unknown';

/** What a member's GET /v1/status said, kept to the fields the API documents. */
export interface MemberStatusFacts {
  version?: string;
  uptimeSeconds?: number;
  plan?: string;
  busy?: boolean;
  pendingApprovals?: number;
}

export interface UpdateCheck {
  checkedAt: number;
  state: 'ok' | 'waiting' | 'failed' | 'unreachable' | 'no_output';
  upgradable?: number;
  packages?: string[];
  message?: string;
}

export interface FleetMemberRecord {
  tags: string[];
  state: FleetMemberState;
  /** Last time the member answered (ms). Kept while it is offline. */
  lastSeen?: number;
  lastCheck?: number;
  /** Health checks in a row that found it offline. */
  failures: number;
  message?: string;
  status?: MemberStatusFacts;
  updates?: UpdateCheck;
}

const StatusSchema = z
  .object({
    version: z.string().max(40).optional(),
    uptimeSeconds: z.number().int().min(0).optional(),
    plan: z.string().max(40).optional(),
    busy: z.boolean().optional(),
    pendingApprovals: z.number().int().min(0).optional(),
  })
  .strict();

const UpdateSchema = z
  .object({
    checkedAt: z.number().int().min(0),
    state: z.enum(['ok', 'waiting', 'failed', 'unreachable', 'no_output']),
    upgradable: z.number().int().min(0).optional(),
    packages: z.array(z.string().max(100)).max(MAX_PACKAGES).optional(),
    message: z.string().max(300).optional(),
  })
  .strict();

const RecordSchema = z
  .object({
    tags: z.array(z.string().regex(TAG_PATTERN)).max(MAX_TAGS_PER_MEMBER),
    state: z.enum(['online', 'offline', 'error', 'unknown']),
    lastSeen: z.number().int().min(0).optional(),
    lastCheck: z.number().int().min(0).optional(),
    failures: z.number().int().min(0),
    message: z.string().max(300).optional(),
    status: StatusSchema.optional(),
    updates: UpdateSchema.optional(),
  })
  .strict();

const FileSchema = z
  .object({
    clusters: z.record(z.string().regex(NAME_PATTERN), z.record(z.string().regex(NAME_PATTERN), RecordSchema)),
  })
  .strict();

type FleetFile = z.infer<typeof FileSchema>;

export function isTag(value: unknown): value is string {
  return typeof value === 'string' && TAG_PATTERN.test(value);
}

export function fleetPath(dir: string): string {
  return path.join(dir, '.vigyl', FLEET_FILENAME);
}

/** One line, no control characters, capped: for text a remote device sent. */
export function cleanLine(value: unknown, max = 300): string | undefined {
  if (typeof value !== 'string') return undefined;
  let out = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : ch;
  }
  out = out.trim();
  if (out === '') return undefined;
  return out.length > max ? out.slice(0, max) : out;
}

function writeAtomic(file: string, data: unknown): void {
  const text = JSON.stringify(data, null, 2);
  if (containsApiKeyLike(text)) throw new FleetError('Refusing to write something that looks like an API key into ' + file + '.');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, text, { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}

function blank(): FleetMemberRecord {
  return { tags: [], state: 'unknown', failures: 0 };
}

export class FleetStore {
  readonly file: string;

  constructor(dir: string = defaultClusterDir()) {
    this.file = fleetPath(dir);
  }

  private read(): FleetFile {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { clusters: {} };
      throw new FleetError('Could not read ' + this.file + ': ' + (err as Error).message);
    }
    if (containsApiKeyLike(raw)) {
      throw new FleetError(this.file + ' holds something that looks like an API key. Remove it and revoke that key on its server.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new FleetError(this.file + ' is not valid JSON.');
    }
    const result = FileSchema.safeParse(parsed);
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new FleetError(this.file + ' is not a valid fleet file (' + (issue === undefined ? '' : issue.path.join('.') + ': ' + issue.message) + ').');
    }
    return result.data;
  }

  private write(data: FleetFile): void {
    const result = FileSchema.safeParse(data);
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new FleetError(issue === undefined ? 'Invalid fleet data.' : issue.path.join('.') + ': ' + issue.message);
    }
    writeAtomic(this.file, result.data);
  }

  /** Every member record of a cluster, by lower-case member name. */
  records(cluster: string): Record<string, FleetMemberRecord> {
    return { ...(this.read().clusters[cluster.toLowerCase()] ?? {}) };
  }

  record(cluster: string, member: string): FleetMemberRecord {
    return this.records(cluster)[member.toLowerCase()] ?? blank();
  }

  private update(cluster: string, change: (records: Record<string, FleetMemberRecord>) => void): void {
    const data = this.read();
    const key = cluster.toLowerCase();
    const records = { ...(data.clusters[key] ?? {}) };
    change(records);
    data.clusters[key] = records;
    this.write(data);
  }

  /** Add tags to a member of the cluster. */
  tag(cluster: Cluster, member: string, tags: readonly string[]): string[] {
    const found = cluster.members.find((m) => m.name.toLowerCase() === member.toLowerCase());
    if (found === undefined) throw new FleetError(cluster.name + ' has no member named ' + member + '.');
    for (const tag of tags) {
      if (!isTag(tag)) throw new FleetError('A tag is 1-32 of a-z, 0-9, _ and -, starting with a letter or digit: ' + (cleanLine(tag, 40) ?? '(empty)'));
    }
    let after: string[] = [];
    this.update(cluster.name, (records) => {
      const key = found.name.toLowerCase();
      const current = records[key] ?? blank();
      const merged = [...new Set([...current.tags, ...tags])].sort();
      if (merged.length > MAX_TAGS_PER_MEMBER) throw new FleetError('At most ' + MAX_TAGS_PER_MEMBER + ' tags per member.');
      records[key] = { ...current, tags: merged };
      after = merged;
    });
    return after;
  }

  untag(cluster: Cluster, member: string, tags: readonly string[]): string[] {
    const found = cluster.members.find((m) => m.name.toLowerCase() === member.toLowerCase());
    if (found === undefined) throw new FleetError(cluster.name + ' has no member named ' + member + '.');
    let after: string[] = [];
    this.update(cluster.name, (records) => {
      const key = found.name.toLowerCase();
      const current = records[key] ?? blank();
      after = current.tags.filter((tag) => !tags.includes(tag));
      records[key] = { ...current, tags: after };
    });
    return after;
  }

  /** The members carrying the tag (every member without one). */
  select(cluster: Cluster, tag?: string): ClusterMember[] {
    if (tag === undefined) return [...cluster.members];
    if (!isTag(tag)) throw new FleetError('Not a tag: ' + (cleanLine(tag, 40) ?? '(empty)'));
    const records = this.records(cluster.name);
    return cluster.members.filter((m) => (records[m.name.toLowerCase()]?.tags ?? []).includes(tag));
  }

  /** Remember a round of health checks. An offline member keeps its last-seen time and last status. */
  recordHealth(cluster: string, results: readonly MemberHealth[]): void {
    this.update(cluster, (records) => {
      for (const result of results) {
        const key = result.member.toLowerCase();
        const current = records[key] ?? blank();
        const next: FleetMemberRecord = { ...current, state: result.state, lastCheck: result.checkedAt };
        delete next.message;
        if (result.state === 'online') {
          next.lastSeen = result.checkedAt;
          next.failures = 0;
          if (result.status !== undefined) next.status = result.status;
        } else if (result.state === 'offline') {
          next.failures = current.failures + 1;
        }
        if (result.message !== undefined) next.message = cleanLine(result.message) ?? '';
        if (next.message === '') delete next.message;
        records[key] = next;
      }
    });
  }

  recordUpdates(cluster: string, member: string, check: UpdateCheck): void {
    this.update(cluster, (records) => {
      const key = member.toLowerCase();
      const current = records[key] ?? blank();
      const clean: UpdateCheck = { checkedAt: check.checkedAt, state: check.state };
      if (check.upgradable !== undefined) clean.upgradable = check.upgradable;
      if (check.packages !== undefined) clean.packages = check.packages.slice(0, MAX_PACKAGES).map((p) => p.slice(0, 100));
      const message = cleanLine(check.message);
      if (message !== undefined) clean.message = message;
      const next: FleetMemberRecord = { ...current, updates: clean };
      if (check.state !== 'unreachable') {
        // The member answered, so it was seen.
        next.lastSeen = check.checkedAt;
        next.failures = 0;
        next.state = 'online';
      }
      records[key] = next;
    });
  }
}

// ---------------------------------------------------------------------------
// Health over unreliable networks

export interface MemberHealth {
  member: string;
  url: string;
  state: 'online' | 'offline' | 'error';
  attempts: number;
  checkedAt: number;
  httpStatus?: number;
  status?: MemberStatusFacts;
  message?: string;
}

export interface HealthOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  parallel?: number;
}

/**
 * The wait before retry n (1-based): base * 2^(n-1), capped at max, with
 * jitter so a fleet that dropped off together does not come back in lock step.
 * Half the delay is fixed and half random, so a retry is never immediate.
 */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(exp / 2 + (exp / 2) * r);
}

function statusFacts(body: Record<string, unknown>): MemberStatusFacts {
  const out: MemberStatusFacts = {};
  const version = cleanLine(body['version'], 40);
  if (version !== undefined) out.version = version;
  const plan = cleanLine(body['plan'], 40);
  if (plan !== undefined) out.plan = plan;
  const uptime = body['uptimeSeconds'];
  if (typeof uptime === 'number' && Number.isInteger(uptime) && uptime >= 0) out.uptimeSeconds = uptime;
  if (typeof body['busy'] === 'boolean') out.busy = body['busy'];
  const pending = body['pendingApprovals'];
  if (typeof pending === 'number' && Number.isInteger(pending) && pending >= 0) out.pendingApprovals = pending;
  return out;
}

async function readCapped(res: Response): Promise<string> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_STATUS_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function networkReason(err: unknown): string {
  const error = err as { name?: string; cause?: { code?: string } };
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'no answer in time';
  const code = error?.cause?.code;
  if (typeof code === 'string' && code !== '') {
    if (code.includes('CERT') || code.startsWith('ERR_TLS') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') return 'TLS certificate check failed (' + code + ')';
    return cleanLine(code, 60) ?? 'request failed';
  }
  return 'request failed';
}

/** GET <member>/v1/status with its own key, retrying network failures, 5xx and 429 with backoff. */
export async function checkMemberHealth(member: ClusterMember, options: HealthOptions = {}): Promise<MemberHealth> {
  const env = options.env ?? process.env;
  const fetcher = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const attempts = Math.max(1, Math.min(options.attempts ?? DEFAULT_HEALTH_ATTEMPTS, MAX_HEALTH_ATTEMPTS));
  const base = options.baseDelayMs ?? DEFAULT_BACKOFF_BASE_MS;
  const max = options.maxDelayMs ?? DEFAULT_BACKOFF_MAX_MS;
  const timeoutMs = options.timeoutMs ?? HEALTH_TIMEOUT_MS;
  const result = (state: MemberHealth['state'], tries: number, extra: Partial<MemberHealth>): MemberHealth => ({
    member: member.name, url: member.url, state, attempts: tries, checkedAt: now(), ...extra,
  });

  const key = env[member.key_env];
  if (key === undefined || key === '') return result('error', 0, { message: '$' + member.key_env + ' is not set; nothing was sent' });
  if (!looksLikeApiKey(key)) return result('error', 0, { message: '$' + member.key_env + ' does not hold a Vigyl API key (vgk_...); nothing was sent' });

  let last = '';
  let lastStatus: number | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let res: Response | undefined;
    try {
      res = await fetcher(member.url + '/v1/status', {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      last = networkReason(err);
      lastStatus = undefined;
    }
    let retryAfterMs: number | undefined;
    if (res !== undefined) {
      lastStatus = res.status;
      if (res.status === 200) {
        let body: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(await readCapped(res));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
        } catch {
          return result('error', attempt, { httpStatus: 200, message: 'the status answer was not JSON (is this a Vigyl API?)' });
        }
        return result('online', attempt, { httpStatus: 200, status: statusFacts(body) });
      }
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 401) return result('error', attempt, { httpStatus: 401, message: 'HTTP 401: the server refused the key in $' + member.key_env });
      if (res.status === 403) return result('error', attempt, { httpStatus: 403, message: 'HTTP 403: the key in $' + member.key_env + ' lacks the status:read scope' });
      if (res.status !== 429 && res.status < 500) return result('error', attempt, { httpStatus: res.status, message: 'HTTP ' + res.status + ': no Vigyl API status at this URL' });
      last = 'HTTP ' + res.status;
      const header = res.headers.get('retry-after')?.trim();
      if (res.status === 429 && header !== undefined && DIGITS.test(header)) retryAfterMs = Math.min(Number(header) * 1000, max);
    }
    if (attempt < attempts) await sleep(retryAfterMs ?? backoffDelay(attempt, base, max, options.random));
  }
  return result('offline', attempts, { ...(lastStatus === undefined ? {} : { httpStatus: lastStatus }), message: 'no answer after ' + attempts + ' tries: ' + last });
}

/** Check members a few at a time; results come back in member order. */
export async function fleetHealth(members: readonly ClusterMember[], options: HealthOptions = {}): Promise<MemberHealth[]> {
  const results: MemberHealth[] = new Array(members.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      const member = members[index];
      if (member === undefined) return;
      results[index] = await checkMemberHealth(member, options);
    }
  };
  const parallel = Math.max(1, Math.min(options.parallel ?? 8, 32, members.length || 1));
  await Promise.all(Array.from({ length: parallel }, () => worker()));
  return results;
}

export interface FleetSummary {
  total: number;
  online: number;
  offline: number;
  error: number;
  busy: number;
  pendingApprovals: number;
  versions: Record<string, number>;
}

export function fleetSummary(results: readonly MemberHealth[]): FleetSummary {
  const summary: FleetSummary = { total: results.length, online: 0, offline: 0, error: 0, busy: 0, pendingApprovals: 0, versions: {} };
  for (const result of results) {
    summary[result.state] += 1;
    if (result.status?.busy === true) summary.busy += 1;
    summary.pendingApprovals += result.status?.pendingApprovals ?? 0;
    const version = result.status?.version;
    if (version !== undefined) summary.versions[version] = (summary.versions[version] ?? 0) + 1;
  }
  return summary;
}

// ---------------------------------------------------------------------------
// OS updates

/** The dry run every fleet member is asked to do. Read only: -s simulates. */
export const APT_DRY_RUN_REQUEST = 'apt-get -s upgrade';
/** The real upgrade. Sent once per member; each member's own people approve it. */
export const APT_UPGRADE_REQUEST =
  'apt-get -y upgrade (this upgrades the operating system packages: it changes the system and must be approved by a person first)';

const APT_SUMMARY = new RegExp('([0-9]+) upgraded, ([0-9]+) newly installed, ([0-9]+) to remove and ([0-9]+) not upgraded');
const PACKAGE = new RegExp('^[a-z0-9][a-z0-9+.:-]{0,99}$');

export interface AptSimulation {
  upgradable?: number;
  newlyInstalled?: number;
  remove?: number;
  held?: number;
  packages: string[];
}

/** Read `apt-get -s upgrade` output: the summary line and the Inst lines. */
export function parseAptSimulation(output: string): AptSimulation {
  const packages: string[] = [];
  let summary: RegExpExecArray | null = null;
  for (const raw of output.split(String.fromCharCode(10))) {
    const line = raw.trim();
    if (line.startsWith('Inst ')) {
      const name = line.split(' ')[1] ?? '';
      if (PACKAGE.test(name) && packages.length < MAX_PACKAGES && !packages.includes(name)) packages.push(name);
    }
    const match = APT_SUMMARY.exec(line);
    if (match) summary = match;
  }
  if (summary === null) return { packages };
  return {
    upgradable: Number(summary[1]),
    newlyInstalled: Number(summary[2]),
    remove: Number(summary[3]),
    held: Number(summary[4]),
    packages,
  };
}

