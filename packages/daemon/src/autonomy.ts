/**
 * Autonomy levels (part 3, feature 168), per service and action type.
 *
 *   L0  observe only: Vigyl proposes nothing for the service; a person's own request still asks
 *   L1  suggest: today's behaviour, everything that is not a read asks (the default, everywhere)
 *   L2  act on safe things: the low-risk allow-list (SAFE_ACTION_TYPES) runs without asking, then notifies
 *   L3  act and notify: L2, plus the action types in the operator's per-service act_on list
 *   L4  full autonomy within limits: any non-destructive action within the hourly limit
 *
 * The rules this file enforces (each one has its own test):
 *
 *   - Destructive actions ALWAYS need a person, at every level. decideAutonomy checks it first,
 *     and the store refuses to keep a level above L1 for the destructive action type at all.
 *   - The default is L1. A level above L1 is only ever applied by approveChange, which needs an
 *     admin (and step-up when autonomy.step_up is on). Nothing in this file raises a level by itself.
 *   - A level can only WAIVE the gate's plain "this is a write" reasons (WRITE_REASONS). Any other
 *     reason (policy, two-person, step-up, injection, low confidence, guardrails, second opinion,
 *     the error budget, change risk, operator keywords, an untrusted plugin) keeps the approval.
 *     Policy deny, mcp_access and the blocklist refuse before this is ever consulted.
 *   - An autonomous action is audited as autonomous, with the level and the rule that allowed it
 *     (autonomyAuditDetail).
 *
 * State lives in <workspace>/.vigyl/autonomy.json, mode 0600. A file that does not parse is
 * treated as "everything at L1", the safe reading.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

import { ALWAYS_APPROVE, type McpTool, type McpToolCall } from './mcp-guy';

export const AUTONOMY_FILENAME = 'autonomy.json';
export const AUTONOMY_LEVELS = [0, 1, 2, 3, 4] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];
export const DEFAULT_AUTONOMY_LEVEL: AutonomyLevel = 1;

export const LEVEL_NAMES: Record<AutonomyLevel, string> = {
  0: 'L0 observe only',
  1: 'L1 suggest',
  2: 'L2 act on safe things',
  3: 'L3 act and notify',
  4: 'L4 full autonomy within limits',
};

export const ACTION_TYPES = [
  'read',
  'restart_stateless',
  'restart',
  'cache_clear',
  'log_rotate',
  'ci_retry',
  'scale',
  'deploy',
  'write',
  'destructive',
] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

/** L2's allow-list: low-risk writes that are safe to repeat. */
export const SAFE_ACTION_TYPES: ReadonlySet<ActionType> = new Set<ActionType>(['restart_stateless', 'cache_clear', 'log_rotate', 'ci_retry']);

/** Action types a level above L1 can never be stored for. */
export const NEVER_AUTONOMOUS: ReadonlySet<ActionType> = new Set<ActionType>(['read', 'destructive']);

/**
 * The tool gate's reasons that only say "this call writes" (mcp-guy.ts toolGate). These, and
 * nothing else, are what a level may waive. A test pins them to toolGate's exact wording.
 */
export const WRITE_REASONS: readonly string[] = ['Vigyl always asks before this tool', 'the tool is not read-only'];

export const DEFAULT_MAX_ACTIONS_PER_HOUR = 5;
export const DEFAULT_MIN_CONFIDENCE = 0.8;
export const CHANGE_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_OUTCOMES = 2000;
export const MAX_RUNS = 2000;
export const MAX_PENDING = 100;

export const SERVICE_NAME_PATTERN = new RegExp('^[a-z0-9][a-z0-9._/-]{0,63}$');
export const CHANGE_ID_PATTERN = new RegExp('^au_[0-9a-f]{8}$');

// ---------------------------------------------------------------------------
// Classifying a tool call
// ---------------------------------------------------------------------------

/**
 * Names that mean "this removes, ends or overwrites something". Over-matching is the safe
 * direction: a match makes the action destructive, and destructive always asks.
 */
const DESTRUCTIVE_NAME = new RegExp(
  '(delete|destroy|drop|flush|terminate|purge|wipe|truncate|erase|remove|prune|evict|revoke|rollback|restore|reset|force|kill|ban|kick|stop|shutdown|power_?off|deallocate|abort|promote_full|uninstall|detach|(^|_)rm($|_)|(^|_)all($|_)|_down$)',
  'i',
);
const RESTART_NAME = new RegExp('(restart|reload|reboot|bounce)', 'i');
const CACHE_NAME = new RegExp('((clear|invalidate)_?cache|cache_?(clear|invalidate))', 'i');
const LOG_ROTATE_NAME = new RegExp('(log_?rotat|rotate_?logs?)', 'i');
const CI_RETRY_NAME = new RegExp('((rerun|retry|re_run)_?(failed_)?(job|jobs|workflow|run|pipeline|build|check)s?)', 'i');
const SCALE_NAME = new RegExp('scale', 'i');
const DEPLOY_NAME = new RegExp('(deploy|rollout|release|publish|sync|apply|upgrade|promote|_up$)', 'i');

const SERVICE_ARG_KEYS = ['service', 'deployment', 'container', 'app', 'workload'] as const;

export function normalizeService(value: string): string | undefined {
  const lower = value.trim().toLowerCase();
  return SERVICE_NAME_PATTERN.test(lower) ? lower : undefined;
}

/** The service a call acts on: a service-like argument, else the MCP server it goes to. */
export function serviceOf(call: McpToolCall): string {
  const args = (call.args ?? {}) as Record<string, unknown>;
  for (const key of SERVICE_ARG_KEYS) {
    const value = args[key];
    if (typeof value === 'string') {
      const name = normalizeService(value);
      if (name !== undefined) return name;
    }
  }
  return normalizeService(call.serverId) ?? 'unknown';
}

export interface ToolAction {
  service: string;
  actionType: ActionType;
  destructive: boolean;
}

/**
 * The action type of a tool call. Destructive is decided first, from the tool's own declaration
 * OR its name, and wins over everything; reads only when the tool says it is read-only and
 * nothing about it looks destructive.
 */
export function classifyToolAction(tool: McpTool | undefined, call: McpToolCall, stateless: (service: string) => boolean): ToolAction {
  const service = serviceOf(call);
  const name = call.tool;
  if (tool?.destructive === true || DESTRUCTIVE_NAME.test(name)) return { service, actionType: 'destructive', destructive: true };
  // A tool Vigyl always asks before is never a read, whatever it says about itself.
  if (tool !== undefined && tool.readOnly === true && tool.plugin !== true && tool.remote !== true && !ALWAYS_APPROVE.has(name)) return { service, actionType: 'read', destructive: false };
  if (RESTART_NAME.test(name)) return { service, actionType: stateless(service) ? 'restart_stateless' : 'restart', destructive: false };
  if (CACHE_NAME.test(name)) return { service, actionType: 'cache_clear', destructive: false };
  if (LOG_ROTATE_NAME.test(name)) return { service, actionType: 'log_rotate', destructive: false };
  if (CI_RETRY_NAME.test(name)) return { service, actionType: 'ci_retry', destructive: false };
  if (SCALE_NAME.test(name)) return { service, actionType: 'scale', destructive: false };
  if (DEPLOY_NAME.test(name)) return { service, actionType: 'deploy', destructive: false };
  return { service, actionType: 'write', destructive: false };
}

// ---------------------------------------------------------------------------
// THE decision
// ---------------------------------------------------------------------------

export interface AutonomyCheck {
  service: string;
  actionType: ActionType;
  /** Destructive by the tool, its name, or Vigyl's own checks. */
  destructive: boolean;
  level: AutonomyLevel;
  /** Every reason the existing checks produced for this call, in full. */
  reasons: readonly string[];
  /** A two-person rule matches this call. */
  twoPerson: boolean;
  /** Step-up is required for this call (autonomy.step_up_for, or a guardrail asking for it). */
  stepUp: boolean;
  /** Something in the arguments matches the command blocklist. */
  blocklisted: boolean;
  /** A person asked (not a schedule, a workflow, an API key, a webhook or another agent). */
  requesterIsPerson: boolean;
  unattended: boolean;
  /** The model's confidence, when it gave one. */
  confidence?: number;
  minConfidence: number;
  /** The operator's per-service L3 list (config, not chat). */
  actOn: readonly ActionType[];
  runsLastHour: number;
  maxPerHour: number;
}

export type AutonomyVerdict =
  | { act: 'ask'; why: string }
  | { act: 'autonomous'; level: AutonomyLevel; rule: string };

export const DESTRUCTIVE_ALWAYS_ASKS = 'destructive actions always ask a person, at every autonomy level';

/** The reasons a level may not waive. Empty means only "this is a write" was said. */
export function holdingReasons(reasons: readonly string[]): string[] {
  return reasons.filter((reason) => !WRITE_REASONS.includes(reason));
}

/**
 * May this call skip its approval? Only when the level and the action type allow it AND no other
 * rule added a reason. Every "no" says why, for the approval card.
 */
export function decideAutonomy(check: AutonomyCheck): AutonomyVerdict {
  if (check.destructive || check.actionType === 'destructive') return { act: 'ask', why: DESTRUCTIVE_ALWAYS_ASKS };
  if (check.actionType === 'read') return { act: 'ask', why: 'autonomy only applies to writes' };
  if (check.level < 2) return { act: 'ask', why: LEVEL_NAMES[check.level] + ' for ' + check.service + ' / ' + check.actionType };
  if (check.blocklisted) return { act: 'ask', why: 'the command blocklist matches its arguments' };
  const holding = holdingReasons(check.reasons);
  if (holding.length > 0) return { act: 'ask', why: 'another check asked for a person: ' + holding.join('; ') };
  if (check.twoPerson) return { act: 'ask', why: 'a two-person rule matches it' };
  if (check.stepUp) return { act: 'ask', why: 'it needs step-up' };
  if (check.unattended) return { act: 'ask', why: 'a schedule or workflow started it' };
  if (!check.requesterIsPerson) return { act: 'ask', why: 'it was not asked for by a person' };
  if (check.confidence !== undefined && !(check.confidence >= check.minConfidence)) {
    return { act: 'ask', why: 'the model was not confident enough (' + check.confidence + ')' };
  }
  if (!(check.runsLastHour < check.maxPerHour)) return { act: 'ask', why: 'over the limit of ' + check.maxPerHour + ' autonomous actions an hour for ' + check.service };
  if (SAFE_ACTION_TYPES.has(check.actionType)) {
    return { act: 'autonomous', level: check.level, rule: 'L' + check.level + ' allows the safe action ' + check.actionType + ' on ' + check.service };
  }
  if (check.level >= 3 && check.actOn.includes(check.actionType)) {
    return { act: 'autonomous', level: check.level, rule: 'L' + check.level + ': ' + check.actionType + ' is in the act_on list for ' + check.service };
  }
  if (check.level === 4) {
    return { act: 'autonomous', level: 4, rule: 'L4 allows any non-destructive action on ' + check.service + ' within the limit' };
  }
  return { act: 'ask', why: LEVEL_NAMES[check.level] + ' does not cover ' + check.actionType + ' on ' + check.service };
}

/** What the audit entry of an autonomous action carries. */
export function autonomyAuditDetail(verdict: { level: AutonomyLevel; rule: string }, action: ToolAction): Record<string, unknown> {
  return { autonomous: true, level: 'L' + verdict.level, rule: verdict.rule, service: action.service, action_type: action.actionType };
}

/** At L0 nothing is proposed for the service; at L1 and above it may be. */
export function mayPropose(level: AutonomyLevel): boolean {
  return level >= 1;
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

const LevelSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
const ActionSchema = z.enum(ACTION_TYPES);

const LevelEntrySchema = z
  .object({
    service: z.string().regex(SERVICE_NAME_PATTERN),
    action: ActionSchema,
    level: LevelSchema,
    set_by: z.string().max(200),
    set_at: z.string().max(40),
    via: z.enum(['manual', 'earned_trust', 'lowered']),
    approved_by: z.string().max(200).optional(),
    note: z.string().max(500).optional(),
  })
  .strict();
export type LevelEntry = z.infer<typeof LevelEntrySchema>;

const EvidenceSchema = z
  .object({
    successes: z.number().int().nonnegative(),
    rollbacks: z.number().int().nonnegative(),
    failures: z.number().int().nonnegative(),
    since: z.string().max(40),
    refs: z.array(z.string().max(200)).max(20),
  })
  .strict();
export type TrustEvidence = z.infer<typeof EvidenceSchema>;

const PendingSchema = z
  .object({
    id: z.string().regex(CHANGE_ID_PATTERN),
    service: z.string().regex(SERVICE_NAME_PATTERN),
    action: ActionSchema,
    from: LevelSchema,
    to: LevelSchema,
    requested_by: z.string().max(200),
    requested_at: z.string().max(40),
    expires_at: z.string().max(40),
    source: z.enum(['manual', 'earned_trust']),
    evidence: EvidenceSchema.optional(),
  })
  .strict();
export type PendingChange = z.infer<typeof PendingSchema>;

export const OUTCOME_KINDS = ['success', 'rollback', 'failure', 'incident'] as const;
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

const OutcomeSchema = z
  .object({
    service: z.string().regex(SERVICE_NAME_PATTERN),
    action: ActionSchema,
    at: z.string().max(40),
    kind: z.enum(OUTCOME_KINDS),
    ref: z.string().max(200).optional(),
  })
  .strict();
export type Outcome = z.infer<typeof OutcomeSchema>;

const RunSchema = z.object({ service: z.string().regex(SERVICE_NAME_PATTERN), action: ActionSchema, at: z.string().max(40) }).strict();
export type AutonomousRun = z.infer<typeof RunSchema>;

const FileSchema = z
  .object({
    version: z.literal(1),
    levels: z.array(LevelEntrySchema).max(2000),
    pending: z.array(PendingSchema).max(MAX_PENDING),
    outcomes: z.array(OutcomeSchema).max(MAX_OUTCOMES),
    runs: z.array(RunSchema).max(MAX_RUNS),
  })
  .strict();
export type AutonomyFile = z.infer<typeof FileSchema>;

function emptyFile(): AutonomyFile {
  return { version: 1, levels: [], pending: [], outcomes: [], runs: [] };
}

export function autonomyPath(stateDir: string): string {
  return path.join(stateDir, AUTONOMY_FILENAME);
}

export interface AutonomyStoreOptions {
  stateDir: string;
  now?: () => number;
}

export type ChangeResult =
  | { status: 'applied'; entry: LevelEntry }
  | { status: 'pending'; change: PendingChange }
  | { status: 'unchanged'; level: AutonomyLevel }
  | { status: 'refused'; reason: string };

export interface ApproveInput {
  by: string;
  /** An admin or the machine owner, checked by the caller against the team. */
  isAdmin: boolean;
  /** 'ok' when step-up passed, 'missing' when it was needed and not done, 'not_required' otherwise. */
  stepUp: 'ok' | 'missing' | 'not_required';
}

export class AutonomyStore {
  readonly file: string;
  private readonly now: () => number;
  /** Set when the file on disk did not parse; everything reads as L1 and nothing is written over it. */
  invalid: string | undefined;

  constructor(options: AutonomyStoreOptions) {
    this.file = autonomyPath(options.stateDir);
    this.now = options.now ?? Date.now;
  }

  load(): AutonomyFile {
    this.invalid = undefined;
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return emptyFile();
    }
    try {
      const parsed = FileSchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
      this.invalid = parsed.error.issues.map((issue) => issue.path.join('.') + ': ' + issue.message).slice(0, 5).join('; ');
    } catch (err) {
      this.invalid = err instanceof Error ? err.message : String(err);
    }
    return emptyFile();
  }

  private save(data: AutonomyFile): void {
    if (this.invalid !== undefined) throw new Error(AUTONOMY_FILENAME + ' is invalid (' + this.invalid + '); fix or remove it first.');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.' + randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + String.fromCharCode(10), { mode: 0o600 });
    try {
      fs.chmodSync(temporary, 0o600);
    } catch {
      // Windows: mode bits do not apply.
    }
    fs.renameSync(temporary, this.file);
  }

  private mutate<T>(change: (data: AutonomyFile) => T): T {
    const data = this.load();
    const result = change(data);
    this.save(data);
    return result;
  }

  /** The level for a service and action type. Destructive and read are always L1. */
  levelOf(service: string, action: ActionType): AutonomyLevel {
    if (NEVER_AUTONOMOUS.has(action)) return DEFAULT_AUTONOMY_LEVEL;
    const data = this.load();
    const entry = data.levels.find((candidate) => candidate.service === service && candidate.action === action);
    if (entry === undefined) return DEFAULT_AUTONOMY_LEVEL;
    return entry.level;
  }

  levels(): LevelEntry[] {
    return this.load().levels;
  }

  pending(): PendingChange[] {
    const now = this.now();
    return this.load().pending.filter((change) => Date.parse(change.expires_at) > now);
  }

  outcomes(): Outcome[] {
    return this.load().outcomes;
  }

  /**
   * A person (or earned trust) asks for a level. Lowering, and going back up to L1, apply at once:
   * both only restrict. Anything above L1 becomes a pending change for an admin to approve.
   */
  request(input: { service: string; action: ActionType; level: AutonomyLevel; by: string; source?: 'manual' | 'earned_trust'; evidence?: TrustEvidence }): ChangeResult {
    const service = normalizeService(input.service);
    if (service === undefined) return { status: 'refused', reason: 'not a service name: ' + input.service };
    if (!(ACTION_TYPES as readonly string[]).includes(input.action)) return { status: 'refused', reason: 'not an action type: ' + input.action };
    if (!(AUTONOMY_LEVELS as readonly number[]).includes(input.level)) return { status: 'refused', reason: 'not a level: ' + input.level };
    if (NEVER_AUTONOMOUS.has(input.action) && input.level > 1) {
      return { status: 'refused', reason: input.action === 'destructive' ? DESTRUCTIVE_ALWAYS_ASKS : 'reads need no autonomy level' };
    }
    const current = this.levelOf(service, input.action);
    if (input.level === current) return { status: 'unchanged', level: current };
    const at = new Date(this.now()).toISOString();
    if (input.level < current || input.level <= DEFAULT_AUTONOMY_LEVEL) {
      return this.mutate((data) => {
        const entry: LevelEntry = { service, action: input.action, level: input.level, set_by: input.by, set_at: at, via: input.level < current ? 'lowered' : 'manual' };
        data.levels = data.levels.filter((candidate) => !(candidate.service === service && candidate.action === input.action));
        if (input.level !== DEFAULT_AUTONOMY_LEVEL) data.levels.push(entry);
        // A pending raise from the old level is stale now.
        data.pending = data.pending.filter((change) => !(change.service === service && change.action === input.action));
        return { status: 'applied' as const, entry };
      });
    }
    return this.mutate((data) => {
      const now = this.now();
      data.pending = data.pending.filter((change) => Date.parse(change.expires_at) > now && !(change.service === service && change.action === input.action));
      if (data.pending.length >= MAX_PENDING) return { status: 'refused' as const, reason: 'too many pending autonomy changes' };
      const change: PendingChange = {
        id: 'au_' + randomBytes(4).toString('hex'),
        service,
        action: input.action,
        from: current,
        to: input.level,
        requested_by: input.by,
        requested_at: at,
        expires_at: new Date(now + CHANGE_TTL_MS).toISOString(),
        source: input.source ?? 'manual',
        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
      };
      data.pending.push(change);
      return { status: 'pending' as const, change };
    });
  }

  /** The only place a level above L1 is ever applied. */
  approve(id: string, input: ApproveInput): ChangeResult {
    if (!CHANGE_ID_PATTERN.test(id)) return { status: 'refused', reason: 'not a change id: ' + id };
    if (!input.isAdmin) return { status: 'refused', reason: 'only an admin can raise an autonomy level' };
    if (input.stepUp === 'missing') return { status: 'refused', reason: 'raising an autonomy level needs step-up first' };
    const data = this.load();
    const change = data.pending.find((candidate) => candidate.id === id);
    if (change === undefined) return { status: 'refused', reason: 'no pending autonomy change ' + id };
    if (!(Date.parse(change.expires_at) > this.now())) return { status: 'refused', reason: 'autonomy change ' + id + ' expired' };
    if (this.levelOf(change.service, change.action) !== change.from) return { status: 'refused', reason: 'the level changed since ' + id + ' was asked for; ask again' };
    if (NEVER_AUTONOMOUS.has(change.action)) return { status: 'refused', reason: DESTRUCTIVE_ALWAYS_ASKS };
    return this.mutate((fresh) => {
      const at = new Date(this.now()).toISOString();
      const entry: LevelEntry = {
        service: change.service,
        action: change.action,
        level: change.to,
        set_by: change.requested_by,
        set_at: at,
        via: change.source === 'earned_trust' ? 'earned_trust' : 'manual',
        approved_by: input.by,
      };
      fresh.levels = fresh.levels.filter((candidate) => !(candidate.service === change.service && candidate.action === change.action));
      fresh.levels.push(entry);
      fresh.pending = fresh.pending.filter((candidate) => candidate.id !== id);
      return { status: 'applied' as const, entry };
    });
  }

  deny(id: string): boolean {
    if (!CHANGE_ID_PATTERN.test(id)) return false;
    return this.mutate((data) => {
      const before = data.pending.length;
      data.pending = data.pending.filter((candidate) => candidate.id !== id);
      return data.pending.length !== before;
    });
  }

  /** One step down, never below L1 (L0 is only ever a person's choice). Undefined when already at L1 or below. */
  lowerOneStep(service: string, action: ActionType, by: string, note: string): LevelEntry | undefined {
    const current = this.levelOf(service, action);
    if (current <= DEFAULT_AUTONOMY_LEVEL) return undefined;
    const level = (current - 1) as AutonomyLevel;
    return this.mutate((data) => {
      const entry: LevelEntry = { service, action, level, set_by: by, set_at: new Date(this.now()).toISOString(), via: 'lowered', note: note.slice(0, 500) };
      data.levels = data.levels.filter((candidate) => !(candidate.service === service && candidate.action === action));
      if (level !== DEFAULT_AUTONOMY_LEVEL) data.levels.push(entry);
      data.pending = data.pending.filter((change) => !(change.service === service && change.action === action));
      return entry;
    });
  }

  recordOutcome(outcome: Outcome): void {
    if (normalizeService(outcome.service) !== outcome.service) return;
    this.mutate((data) => {
      data.outcomes.push(outcome);
      if (data.outcomes.length > MAX_OUTCOMES) data.outcomes.splice(0, data.outcomes.length - MAX_OUTCOMES);
    });
  }

  recordRun(service: string, action: ActionType): void {
    if (normalizeService(service) !== service) return;
    this.mutate((data) => {
      data.runs.push({ service, action, at: new Date(this.now()).toISOString() });
      if (data.runs.length > MAX_RUNS) data.runs.splice(0, data.runs.length - MAX_RUNS);
    });
  }

  runsLastHour(service: string): number {
    const since = this.now() - 60 * 60 * 1000;
    return this.load().runs.filter((run) => run.service === service && Date.parse(run.at) > since).length;
  }

  /** Autonomous runs on a service since a time, newest first: earned trust blames these. */
  runsSince(service: string, sinceMs: number): AutonomousRun[] {
    return this.load().runs.filter((run) => run.service === service && Date.parse(run.at) >= sinceMs).reverse();
  }
}

// ---------------------------------------------------------------------------
// Showing it: /autonomy and `vigyl autonomy`
// ---------------------------------------------------------------------------

export type AutonomyCommand =
  | { action: 'show'; service?: string }
  | { action: 'set'; service: string; actionType: ActionType; level: AutonomyLevel }
  | { action: 'approve'; id: string }
  | { action: 'deny'; id: string }
  | { action: 'usage'; message: string };

export const AUTONOMY_USAGE =
  'Usage: /autonomy (levels and pending changes), /autonomy <service>, /autonomy set <service> <action> L0-L4, /autonomy approve <id>, /autonomy deny <id>. Action types: ' +
  ACTION_TYPES.filter((type) => !NEVER_AUTONOMOUS.has(type)).join(', ') + '. Destructive actions always ask.';

export function parseLevel(text: string): AutonomyLevel | undefined {
  const match = new RegExp('^[lL]?([0-4])$').exec(text.trim());
  if (match === null) return undefined;
  return Number(match[1]) as AutonomyLevel;
}

export function parseAutonomyCommand(text: string): AutonomyCommand | undefined {
  const words = text.trim().split(new RegExp('[ ]+')).filter((word) => word !== '');
  if (words[0]?.toLowerCase() !== '/autonomy') return undefined;
  const verb = words[1]?.toLowerCase();
  if (verb === undefined) return { action: 'show' };
  if (verb === 'set') {
    const service = words[2] === undefined ? undefined : normalizeService(words[2]);
    const actionType = words[3]?.toLowerCase();
    const level = words[4] === undefined ? undefined : parseLevel(words[4]);
    if (service === undefined || actionType === undefined || !(ACTION_TYPES as readonly string[]).includes(actionType) || level === undefined || words.length > 5) {
      return { action: 'usage', message: AUTONOMY_USAGE };
    }
    return { action: 'set', service, actionType: actionType as ActionType, level };
  }
  if (verb === 'approve' || verb === 'deny') {
    const id = words[2];
    if (id === undefined || !CHANGE_ID_PATTERN.test(id) || words.length > 3) return { action: 'usage', message: AUTONOMY_USAGE };
    return { action: verb, id };
  }
  if (words.length === 2) {
    const service = normalizeService(words[1] ?? '');
    if (service !== undefined) return { action: 'show', service };
  }
  return { action: 'usage', message: AUTONOMY_USAGE };
}

export function formatAutonomy(store: AutonomyStore, service?: string): string {
  const NL = String.fromCharCode(10);
  const lines: string[] = ['Autonomy: everything is ' + LEVEL_NAMES[1] + ' unless listed. Destructive actions always ask a person.'];
  if (store.invalid !== undefined) lines.push('autonomy.json is invalid, so everything is L1: ' + store.invalid);
  const levels = store.levels().filter((entry) => service === undefined || entry.service === service);
  if (levels.length === 0) lines.push(service === undefined ? 'No service has a level other than L1.' : service + ': every action type at L1.');
  for (const entry of levels) {
    lines.push('- ' + entry.service + ' / ' + entry.action + ': ' + LEVEL_NAMES[entry.level] + ' (' + entry.via + ' by ' + entry.set_by + (entry.approved_by === undefined ? '' : ', approved by ' + entry.approved_by) + ')');
  }
  const pending = store.pending().filter((change) => service === undefined || change.service === service);
  for (const change of pending) {
    lines.push('Pending ' + change.id + ': ' + change.service + ' / ' + change.action + ' L' + change.from + ' to L' + change.to + ' (' + (change.source === 'earned_trust' ? 'proposed by earned trust' : 'asked by ' + change.requested_by) + '). An admin approves with /autonomy approve ' + change.id + '.');
  }
  return lines.join(NL);
}

/** The short label for an approval card or the server screen. */
export function levelLabel(level: AutonomyLevel): string {
  return LEVEL_NAMES[level];
}
