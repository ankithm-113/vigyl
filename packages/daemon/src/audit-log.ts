/**
 * The audit log: who did what on this server, in a file that shows when it has
 * been edited.
 *
 * Fixes to the Month 10 guide's version, which must not come back:
 *   - It recorded `actor: licenseKey`, writing the licence key into a plain
 *     file. Actors here are owner keys, emails, device names, `api:<keyId>`,
 *     `webhook:<id>` or `system`, and every field is scrubbed for secrets
 *     (the licence key on disk, the process's registered secrets, and the
 *     logger's token patterns) before it is written.
 *   - It was plain JSONL in ~/.vigyl that anyone could edit without a trace.
 *     Here it lives in <workspace>/.vigyl/audit, 0600, and every entry carries
 *     `prev` (the previous entry's hash) and `hash` (sha256 of its own
 *     canonical JSON), so `vigyl audit verify` finds the first edited, deleted
 *     or reordered entry.
 *   - Its CSV export wrote cells as given, so a command such as
 *     `=HYPERLINK(...)` became a live formula in a spreadsheet. csvCell()
 *     neutralises that.
 *   - Metadata was not redacted or capped. Details are redacted and capped at
 *     1 KB.
 *
 * Honest limits: a hash chain with no secret only proves the file is
 * internally consistent. Someone who can write the files and recomputes every
 * later hash (and head.json) leaves no trace; for that, export the log to a
 * place they cannot write. What it does catch is the quiet edit, deletion or
 * reorder of an entry.
 *
 * Never throws into a caller through audit(): a full disk must not stop a
 * command from running. A failed write is logged.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { logger, redactSecrets } from './logger';
import { inferAuditAgent, isAgentId } from './agent-identity';

export const AUDIT_EVENT_TYPES = [
  'command_run',
  'approval_requested',
  'approval_granted',
  'approval_denied',
  'device_added',
  'device_revoked',
  'team_member_added',
  'team_member_removed',
  'saml_sign_in',
  'saml_sign_in_failed',
  'webhook_created',
  'webhook_deleted',
  'config_changed',
  'daemon_started',
  'daemon_stopped',
  // Month 12: every step of a CI heal (ci-heal.ts); detail.step says which.
  'ci_heal',
  // Month 13: one entry per runbook step, run or stopped (runbooks.ts).
  'runbook_step',
  // Month 13: an investigation asked for a tool or command that is not read-only.
  'investigation_refused',
  // Month 13: incidents and the stakeholder updates sent for them.
  'incident_opened',
  'incident_status_changed',
  'status_update_sent',
  // Month 15: a policy rule denied a request or required an approval (policy.ts).
  'policy_decision',
  // Month 15: a just-in-time grant; detail.step is requested, approved, denied, created, used, revoked or expired.
  'grant',
  // Month 15: `vigyl compliance export` wrote an evidence folder.
  'compliance_export',
  // Month 16: schedules (detail.event says which) and workflows, one entry per run and per step.
  'schedule',
  'workflow_run',
  'workflow_step',
  // Part 2: /remember and /forget (detail.event), the second opinion on a
  // destructive action, and a policy suggestion put to a person or applied.
  'memory_changed',
  'second_opinion',
  'policy_suggestion',
  // Part 2 feature 91: a shift handover; detail.step is drafted, edited, send_requested, sent or send_refused.
  'handover',
  // Part 2, features 85-90: detail.feature is previews, freeze, canary or deps; detail.step says what happened.
  'dev_workflow',
  // Part 2 features 97-102: a login-watch finding, a ban (detail.step proposed, applied,
  // removed, expired or refused), a port, firewall or config drift (detail.kind), and
  // suspicious content found in data given to a model (detail.kinds).
  'login_alert',
  'ip_ban',
  'drift',
  'injection_suspected',
  // Part 3 feature 128: one tool call through the MCP gateway (mcp-gateway.ts); detail.client is the key id.
  'mcp_gateway_call',
  // Part 3: an A2A task received (a2a-server.ts) or sent (a2a-client.ts), a delegation contract's
  // life (delegations.ts; detail.step), a hand-off to a coding agent, a SKILL.md imported as a draft.
  'a2a_task',
  'a2a_call',
  'delegation',
  'handoff',
  'skill_import',
  // Part 3, features 135-140: tokens minted, passports issued or revoked, step-up
  // checks, TOTP enrolment and NHI revocations; detail.step says which.
  'agent_identity',
  // Part 3 features 155-160: the guard's blocks and refusals, a task stopped at a limit,
  // an undo asked for or done, a durable run cancelled or resumed, and a clone-and-test.
  'guard_decision',
  'task_limit',
  'undo',
  'durable_run',
  'clone_test',
  // Part 3 (168-173): an autonomy change (detail.step: raise_requested, raise_proposed, raised, raise_refused,
  // raise_denied, lowered) or an autonomous action (detail.autonomous, level, rule); a game-day step.
  'autonomy',
  'gameday',
  // Part 3 feature 179: an agent purchase; detail.step is requested, refused, approved, paid, failed, denied or expired.
  'purchase',
  // Part 3 features 192-193: data residency or the approved-model list refused a model or tool call (governance.ts).
  'governance_decision',
] as const;

export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

export const AUDIT_OUTCOMES = ['success', 'failure', 'denied', 'pending'] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/** What a caller supplies; the log adds seq, at, prev and hash. */
export interface AuditInput {
  type: AuditEventType;
  /** Owner key, email, device name, api:<keyId>, webhook:<id> or system. Never a key. */
  actor: string;
  /** What was acted on: a command, a device id, a webhook id. */
  target?: string;
  outcome: AuditOutcome;
  detail?: Record<string, unknown>;
  /**
   * Part 3 feature 135: the agent that caused it (agent:<name>), beside the
   * human actor. When omitted the log infers it from the type
   * (agent-identity.ts inferAuditAgent); a value that is not an agent id is
   * dropped, never written.
   */
  agent?: string;
}

export interface AuditEntry {
  seq: number;
  at: string;
  type: AuditEventType;
  actor: string;
  /** Present only on entries an agent caused (part 3); older entries have none. */
  agent?: string;
  target: string;
  outcome: AuditOutcome;
  detail: Record<string, unknown>;
  prev: string;
  hash: string;
}

export const AUDIT_DIRNAME = 'audit';
export const DEFAULT_AUDIT_RETENTION_DAYS = 365;
export const MAX_DETAIL_BYTES = 1024;
const MAX_ACTOR_CHARS = 128;
const MAX_TARGET_CHARS = 256;
/** The `prev` of the very first entry. */
export const GENESIS_HASH = '0'.repeat(64);

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);
const REDACTED = '[REDACTED]';
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;

const FILE_PATTERN = new RegExp('^audit-([0-9]{4})-([0-9]{2})[.]jsonl$');

/**
 * Secrets the logger's patterns do not know the shape of. Built from strings:
 * escape sequences do not survive saving in this repo.
 */
const EXTRA_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // Team invite tokens (team.ts).
  [new RegExp('vgi_[A-Za-z0-9_-]{8,}', 'g'), 'vgi_' + REDACTED],
  [new RegExp('(Bearer )[A-Za-z0-9._~+/=-]{8,}', 'gi'), '$1' + REDACTED],
  // key=value or key: value on a command line or in a URL.
  [
    new RegExp('((?:api[_-]?key|token|secret|password|passwd|licen[cs]e[_-]?key)[ ]?[=:][ ]?)[^ &"' + "'" + ']+', 'gi'),
    '$1' + REDACTED,
  ],
];

/** Process-wide exact values to scrub (the daemon registers its config's keys). */
const registeredSecrets = new Set<string>();

/** Add exact values that must never appear in an entry. Values under 8 characters are ignored. */
export function registerAuditSecrets(values: ReadonlyArray<string | undefined>): void {
  for (const value of values) {
    if (typeof value === 'string' && value.length >= 8) registeredSecrets.add(value);
  }
}

/**
 * Part 3 feature 191: the reasoning trail (reasoning-trail.ts) stores what
 * led to an action and hands back a ref, written as detail.trailRef after the
 * detail is capped, so the cap can never cut it. Never throws into append.
 */
export type AuditTrailHook = (stateDir: string, input: AuditInput) => string | undefined;
let trailHook: AuditTrailHook | undefined;

export function setAuditTrailHook(hook: AuditTrailHook | undefined): void {
  trailHook = hook;
}

function withTrailRef(detail: Record<string, unknown>, stateDir: string, input: AuditInput): Record<string, unknown> {
  if (trailHook === undefined) return detail;
  let ref: string | undefined;
  try {
    ref = trailHook(stateDir, input);
  } catch (err) {
    logger.debug('Reasoning trail skipped', { reason: err instanceof Error ? err.message : String(err) });
  }
  return ref === undefined ? detail : { ...detail, trailRef: ref };
}

/** Tests only. */
export function clearAuditSecrets(): void {
  registeredSecrets.clear();
}

export function auditDir(stateDir: string): string {
  return path.join(stateDir, AUDIT_DIRNAME);
}

export function auditFileName(at: Date): string {
  const month = String(at.getUTCMonth() + 1).padStart(2, '0');
  return 'audit-' + at.getUTCFullYear() + '-' + month + '.jsonl';
}

/** JSON with object keys sorted at every level: the bytes the hash is taken over. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}';
}

/** sha256 over the canonical JSON of everything except `hash` itself. */
export function entryHash(entry: Omit<AuditEntry, 'hash'>): string {
  const { seq, at, type, actor, agent, target, outcome, detail, prev } = entry;
  // canonicalJson leaves out undefined keys, so an entry without an agent
  // hashes exactly as it did before agents existed: old logs still verify.
  return createHash('sha256')
    .update(canonicalJson({ seq, at, type, actor, agent, target, outcome, detail, prev }))
    .digest('hex');
}

function stripControl(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 ? ' ' : char;
  }
  return out;
}

function capChars(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max - 3) + '...';
}

/** A scrubber for one write: exact secrets first, then the known token shapes. */
function makeScrubber(secrets: readonly string[]): (value: string) => string {
  // Longest first, so a secret containing another is removed whole.
  const exact = [...new Set(secrets)].filter((s) => s.length >= 8).sort((a, b) => b.length - a.length);
  return (value: string): string => {
    let out = value;
    for (const secret of exact) out = out.split(secret).join(REDACTED);
    out = redactSecrets(out) as string;
    for (const [pattern, replacement] of EXTRA_SECRET_PATTERNS) out = out.replace(pattern, replacement);
    return out;
  };
}

/**
 * Month 15 (compliance-export.ts): the same scrubbing an entry gets on its
 * way into the log, for anything written out of it: the registered
 * secrets, these exact values, the logger's patterns and the ones above,
 * applied to every string (and key) of a value.
 */
export function scrubForExport(value: unknown, secrets: readonly string[] = []): unknown {
  const scrub = makeScrubber([...registeredSecrets, ...secrets]);
  return scrubDeep(redactSecrets(value), scrub);
}

function scrubDeep(value: unknown, scrub: (value: string) => string, depth = 0): unknown {
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' && !Number.isFinite(value) ? null : value;
  }
  if (depth > 8) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, scrub, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (typeof nested === 'function' || typeof nested === 'symbol' || nested === undefined) continue;
    out[scrub(key)] = scrubDeep(nested, scrub, depth + 1);
  }
  return out;
}

/** Redact, then cap at MAX_DETAIL_BYTES of JSON. A capped detail keeps a preview. */
export function prepareDetail(detail: Record<string, unknown> | undefined, scrub: (value: string) => string): Record<string, unknown> {
  if (detail === undefined) return {};
  // redactSecrets replaces whole values under keys such as token or password.
  const cleaned = scrubDeep(redactSecrets(detail), scrub) as Record<string, unknown>;
  const json = canonicalJson(cleaned);
  if (Buffer.byteLength(json, 'utf8') <= MAX_DETAIL_BYTES) return cleaned;
  let preview = json.slice(0, 900);
  while (Buffer.byteLength(canonicalJson({ truncated: true, preview }), 'utf8') > MAX_DETAIL_BYTES) {
    preview = preview.slice(0, preview.length - 50);
  }
  return { truncated: true, preview };
}

const EntrySchema = z.strictObject({
  seq: z.number().int().positive(),
  at: z.string().min(1),
  type: z.enum(AUDIT_EVENT_TYPES),
  actor: z.string(),
  agent: z.string().refine((value) => isAgentId(value)).optional(),
  target: z.string(),
  outcome: z.enum(AUDIT_OUTCOMES),
  detail: z.record(z.string(), z.unknown()),
  prev: z.string().regex(new RegExp('^[0-9a-f]{64}$')),
  hash: z.string().regex(new RegExp('^[0-9a-f]{64}$')),
});

/**
 * The chain's two ends, kept beside the files. The first end moves when
 * retention deletes a month; the last end catches entries cut off the tail.
 */
const HeadSchema = z.strictObject({
  firstSeq: z.number().int().positive(),
  firstPrev: z.string().regex(new RegExp('^[0-9a-f]{64}$')),
  lastSeq: z.number().int().min(0),
  lastHash: z.string().regex(new RegExp('^[0-9a-f]{64}$')),
  lastFile: z.string(),
});
type Head = z.infer<typeof HeadSchema>;

export interface AuditBreak {
  /** The sequence number where the chain stops holding. */
  seq: number;
  file: string;
  /** 1-based line in that file. */
  line: number;
  reason: string;
}

export interface AuditVerifyResult {
  ok: boolean;
  /** Entries that checked out before the first break (all of them when ok). */
  checked: number;
  files: string[];
  firstSeq: number;
  lastSeq: number;
  break?: AuditBreak;
}

export interface AuditFilter {
  type?: AuditEventType;
  /** Part 3: entries caused by this agent (agent:<name>). */
  agent?: string;
  actor?: string;
  /** Inclusive, epoch ms. */
  since?: number;
  /** Inclusive, epoch ms. */
  until?: number;
}

export interface AuditLogOptions {
  /** The workspace's .vigyl directory; entries go in its audit/ folder. */
  stateDir: string;
  now?: () => Date;
}

/** Sleep without an event loop turn, for the short lock wait only. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class AuditLog {
  readonly dir: string;
  private readonly stateDir: string;
  private readonly now: () => Date;

  constructor(options: AuditLogOptions) {
    this.stateDir = options.stateDir;
    this.dir = auditDir(options.stateDir);
    this.now = options.now ?? (() => new Date());
  }

  private get headPath(): string {
    return path.join(this.dir, 'head.json');
  }

  /** Month files, oldest first. */
  files(): string[] {
    try {
      return fs.readdirSync(this.dir).filter((name) => FILE_PATTERN.test(name)).sort();
    } catch {
      return [];
    }
  }

  /** Append one entry. Throws on an I/O failure; audit() is the never-throwing wrapper. */
  append(input: AuditInput): AuditEntry {
    this.ensureDir();
    return this.withLock(() => {
      const head = this.readHead() ?? this.recoverHead();
      const at = this.now();
      // Never write to a month before the last one: a clock that stepped back
      // must not put an entry in an older file, out of chain order.
      let file = auditFileName(at);
      if (head.lastFile !== '' && head.lastFile > file) file = head.lastFile;
      const scrub = makeScrubber([...registeredSecrets, ...this.licenceSecrets()]);
      const agent = input.agent !== undefined ? (isAgentId(input.agent) ? input.agent : undefined) : inferAuditAgent(input.type, input.detail);
      const body: Omit<AuditEntry, 'hash'> = {
        seq: head.lastSeq + 1,
        at: at.toISOString(),
        type: input.type,
        actor: capChars(stripControl(scrub(input.actor === '' ? 'system' : input.actor)), MAX_ACTOR_CHARS),
        ...(agent === undefined ? {} : { agent }),
        target: capChars(stripControl(scrub(input.target ?? '')), MAX_TARGET_CHARS),
        outcome: input.outcome,
        detail: withTrailRef(prepareDetail(input.detail, scrub), this.stateDir, input),
        prev: head.lastSeq === 0 ? head.firstPrev : head.lastHash,
      };
      const entry: AuditEntry = { ...body, hash: entryHash(body) };
      const target = path.join(this.dir, file);
      // O_APPEND: entries are only ever added at the end.
      const fd = fs.openSync(target, 'a', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(entry) + NL);
      } finally {
        fs.closeSync(fd);
      }
      fs.chmodSync(target, 0o600);
      this.writeHead({ ...head, lastSeq: entry.seq, lastHash: entry.hash, lastFile: file });
      return entry;
    });
  }

  /** Every readable entry, oldest first. Unreadable lines are skipped here; verify() reports them. */
  entries(): AuditEntry[] {
    const out: AuditEntry[] = [];
    for (const file of this.files()) {
      for (const raw of this.readLines(file)) {
        if (raw === '') continue;
        try {
          const parsed = EntrySchema.safeParse(JSON.parse(raw));
          if (parsed.success) out.push(parsed.data as AuditEntry);
        } catch {
          // Reported by verify().
        }
      }
    }
    return out;
  }

  list(filter: AuditFilter = {}): AuditEntry[] {
    return this.entries().filter((entry) => {
      if (filter.type !== undefined && entry.type !== filter.type) return false;
      if (filter.actor !== undefined && entry.actor !== filter.actor) return false;
      if (filter.agent !== undefined && entry.agent !== filter.agent) return false;
      const at = Date.parse(entry.at);
      if (filter.since !== undefined && !(at >= filter.since)) return false;
      if (filter.until !== undefined && !(at <= filter.until)) return false;
      return true;
    });
  }

  /** Recompute the chain and report the first place it breaks. Read-only. */
  verify(): AuditVerifyResult {
    const files = this.files();
    const head = this.readHead();
    let expectedSeq = head?.firstSeq ?? 1;
    let expectedPrev = head?.firstPrev ?? GENESIS_HASH;
    const firstSeq = expectedSeq;
    let checked = 0;
    const fail = (b: AuditBreak): AuditVerifyResult => ({
      ok: false,
      checked,
      files,
      firstSeq,
      lastSeq: expectedSeq - 1,
      break: b,
    });

    for (const file of files) {
      const lines = this.readLines(file);
      for (let index = 0; index < lines.length; index++) {
        const raw = lines[index] ?? '';
        const line = index + 1;
        // The split leaves one empty string after the final newline.
        if (raw === '' && index === lines.length - 1) continue;
        let parsed: AuditEntry;
        try {
          const result = EntrySchema.safeParse(JSON.parse(raw));
          if (!result.success) throw new Error('shape');
          parsed = result.data as AuditEntry;
        } catch {
          return fail({ seq: expectedSeq, file, line, reason: 'entry ' + expectedSeq + ' is unreadable or has been changed' });
        }
        if (parsed.seq !== expectedSeq) {
          const reason =
            parsed.seq > expectedSeq
              ? 'entry ' + expectedSeq + ' is missing (found ' + parsed.seq + ' where it should be)'
              : 'entries are out of order (found ' + parsed.seq + ' where ' + expectedSeq + ' should be)';
          return fail({ seq: expectedSeq, file, line, reason });
        }
        if (parsed.prev !== expectedPrev) {
          return fail({
            seq: expectedSeq,
            file,
            line,
            reason: 'entry ' + expectedSeq + ' does not follow the entry before it (one of them was changed or replaced)',
          });
        }
        if (entryHash(parsed) !== parsed.hash) {
          return fail({ seq: expectedSeq, file, line, reason: 'entry ' + expectedSeq + ' has been changed' });
        }
        checked += 1;
        expectedSeq += 1;
        expectedPrev = parsed.hash;
      }
    }

    if (head !== undefined && (head.lastSeq !== expectedSeq - 1 || (head.lastSeq > 0 && head.lastHash !== expectedPrev))) {
      const lastFile = files[files.length - 1] ?? head.lastFile;
      return fail({
        seq: expectedSeq,
        file: lastFile,
        line: lastFile === '' ? 0 : this.readLines(lastFile).filter((l) => l !== '').length + 1,
        reason:
          head.lastSeq > expectedSeq - 1
            ? 'entries ' + expectedSeq + ' to ' + head.lastSeq + ' are missing from the end of the log'
            : 'the log does not end where head.json says it does (last entry ' + head.lastSeq + ')',
      });
    }
    if (head === undefined && files.length > 0 && checked === 0) {
      return fail({ seq: 1, file: files[0] ?? '', line: 1, reason: 'the log is empty but its files exist' });
    }
    return { ok: true, checked, files, firstSeq, lastSeq: expectedSeq - 1 };
  }

  /**
   * Delete month files whose last day is more than `retentionDays` ago, never
   * the newest file. The chain's first end moves to the first entry kept, so
   * verify() still checks from there. Returns the files removed.
   */
  applyRetention(retentionDays: number): string[] {
    if (!(retentionDays > 0)) return [];
    const files = this.files();
    if (files.length <= 1) return [];
    const cutoff = this.now().getTime() - retentionDays * 24 * 60 * 60 * 1000;
    const newest = files[files.length - 1];
    const old = files.filter((name) => {
      if (name === newest) return false;
      const match = FILE_PATTERN.exec(name);
      if (match === null) return false;
      // The month ends where the next one begins.
      const monthEnd = Date.UTC(Number(match[1]), Number(match[2]), 1);
      return monthEnd <= cutoff;
    });
    if (old.length === 0) return [];
    return this.withLock(() => {
      const head = this.readHead() ?? this.recoverHead();
      for (const name of old) fs.rmSync(path.join(this.dir, name), { force: true });
      const first = this.firstEntry();
      if (first !== undefined) this.writeHead({ ...head, firstSeq: first.seq, firstPrev: first.prev });
      return old;
    });
  }

  // -------------------------------------------------------------------------

  private ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Windows ignores POSIX modes; chmod repairs an existing directory elsewhere.
    fs.chmodSync(this.dir, 0o700);
  }

  private readLines(file: string): string[] {
    try {
      return fs.readFileSync(path.join(this.dir, file), 'utf8').split(NL);
    } catch {
      return [];
    }
  }

  private firstEntry(): AuditEntry | undefined {
    for (const file of this.files()) {
      for (const raw of this.readLines(file)) {
        if (raw === '') continue;
        try {
          const parsed = EntrySchema.safeParse(JSON.parse(raw));
          return parsed.success ? (parsed.data as AuditEntry) : undefined;
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  private lastEntry(): { entry: AuditEntry; file: string } | undefined {
    const files = this.files();
    for (let f = files.length - 1; f >= 0; f--) {
      const file = files[f] ?? '';
      const lines = this.readLines(file);
      for (let i = lines.length - 1; i >= 0; i--) {
        const raw = lines[i] ?? '';
        if (raw === '') continue;
        try {
          const parsed = EntrySchema.safeParse(JSON.parse(raw));
          if (parsed.success) return { entry: parsed.data as AuditEntry, file };
        } catch {
          // Keep looking backwards; verify() reports the bad line.
        }
      }
    }
    return undefined;
  }

  private readHead(): Head | undefined {
    try {
      const parsed = HeadSchema.safeParse(JSON.parse(fs.readFileSync(this.headPath, 'utf8')));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  /** head.json missing or unreadable: rebuild it from the files, or start a new chain. */
  private recoverHead(): Head {
    const first = this.firstEntry();
    const last = this.lastEntry();
    if (first === undefined || last === undefined) {
      return { firstSeq: 1, firstPrev: GENESIS_HASH, lastSeq: 0, lastHash: GENESIS_HASH, lastFile: '' };
    }
    logger.warn('Audit log head.json was missing; rebuilt from the files', { lastSeq: last.entry.seq });
    return {
      firstSeq: first.seq,
      firstPrev: first.prev,
      lastSeq: last.entry.seq,
      lastHash: last.entry.hash,
      lastFile: last.file,
    };
  }

  private writeHead(head: Head): void {
    const temporary = this.headPath + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(head, null, 2), { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, this.headPath);
  }

  /** The licence key on disk, so it can never reach an entry even by accident. */
  private licenceSecrets(): string[] {
    try {
      const key = fs.readFileSync(path.join(this.stateDir, 'license.key'), 'utf8').trim();
      return key.length >= 8 ? [key] : [];
    } catch {
      return [];
    }
  }

  /**
   * One writer at a time across processes (the daemon and a `vigyl device add`
   * may both append), so two entries never claim the same seq.
   */
  private withLock<T>(work: () => T): T {
    this.ensureDir();
    const lock = path.join(this.dir, '.lock');
    const deadline = Date.now() + LOCK_WAIT_MS;
    let fd: number | undefined;
    while (fd === undefined) {
      try {
        fd = fs.openSync(lock, 'wx', 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
        } catch {
          // Gone already.
        }
        if (Date.now() > deadline) throw new Error('audit log is locked by another process');
        pause(10);
      }
    }
    try {
      return work();
    } finally {
      fs.closeSync(fd);
      fs.rmSync(lock, { force: true });
    }
  }
}

const logs = new Map<string, AuditLog>();

/**
 * Record one event under `stateDir` (the workspace's .vigyl). Never throws:
 * the audit log must not be the reason a command, sign-in or device change
 * fails. A failed write is logged.
 */
export function audit(stateDir: string, input: AuditInput): void {
  try {
    const key = path.resolve(stateDir);
    let log = logs.get(key);
    if (log === undefined) {
      log = new AuditLog({ stateDir: key });
      logs.set(key, log);
    }
    log.append(input);
  } catch (err) {
    logger.warn('Could not write the audit log', {
      type: input.type,
      reason: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Map a command's result status to an audit outcome. */
export function commandOutcome(status: string, isError = false): AuditOutcome {
  if (status === 'completed') return 'success';
  if (status === 'tool_result') return isError ? 'failure' : 'success';
  if (status === 'approval_required') return 'pending';
  if (status === 'failed' || status === 'error') return 'failure';
  return 'denied';
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

const FORMULA_STARTS = ['=', '+', '-', '@', TAB, CR];

/**
 * One CSV cell. A cell a spreadsheet would read as a formula (it starts with
 * = + - @, a tab or a carriage return) gets a leading single quote, so it is
 * shown as text; then the usual quoting.
 */
export function csvCell(value: unknown): string {
  let text = value === undefined || value === null ? '' : typeof value === 'string' ? value : canonicalJson(value);
  if (text.length > 0 && FORMULA_STARTS.includes(text.charAt(0))) text = "'" + text;
  if (text.includes('"') || text.includes(',') || text.includes(NL) || text.includes(CR)) {
    text = '"' + text.split('"').join('""') + '"';
  }
  return text;
}

/** agent (part 3) is last, so a reader of the older nine columns still lines up. */
export const CSV_COLUMNS = ['seq', 'at', 'type', 'actor', 'target', 'outcome', 'detail', 'prev', 'hash', 'agent'] as const;

export function toCsv(entries: readonly AuditEntry[]): string {
  const rows = [CSV_COLUMNS.join(',')];
  for (const entry of entries) rows.push(CSV_COLUMNS.map((column) => csvCell(entry[column])).join(','));
  return rows.join(CR + NL) + CR + NL;
}

export function toJsonl(entries: readonly AuditEntry[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join(NL) + (entries.length > 0 ? NL : '');
}

/** "2026-12-01" or a full ISO time. `endOfDay` makes a bare date inclusive for --until. */
export function parseAuditTime(value: string, endOfDay = false): number | undefined {
  const trimmed = value.trim();
  if (new RegExp('^[0-9]{4}-[0-9]{2}-[0-9]{2}$').test(trimmed)) {
    const start = Date.parse(trimmed + 'T00:00:00.000Z');
    if (!Number.isFinite(start)) return undefined;
    return endOfDay ? start + 24 * 60 * 60 * 1000 - 1 : start;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function isAuditEventType(value: string): value is AuditEventType {
  return (AUDIT_EVENT_TYPES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// config_changed: which keys moved since the daemon last started
// ---------------------------------------------------------------------------

const ConfigStateSchema = z.strictObject({
  salt: z.string().regex(new RegExp('^[0-9a-f]{64}$')),
  keys: z.record(z.string(), z.string()),
});

/** Dotted keys two levels deep (monitor.cpu_percent); arrays are one value. */
function flattenConfig(config: Record<string, unknown>): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [key, value] of Object.entries(config)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [inner, nested] of Object.entries(value as Record<string, unknown>)) out.set(key + '.' + inner, nested);
    } else {
      out.set(key, value);
    }
  }
  return out;
}

/**
 * The config keys whose values changed since the last call, by salted
 * fingerprint: the state file holds no value, only sha256(salt + value), so
 * the audit log can say "openai.api_key changed" without either copy of the
 * key being kept. The first call records a baseline and returns [].
 */
export function configChangedKeys(stateDir: string, config: object): string[] {
  const file = path.join(auditDir(stateDir), 'config-state.json');
  let previous: z.infer<typeof ConfigStateSchema> | undefined;
  try {
    const parsed = ConfigStateSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (parsed.success) previous = parsed.data;
  } catch {
    previous = undefined;
  }
  const salt = previous?.salt ?? randomBytes(32).toString('hex');
  const keys: Record<string, string> = {};
  for (const [key, value] of flattenConfig(config as Record<string, unknown>)) {
    keys[key] = createHash('sha256').update(salt + canonicalJson(value ?? null)).digest('hex');
  }
  const changed: string[] = [];
  if (previous !== undefined) {
    for (const key of new Set([...Object.keys(previous.keys), ...Object.keys(keys)])) {
      if (previous.keys[key] !== keys[key]) changed.push(key);
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({ salt, keys }, null, 2), { mode: 0o600 });
  fs.chmodSync(temporary, 0o600);
  fs.renameSync(temporary, file);
  return changed.sort();
}

// ---------------------------------------------------------------------------
// Daemon helpers: each daemon.ts site is one call
// ---------------------------------------------------------------------------

const SECRET_NAME = new RegExp('(key|token|secret|password)$', 'i');

/** String values under secret-looking keys anywhere in the config, and secret-looking env vars. */
export function secretValues(config: unknown, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const walk = (value: unknown, key: string | undefined, depth: number): void => {
    if (depth > 6) return;
    if (typeof value === 'string') {
      if (key !== undefined && SECRET_NAME.test(key)) out.push(value);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, key, depth + 1);
      return;
    }
    for (const [inner, nested] of Object.entries(value as Record<string, unknown>)) walk(nested, inner, depth + 1);
  };
  walk(config, undefined, 0);
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && SECRET_NAME.test(name)) out.push(value);
  }
  return out;
}

/**
 * At daemon start: register the config's secrets for scrubbing, apply
 * retention, record which config keys changed since the last start, then
 * daemon_started. Never throws.
 */
export function auditDaemonStarted(
  stateDir: string,
  config: { audit?: { retention_days?: number } },
  version: string,
): void {
  try {
    registerAuditSecrets(secretValues(config));
    const removed = new AuditLog({ stateDir }).applyRetention(config.audit?.retention_days ?? DEFAULT_AUDIT_RETENTION_DAYS);
    const changed = configChangedKeys(stateDir, config);
    if (changed.length > 0) {
      audit(stateDir, { type: 'config_changed', actor: 'system', target: 'config', outcome: 'success', detail: { keys: changed } });
    }
    audit(stateDir, {
      type: 'daemon_started',
      actor: 'system',
      outcome: 'success',
      detail: { version, ...(removed.length === 0 ? {} : { retentionRemoved: removed }) },
    });
  } catch (err) {
    logger.warn('Audit log start-up step failed', { reason: err instanceof Error ? err.message : String(err) });
  }
}

/** The fields of a command result the audit log keeps. Structural, so daemon.ts types fit. */
export interface AuditableResult {
  status: string;
  command?: string;
  tool?: string;
  exitCode?: number;
  attempts?: number;
  isError?: boolean;
  reason?: string;
  commandId?: string;
}

/** command_run for one finished request (run, refused, failed, or a tool answer). */
export function auditCommandResult(
  stateDir: string,
  owner: string | number | undefined,
  userMessage: string,
  result: AuditableResult,
  agent?: string,
): void {
  const reason = result.status === 'rejected' || result.status === 'error' ? result.reason : undefined;
  audit(stateDir, {
    type: 'command_run',
    actor: owner === undefined ? 'system' : String(owner),
    // A schedule's or a workflow's request names its own agent; otherwise inferred from the entry.
    ...(agent === undefined ? {} : { agent }),
    target: result.command ?? result.tool ?? userMessage,
    outcome: commandOutcome(result.status, result.isError === true),
    detail: {
      status: result.status,
      ...(result.tool === undefined ? {} : { tool: result.tool }),
      ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
      ...(result.attempts === undefined ? {} : { attempts: result.attempts }),
      ...(result.commandId === undefined ? {} : { commandId: result.commandId }),
      ...(reason === undefined ? {} : { reason: capChars(reason, 200) }),
    },
  });
}

/**
 * Month 16: a short, one-way reference to an approval id, written in the
 * detail of approval_requested and of its decision so analytics can pair
 * them. The id itself is a live handle until it is used; the reference is not.
 */
export function approvalRef(approvalId: string): string {
  return createHash('sha256').update('vigyl-approval:' + approvalId).digest('hex').slice(0, 16);
}

/** approval_requested / approval_granted / approval_denied. */
export function auditApproval(
  stateDir: string,
  type: 'approval_requested' | 'approval_granted' | 'approval_denied',
  owner: string | number | undefined,
  target: string,
  outcome: AuditOutcome,
  detail: Record<string, unknown> = {},
  agent?: string,
): void {
  audit(stateDir, { type, actor: owner === undefined ? 'system' : String(owner), target, outcome, detail, ...(agent === undefined ? {} : { agent }) });
}
