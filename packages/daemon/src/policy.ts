/**
 * Policy as code (Month 15, feature 47; correction X-8).
 *
 * The operator writes <workspace>/.vigyl/policy.json. Each rule matches a
 * request (a shell command about to run, or an MCP tool call) and either
 * denies it, requires an approval for it, or allows only some risk levels.
 *
 * WHAT A POLICY CAN AND CANNOT DO. Read this before changing anything here.
 *
 *   - A policy can only ADD restrictions. There is no "allow" action, and no
 *     decision this module returns makes the daemon skip anything it would
 *     otherwise do: the built-in blocklist (security.ts), the HITL keyword
 *     rules and the model's flags (hitl.ts), and the tool gate with
 *     ALWAYS_APPROVE (mcp-guy.ts) all still run after policy, unchanged.
 *     'default' and 'allow_only' both mean "carry on as if there were no
 *     policy", never "approved".
 *   - Deny wins. A matching deny rule (or an allow_only rule whose risk list
 *     the request is outside) decides, wherever it is in the file. Otherwise
 *     every matching require_approval rule applies at once: the approval
 *     must satisfy the approvers of each.
 *   - A just-in-time grant (grants.ts) can only switch off a require_approval
 *     rule that names it in unless_grant. Validation refuses unless_grant on
 *     any other action, and nothing here can touch the HITL gate.
 *
 * MATCHING. A rule matches on what will actually run: the parsed command
 * string, the tool name and its arguments. Never on the model's description
 * of it. Every field is a restriction, so when in doubt a field matches
 * MORE: env is read from the operator's own `environment` setting and from
 * words in the command; intent from the parsed action and from words in the
 * command or tool name. Matching more can only ask more questions.
 *
 * REGEXES. `command` and `path` are regex sources from JSON, compiled with
 * new RegExp(source, flags). A leading "(?i)" becomes the i flag. A pattern
 * over 500 characters is refused, and so is anything that can backtrack
 * exponentially by the simple test in patternProblem(): a repeated group (+,
 * * or {n,}) that itself contains a repeat or an alternation, and
 * backreferences. Subjects over MAX_SUBJECT_CHARS are denied rather than
 * matched, so a long input cannot slip past a pattern or stall one.
 *
 * Escape sequences do not survive saving in this repo, so no pattern below
 * is written with a backslash: character classes and String.fromCharCode.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { isApiOwner, type ApprovalOwner, type ApproverCheck } from './hitl';
import type { McpTool, McpToolCall } from './mcp-guy';
import { readOnlyVerdict } from './read-only';
import type { ParsedCommand } from './supervisor';
import { isGrantScope } from './grants';

const BACKSLASH = String.fromCharCode(92);
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);
/** One or more whitespace characters, without writing an escape. */
const WS = '[ ' + TAB + NL + CR + ']+';
/** Word edges for words in commands: no backslash-b, see the note above. */
const B = '(?:^|[^A-Za-z0-9])';
const E = '(?:[^A-Za-z0-9]|$)';

export const POLICY_FILENAME = 'policy.json';
export const MAX_PATTERN_CHARS = 500;
/** Longer commands or tool arguments are denied when any rule uses a regex. */
export const MAX_SUBJECT_CHARS = 8192;
export const MAX_RULES = 200;

export const POLICY_ROLES = ['owner', 'admin', 'member', 'viewer', 'junior', 'contractor'] as const;
export type PolicyRole = (typeof POLICY_ROLES)[number];
/** Who is asking. 'api' (a REST key) and 'system' (a webhook) are not people. */
export type RequesterRole = PolicyRole | 'api' | 'system';

/**
 * owner > admin > member > viewer, junior, contractor. role:admin is met by an
 * admin or the owner. Junior and contractor (feature 101, safe-mode.ts) rank
 * with viewer: they never meet role:member or above as approvers.
 */
const ROLE_RANK: Readonly<Record<RequesterRole, number>> = { owner: 4, admin: 3, member: 2, viewer: 1, junior: 1, contractor: 1, api: 0, system: 0 };

export const RISKS = ['read', 'write', 'destructive'] as const;
export type Risk = (typeof RISKS)[number];

export const POLICY_ACTIONS = ['deny', 'require_approval', 'allow_only'] as const;
export type PolicyAction = (typeof POLICY_ACTIONS)[number];

// ---------------------------------------------------------------------------
// Regex safety
// ---------------------------------------------------------------------------

interface Quantifier {
  /** True for *, + and {n,}: a repeat with no upper bound. */
  unbounded: boolean;
}

function quantifierAt(source: string, index: number): Quantifier | undefined {
  const c = source[index];
  if (c === '*' || c === '+') return { unbounded: true };
  if (c === '?') return { unbounded: false };
  if (c !== '{') return undefined;
  const close = source.indexOf('}', index);
  if (close === -1) return undefined;
  const body = source.slice(index + 1, close);
  if (!new RegExp('^[0-9]+(?:,[0-9]*)?$').test(body)) return undefined;
  if (!body.includes(',')) return { unbounded: false };
  const upper = body.split(',')[1] ?? '';
  // {2,5} is bounded; {2,} or a large upper bound is treated as unbounded.
  return { unbounded: upper === '' || Number(upper) > 10 };
}

/**
 * Why this regex source is refused, or undefined when it may be compiled.
 * A conservative test, not a proof: it refuses some safe patterns (such as
 * (?:foo|bar)+) so that it never accepts the classic exponential ones.
 */
export function patternProblem(source: string): string | undefined {
  if (source.length === 0) return 'is empty';
  if (source.length > MAX_PATTERN_CHARS) return 'is longer than ' + MAX_PATTERN_CHARS + ' characters';
  interface Group { repeats: boolean; alternates: boolean }
  const stack: Group[] = [];
  let top: Group = { repeats: false, alternates: false };
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (c === BACKSLASH) {
      const next = source[i + 1] ?? '';
      if (next >= '1' && next <= '9') return 'uses a backreference';
      if (next === 'k' && source[i + 2] === '<') return 'uses a backreference';
      i += 1;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') {
      inClass = true;
      continue;
    }
    if (c === '(') {
      stack.push(top);
      top = { repeats: false, alternates: false };
      continue;
    }
    if (c === ')') {
      const inner = top;
      const parent = stack.pop();
      if (parent === undefined) return 'has an unbalanced parenthesis';
      top = parent;
      const q = quantifierAt(source, i + 1);
      if (q !== undefined && q.unbounded && (inner.repeats || inner.alternates)) {
        return 'repeats a group that itself repeats or alternates (it could take exponential time)';
      }
      if (inner.repeats || (q !== undefined && q.unbounded)) top.repeats = true;
      if (inner.alternates) top.alternates = true;
      continue;
    }
    if (c === '|') {
      top.alternates = true;
      continue;
    }
    if (c === '*' || c === '+') top.repeats = true;
    if (c === '{' && quantifierAt(source, i)?.unbounded === true) top.repeats = true;
  }
  if (inClass) return 'has an unclosed character class';
  if (stack.length > 0) return 'has an unbalanced parenthesis';
  return undefined;
}

/** Compile one operator pattern, or say why not. "(?i)" at the start means case-insensitive. */
export function compilePattern(raw: string): { ok: true; regex: RegExp } | { ok: false; reason: string } {
  let source = raw;
  let flags = '';
  if (source.startsWith('(?i)')) {
    source = source.slice(4);
    flags = 'i';
  }
  const problem = patternProblem(source);
  if (problem !== undefined) return { ok: false, reason: problem };
  try {
    // No g or y flag: a stateful lastIndex would make test() alternate.
    return { ok: true, regex: new RegExp(source, flags) };
  } catch (err) {
    return { ok: false, reason: 'is not a valid regular expression (' + (err instanceof Error ? err.message : String(err)) + ')' };
  }
}

// ---------------------------------------------------------------------------
// Time windows: "Mon-Fri 09:00-18:00 Asia/Kolkata"
// ---------------------------------------------------------------------------

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export interface TimeWindow {
  days: ReadonlySet<number>;
  /** Minutes after local midnight; end is exclusive. end < start crosses midnight. */
  start: number;
  end: number;
  timeZone: string;
}

function dayIndex(name: string): number {
  return DAY_NAMES.indexOf(name.toLowerCase().slice(0, 3) as (typeof DAY_NAMES)[number]);
}

function minutesOf(text: string): number | undefined {
  const match = new RegExp('^([0-9]{1,2}):([0-9]{2})$').exec(text);
  if (match === null) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (minutes > 59 || hours > 24 || (hours === 24 && minutes !== 0)) return undefined;
  return hours * 60 + minutes;
}

/** True when the runtime knows this IANA zone. Intl only, no dependency. */
export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** Parse "Mon-Fri 09:00-18:00 Asia/Kolkata", "Sat,Sun 00:00-24:00 UTC" or "Fri-Mon 22:00-06:00 Europe/Berlin". */
export function parseWindow(spec: string): { ok: true; window: TimeWindow } | { ok: false; reason: string } {
  const parts = spec.trim().split(new RegExp(WS));
  if (parts.length !== 3) return { ok: false, reason: 'must be "<days> <HH:MM>-<HH:MM> <time zone>", for example "Mon-Fri 09:00-18:00 Asia/Kolkata"' };
  const [dayText, timeText, timeZone] = parts as [string, string, string];
  const days = new Set<number>();
  for (const piece of dayText.split(',')) {
    const range = piece.split('-');
    if (range.length > 2) return { ok: false, reason: 'has a bad day range "' + piece + '"' };
    const first = dayIndex(range[0] ?? '');
    const last = dayIndex(range[range.length - 1] ?? '');
    const valid = (name: string): boolean => new RegExp('^[A-Za-z]{3}$').test(name) && dayIndex(name) !== -1;
    if (!range.every(valid) || first === -1 || last === -1) return { ok: false, reason: 'has an unknown day "' + piece + '" (use Mon, Tue, Wed, Thu, Fri, Sat, Sun)' };
    // Fri-Mon wraps past Sunday.
    for (let day = first; ; day = (day + 1) % 7) {
      days.add(day);
      if (day === last) break;
    }
  }
  const times = timeText.split('-');
  const start = times.length === 2 ? minutesOf(times[0] ?? '') : undefined;
  const end = times.length === 2 ? minutesOf(times[1] ?? '') : undefined;
  if (start === undefined || end === undefined || start === 1440) return { ok: false, reason: 'has a bad time range "' + timeText + '" (use HH:MM-HH:MM, 24-hour)' };
  if (start === end) return { ok: false, reason: 'has a time range of no length' };
  if (!isTimeZone(timeZone)) return { ok: false, reason: 'has an unknown time zone "' + timeZone + '"' };
  return { ok: true, window: { days, start, end, timeZone } };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Weekday (0 = Sunday) and minutes after midnight, in the window's own zone. */
export function localTime(at: Date, timeZone: string): { day: number; minutes: number } {
  let format = formatters.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(timeZone, format);
  }
  let day = -1;
  let hour = 0;
  let minute = 0;
  for (const part of format.formatToParts(at)) {
    if (part.type === 'weekday') day = dayIndex(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return { day, minutes: hour * 60 + minute };
}

/** Is `at` inside the window? A window that crosses midnight belongs to the day it starts on. */
export function inWindow(window: TimeWindow, at: Date): boolean {
  const { day, minutes } = localTime(at, window.timeZone);
  if (window.start < window.end) return window.days.has(day) && minutes >= window.start && minutes < window.end;
  const yesterday = (day + 6) % 7;
  return (window.days.has(day) && minutes >= window.start) || (window.days.has(yesterday) && minutes < window.end);
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

const ENV_ALIASES: Readonly<Record<string, string>> = {
  prod: 'production', prd: 'production', production: 'production',
  stage: 'staging', stg: 'staging', staging: 'staging',
  dev: 'development', development: 'development',
};

export function normalizeEnv(name: string): string {
  const lower = name.trim().toLowerCase();
  return ENV_ALIASES[lower] ?? lower;
}

const APPROVER_PATTERN = new RegExp('^(?:role:(?:owner|admin|member|viewer|junior|contractor)|user:[^ ]{1,256})$');

const MatchSchema = z.strictObject({
  command: z.string().optional(),
  tool: z.string().min(1).max(128).optional(),
  intent: z.string().min(1).max(64).optional(),
  env: z.string().min(1).max(64).optional(),
  role: z.enum([...POLICY_ROLES, 'api', 'system']).optional(),
  user: z.string().min(1).max(256).optional(),
  path: z.string().optional(),
});

const RuleSchema = z.strictObject({
  id: z.string().regex(new RegExp('^[A-Za-z0-9_.-]{1,64}$'), 'id: letters, digits, . _ - only, up to 64'),
  match: MatchSchema,
  when: z.strictObject({ outside: z.string().optional(), inside: z.string().optional() }).optional(),
  action: z.enum(POLICY_ACTIONS),
  risk: z.array(z.enum(RISKS)).min(1).optional(),
  approvers: z.array(z.string()).min(1).optional(),
  message: z.string().max(500).optional(),
  unless_grant: z.string().optional(),
});

const PolicySchema = z.strictObject({
  version: z.literal(1),
  /** This machine's environment (production, staging, ...): rules with match.env see it on every request. */
  environment: z.string().min(1).max(64).optional(),
  /** Operator-assigned roles by owner key (a chat id, slack:<team>:<user>, a device id). */
  roles: z.record(z.string().min(1).max(256), z.enum(POLICY_ROLES)).optional(),
  rules: z.array(RuleSchema).max(MAX_RULES),
});

type RawRule = z.infer<typeof RuleSchema>;

export interface CompiledRule {
  id: string;
  action: PolicyAction;
  match: {
    command?: RegExp;
    tool?: string;
    intent?: string;
    env?: string;
    role?: RequesterRole;
    user?: string;
    path?: RegExp;
  };
  window?: { mode: 'inside' | 'outside'; window: TimeWindow };
  risk?: ReadonlySet<Risk>;
  approvers: readonly string[];
  message?: string;
  unlessGrant?: string;
  /**
   * Feature 101 (safe-mode.ts builds these; policy.json cannot): an
   * allow_only rule that also allows these commands and tools, and that
   * ESCALATES what it does not allow, as a require_approval with its
   * approvers, instead of denying it.
   */
  allow?: { commands: readonly RegExp[]; tools: readonly string[] };
  escalate?: boolean;
}

export interface Policy {
  version: 1;
  environment?: string;
  roles: Readonly<Record<string, PolicyRole>>;
  rules: readonly CompiledRule[];
}

export const EMPTY_POLICY: Policy = { version: 1, roles: {}, rules: [] };

export type PolicyParseResult = { ok: true; policy: Policy } | { ok: false; errors: string[] };

function compileRule(raw: RawRule, errors: string[]): CompiledRule | undefined {
  const where = 'rule "' + raw.id + '"';
  const before = errors.length;
  const match: CompiledRule['match'] = {};
  for (const field of ['command', 'path'] as const) {
    const source = raw.match[field];
    if (source === undefined) continue;
    const compiled = compilePattern(source);
    if (compiled.ok) match[field] = compiled.regex;
    else errors.push(where + ': match.' + field + ' ' + compiled.reason);
  }
  if (raw.match.tool !== undefined) match.tool = raw.match.tool;
  if (raw.match.intent !== undefined) match.intent = raw.match.intent.toLowerCase();
  if (raw.match.env !== undefined) match.env = normalizeEnv(raw.match.env);
  if (raw.match.role !== undefined) match.role = raw.match.role;
  if (raw.match.user !== undefined) match.user = raw.match.user;

  if (raw.action === 'allow_only' && raw.risk === undefined) errors.push(where + ': allow_only needs a risk list, for example ["read"]');
  if (raw.action !== 'allow_only' && raw.risk !== undefined) errors.push(where + ': risk is only for allow_only');
  if (raw.action !== 'require_approval' && raw.approvers !== undefined) errors.push(where + ': approvers are only for require_approval');
  if (raw.unless_grant !== undefined) {
    // A grant may only lift an approval this policy added. Never a deny, and
    // never allow_only: those are the operator saying no.
    if (raw.action !== 'require_approval') errors.push(where + ': unless_grant is only allowed on require_approval rules');
    else if (!isGrantScope(raw.unless_grant)) errors.push(where + ': unless_grant must be prod:write, tool:<name> or command:<intent>');
  }
  for (const approver of raw.approvers ?? []) {
    if (!APPROVER_PATTERN.test(approver)) errors.push(where + ': approver "' + approver + '" must be role:owner|admin|member|viewer or user:<owner key>');
  }

  let window: CompiledRule['window'];
  if (raw.when !== undefined) {
    const inside = raw.when.inside;
    const outside = raw.when.outside;
    if ((inside === undefined) === (outside === undefined)) errors.push(where + ': when needs exactly one of inside or outside');
    else {
      const parsed = parseWindow((inside ?? outside) as string);
      if (parsed.ok) window = { mode: inside !== undefined ? 'inside' : 'outside', window: parsed.window };
      else errors.push(where + ': when ' + parsed.reason);
    }
  }
  if (errors.length > before) return undefined;
  return {
    id: raw.id,
    action: raw.action,
    match,
    ...(window === undefined ? {} : { window }),
    ...(raw.risk === undefined ? {} : { risk: new Set(raw.risk) }),
    approvers: raw.approvers ?? [],
    ...(raw.message === undefined ? {} : { message: raw.message }),
    ...(raw.unless_grant === undefined ? {} : { unlessGrant: raw.unless_grant }),
  };
}

/** Validate and compile a parsed JSON value. Every problem is reported, not just the first. */
export function parsePolicy(value: unknown): PolicyParseResult {
  const parsed = PolicySchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((issue) => (issue.path.length === 0 ? '' : issue.path.join('.') + ': ') + issue.message) };
  }
  const errors: string[] = [];
  const seen = new Set<string>();
  const rules: CompiledRule[] = [];
  for (const raw of parsed.data.rules) {
    if (seen.has(raw.id)) errors.push('rule "' + raw.id + '": the id is used twice');
    seen.add(raw.id);
    const rule = compileRule(raw, errors);
    if (rule !== undefined) rules.push(rule);
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    policy: {
      version: 1,
      ...(parsed.data.environment === undefined ? {} : { environment: normalizeEnv(parsed.data.environment) }),
      roles: { ...(parsed.data.roles ?? {}) },
      rules,
    },
  };
}

export function parsePolicyText(text: string): PolicyParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, errors: ['policy.json is not valid JSON: ' + (err instanceof Error ? err.message : String(err))] };
  }
  return parsePolicy(value);
}

export function policyPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', POLICY_FILENAME);
}

export type PolicyLoad =
  | { status: 'none'; policy: Policy }
  | { status: 'ok'; policy: Policy }
  | { status: 'invalid'; errors: string[] };

/** Read the policy file. No file is no policy; a file that does not validate is 'invalid', never ignored. */
export function loadPolicy(workspaceRoot: string): PolicyLoad {
  let text: string;
  try {
    text = fs.readFileSync(policyPath(workspaceRoot), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'none', policy: EMPTY_POLICY };
    return { status: 'invalid', errors: ['policy.json could not be read: ' + (err instanceof Error ? err.message : String(err))] };
  }
  const parsed = parsePolicyText(text);
  return parsed.ok ? { status: 'ok', policy: parsed.policy } : { status: 'invalid', errors: parsed.errors };
}

/**
 * Re-reads policy.json when it changes, so an edit applies to the next
 * request without a restart. Keyed on mtime, size and inode.
 */
export class PolicyCache {
  private key: string | undefined;
  private value: PolicyLoad = { status: 'none', policy: EMPTY_POLICY };

  constructor(private readonly workspaceRoot: string) {}

  get(): PolicyLoad {
    let key: string;
    try {
      const stat = fs.statSync(policyPath(this.workspaceRoot));
      key = stat.mtimeMs + ':' + stat.size + ':' + stat.ino;
    } catch (err) {
      key = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'error';
    }
    if (key !== this.key || key === 'error') {
      this.value = loadPolicy(this.workspaceRoot);
      this.key = key;
    }
    return this.value;
  }
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export interface PolicyRequest {
  kind: 'command' | 'tool';
  /** The exact command that will run, or the tool name and its arguments as JSON. */
  subject: string;
  tool?: string;
  intents: readonly string[];
  risk: Risk;
  /** Arguments of the command, or string values of the tool's arguments. */
  paths: readonly string[];
  /** The owner key, as a string (a chat id, a device id, slack:..., api:...). */
  user?: string;
  role: RequesterRole;
  envs: readonly string[];
  at: Date;
  /** The id of an active grant for this scope held by the requester, if any. Checked at use time. */
  hasGrant?: (scope: string) => string | undefined;
}

export interface RequestContext {
  owner?: ApprovalOwner;
  role: RequesterRole;
  at?: Date;
  environment?: string;
  hasGrant?: (scope: string) => string | undefined;
}

function normalizeSpace(text: string): string {
  return text.replace(new RegExp(WS, 'g'), ' ').trim();
}

const DESTRUCTIVE_COMMAND_PATTERNS: readonly RegExp[] = [
  new RegExp('(?:^|[ ;&|(`])(?:rm|rmdir|shred|truncate|mkfs|dd|wipefs|fdisk|unlink)(?:[ ;&|)]|$)', 'i'),
  new RegExp('drop' + WS + '(?:table|database|schema|index)', 'i'),
  new RegExp('delete' + WS + 'from', 'i'),
  new RegExp('truncate' + WS + 'table', 'i'),
  new RegExp('kubectl[^;&|]* delete(?: |$)', 'i'),
  new RegExp('docker' + WS + '(?:rm|rmi|volume' + WS + 'rm|system' + WS + 'prune)', 'i'),
  new RegExp('terraform' + WS + 'destroy', 'i'),
  new RegExp('helm' + WS + '(?:uninstall|delete)', 'i'),
  new RegExp('git' + WS + 'push[^;&|]*' + WS + '(?:--force|-f)(?: |$)', 'i'),
  new RegExp('git' + WS + '(?:reset' + WS + '--hard|clean)', 'i'),
];

const READ_PROGRAMS: ReadonlySet<string> = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'pwd', 'whoami', 'id', 'date', 'uptime',
  'df', 'du', 'free', 'ps', 'stat', 'which', 'uname', 'hostname', 'echo', 'sort', 'cut', 'find',
]);
const READ_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(['status', 'log', 'diff', 'show']),
  kubectl: new Set(['get', 'describe', 'logs', 'top', 'version']),
  docker: new Set(['ps', 'logs', 'images', 'inspect', 'stats', 'version']),
  systemctl: new Set(['status', 'is-active', 'list-units']),
  helm: new Set(['list', 'status', 'history']),
  npm: new Set(['ls', 'view', 'outdated']),
};
const FIND_WRITES: ReadonlySet<string> = new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);

/**
 * True only for a command this code can see changes nothing: every piece of
 * a pipeline is a known reader, and there is no redirection, chaining,
 * substitution or variable assignment. Anything else is not 'read'. The
 * model's opinion of the command is not consulted.
 */
export function isReadOnlyCommand(command: string): boolean {
  const text = normalizeSpace(command);
  if (text === '') return false;
  for (const bad of [';', '&', '>', '<', '`', '$(', '${', NL, CR]) {
    if (text.includes(bad)) return false;
  }
  for (const segment of text.split('|')) {
    const tokens = segment.trim().split(' ').filter((token) => token !== '');
    const program = tokens[0];
    if (program === undefined || program.includes('=') || program.includes('/')) return false;
    // git diff --output=<file> and friends write a file.
    if (tokens.some((token) => token.startsWith('--output'))) return false;
    const subcommands = READ_SUBCOMMANDS[program];
    if (subcommands !== undefined) {
      if (!subcommands.has(tokens[1] ?? '')) return false;
      continue;
    }
    if (!READ_PROGRAMS.has(program)) return false;
    // Readers with a flag or argument that writes or sets something.
    if (program === 'find' && tokens.some((token) => FIND_WRITES.has(token))) return false;
    if (program === 'sort' && tokens.some((token) => token.startsWith('-o') || token.startsWith('--output'))) return false;
    if (program === 'date' && tokens.some((token) => token.startsWith('-s') || token.startsWith('--set'))) return false;
    if (program === 'hostname' && tokens.length > 1) return false;
  }
  return true;
}

/** read, write or destructive, from the command text. Unknown is write: it fails closed. */
export function commandRisk(command: string, isDestructive = false): Risk {
  const text = normalizeSpace(command);
  if (isDestructive || DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(text))) return 'destructive';
  return isReadOnlyCommand(text) ? 'read' : 'write';
}

/** read only when the tool may be called by an investigation (read-only.ts); destructive when it says so. */
export function toolRisk(tool: McpTool | undefined, name: string): Risk {
  if (tool?.destructive === true) return 'destructive';
  return readOnlyVerdict(tool, name) === undefined ? 'read' : 'write';
}

const INTENT_WORDS: ReadonlyArray<readonly [string, RegExp]> = [
  ['deploy', new RegExp(B + '(?:deploy|redeploy|rollout|release|publish)' + E + '|kubectl' + WS + 'apply|helm' + WS + '(?:upgrade|install|rollback)|terraform' + WS + 'apply|pulumi' + WS + 'up|railway' + WS + 'up|docker' + WS + 'push|git' + WS + 'push|argocd' + WS + 'app' + WS + 'sync', 'i')],
  ['restart', new RegExp(B + '(?:restart|reload|reboot)' + E, 'i')],
  ['stop', new RegExp(B + '(?:stop|kill|pkill|killall|poweroff|deallocate)' + E + '|compose' + WS + 'down', 'i')],
];
const TOOL_INTENT_WORDS: ReadonlyArray<readonly [string, RegExp]> = [
  ['deploy', new RegExp('deploy|sync|apply|upgrade|rollback|publish|trigger|rerun|retry|run_pipeline|update_traffic|_up$', 'i')],
  ['restart', new RegExp('restart|reboot', 'i')],
  ['stop', new RegExp('stop|power_?off|deallocate|_down$', 'i')],
];

const ENV_WORDS: ReadonlyArray<readonly [string, RegExp]> = [
  ['production', new RegExp(B + '(?:prod|production|prd)' + E, 'i')],
  ['staging', new RegExp(B + '(?:staging|stage|stg)' + E, 'i')],
  ['development', new RegExp(B + '(?:dev|development)' + E, 'i')],
];

function envsOf(subject: string, configured: string | undefined): string[] {
  const out = new Set<string>();
  if (configured !== undefined) out.add(normalizeEnv(configured));
  for (const [env, pattern] of ENV_WORDS) if (pattern.test(subject)) out.add(env);
  return [...out];
}

function stringValues(value: unknown, out: string[], depth = 0): void {
  if (out.length >= 100 || depth > 4) return;
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) stringValues(item, out, depth + 1);
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) stringValues(item, out, depth + 1);
}

function stripQuotes(token: string): string {
  return token.replace(new RegExp('^["' + "'" + ']+|["' + "'" + ']+$', 'g'), '');
}

/** The request for a shell command: built from what will run, plus the parsed action. */
export function commandRequest(parsed: Pick<ParsedCommand, 'command' | 'action' | 'isDestructive'>, context: RequestContext): PolicyRequest {
  const subject = parsed.command;
  const text = normalizeSpace(subject);
  const intents = new Set<string>([String(parsed.action).toLowerCase()]);
  for (const [intent, pattern] of INTENT_WORDS) if (pattern.test(text)) intents.add(intent);
  const tokens = text.split(' ').slice(1).map(stripQuotes).filter((token) => token !== '');
  return {
    kind: 'command',
    subject,
    intents: [...intents],
    risk: commandRisk(subject, parsed.isDestructive),
    paths: tokens.slice(0, 200),
    ...(context.owner === undefined ? {} : { user: String(context.owner) }),
    role: context.role,
    envs: envsOf(text, context.environment),
    at: context.at ?? new Date(),
    ...(context.hasGrant === undefined ? {} : { hasGrant: context.hasGrant }),
  };
}

/** The request for an MCP tool call: its name and its arguments. */
export function toolRequest(tool: McpTool | undefined, call: Pick<McpToolCall, 'tool' | 'args'>, context: RequestContext): PolicyRequest {
  let args = '';
  try {
    args = JSON.stringify(call.args ?? {});
  } catch {
    args = '[unserialisable arguments]';
  }
  const subject = call.tool + ' ' + args;
  const intents = new Set<string>();
  for (const [intent, pattern] of TOOL_INTENT_WORDS) if (pattern.test(call.tool)) intents.add(intent);
  const values: string[] = [];
  stringValues(call.args, values);
  return {
    kind: 'tool',
    subject,
    tool: call.tool,
    intents: [...intents],
    risk: toolRisk(tool, call.tool),
    paths: values,
    ...(context.owner === undefined ? {} : { user: String(context.owner) }),
    role: context.role,
    envs: envsOf(subject, context.environment),
    at: context.at ?? new Date(),
    ...(context.hasGrant === undefined ? {} : { hasGrant: context.hasGrant }),
  };
}

// ---------------------------------------------------------------------------
// Roles and approvers
// ---------------------------------------------------------------------------

/** What the daemon knows about team devices (team.ts). */
export interface TeamRoles {
  roleOf(deviceId: string): 'admin' | 'member' | undefined;
}

/**
 * The requester's role. An API key is 'api' and a webhook 'system' whatever
 * the policy file says: neither is a person. Then the operator's explicit
 * roles map; then Telegram's allow-listed chats and the local dashboard are
 * the owner; a team device has its team role; a Slack user is a member.
 */
export function resolveRole(owner: ApprovalOwner | undefined, policy: Pick<Policy, 'roles'>, team?: TeamRoles): RequesterRole {
  if (owner === undefined) return 'owner';
  if (isApiOwner(owner)) return 'api';
  const key = String(owner);
  if (key.startsWith('webhook:')) return 'system';
  const assigned = Object.prototype.hasOwnProperty.call(policy.roles, key) ? policy.roles[key] : undefined;
  if (assigned !== undefined) return assigned;
  if (typeof owner === 'number' || key === 'dashboard:local' || key === 'owner') return 'owner';
  if (key.startsWith('slack:')) return 'member';
  let teamRole: 'admin' | 'member' | undefined;
  try {
    teamRole = team?.roleOf(key);
  } catch {
    teamRole = undefined;
  }
  return teamRole ?? 'member';
}

export function roleAtLeast(role: RequesterRole, needed: PolicyRole): boolean {
  if (role === 'api' || role === 'system') return false;
  return ROLE_RANK[role] >= ROLE_RANK[needed];
}

/** Does this claimer meet one rule's approver list (any entry)? */
export function meetsApprovers(entries: readonly string[], claimer: string, role: RequesterRole): boolean {
  if (role === 'api' || role === 'system') return false;
  return entries.some((entry) => {
    if (entry.startsWith('role:')) return roleAtLeast(role, entry.slice(5) as PolicyRole);
    if (entry.startsWith('user:')) return claimer === entry.slice(5);
    return false;
  });
}

/**
 * The check an approval store runs on whoever claims a policy approval: they
 * must meet the approvers of EVERY matching rule. No claimer (a local caller
 * with no owner) never passes, and an API key never does.
 */
export function approverCheck(sets: ReadonlyArray<readonly string[]>, roleOf: (owner: ApprovalOwner) => RequesterRole): ApproverCheck | undefined {
  const restricting = sets.filter((set) => set.length > 0);
  if (restricting.length === 0) return undefined;
  return (claimer) => {
    if (claimer === undefined || isApiOwner(claimer)) return false;
    const role = roleOf(claimer);
    return restricting.every((set) => meetsApprovers(set, String(claimer), role));
  };
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export interface GrantUse {
  ruleId: string;
  scope: string;
  grantId: string;
}

export type PolicyDecision =
  | { action: 'default'; grantsUsed: GrantUse[] }
  | { action: 'allow_only'; ruleId: string; grantsUsed: GrantUse[] }
  | { action: 'require_approval'; ruleId: string; ruleIds: string[]; reasons: string[]; approvers: string[][]; grantsUsed: GrantUse[] }
  | { action: 'deny'; ruleId: string; message: string };

function ruleMatches(rule: CompiledRule, request: PolicyRequest): boolean {
  const m = rule.match;
  if (m.command !== undefined && !m.command.test(request.subject)) return false;
  if (m.tool !== undefined && !(request.kind === 'tool' && request.tool === m.tool)) return false;
  if (m.intent !== undefined && !request.intents.includes(m.intent)) return false;
  if (m.env !== undefined && !request.envs.includes(m.env)) return false;
  if (m.role !== undefined && request.role !== m.role) return false;
  if (m.user !== undefined && request.user !== m.user) return false;
  if (m.path !== undefined && !request.paths.some((p) => (m.path as RegExp).test(p))) return false;
  return true;
}

/** An allow_only rule's risk list, or (safe mode) one of its allowed commands or tools. */
function allowOnlySatisfied(rule: CompiledRule, request: PolicyRequest): boolean {
  if (rule.risk !== undefined && rule.risk.has(request.risk)) return true;
  const allow = rule.allow;
  if (allow === undefined) return false;
  if (request.kind === 'tool') return request.tool !== undefined && allow.tools.includes(request.tool);
  return allow.commands.some((pattern) => pattern.test(request.subject));
}

function windowApplies(rule: CompiledRule, at: Date): boolean {
  if (rule.window === undefined) return true;
  const inside = inWindow(rule.window.window, at);
  return rule.window.mode === 'inside' ? inside : !inside;
}

function usesRegex(policy: Policy): boolean {
  return policy.rules.some((rule) => rule.match.command !== undefined || rule.match.path !== undefined);
}

/**
 * Decide one request. Deny wins over everything; then every matching
 * require_approval rule (minus those an active grant lifts) together; then
 * a satisfied allow_only. Pure: the caller still runs the blocklist, the
 * HITL classification and the tool gate whatever this returns.
 */
export function evaluate(policy: Policy, request: PolicyRequest): PolicyDecision {
  const longest = Math.max(request.subject.length, ...request.paths.map((p) => p.length), 0);
  if (longest > MAX_SUBJECT_CHARS && usesRegex(policy)) {
    return { action: 'deny', ruleId: 'policy-limit', message: 'This request is too long for the policy to check (over ' + MAX_SUBJECT_CHARS + ' characters), so it is refused.' };
  }
  const approvals: CompiledRule[] = [];
  const grantsUsed: GrantUse[] = [];
  let allowOnly: CompiledRule | undefined;
  for (const rule of policy.rules) {
    if (!ruleMatches(rule, request) || !windowApplies(rule, request.at)) continue;
    if (rule.action === 'deny') {
      return { action: 'deny', ruleId: rule.id, message: rule.message ?? 'Policy rule "' + rule.id + '" does not allow this.' };
    }
    if (rule.action === 'allow_only') {
      if (!allowOnlySatisfied(rule, request)) {
        // Safe mode: never refused silently, put to its approvers instead.
        if (rule.escalate === true) {
          approvals.push(rule);
          continue;
        }
        return {
          action: 'deny',
          ruleId: rule.id,
          message: rule.message ?? 'Policy rule "' + rule.id + '" allows only ' + [...(rule.risk ?? [])].join(', ') + ' actions here; this one is ' + request.risk + '.',
        };
      }
      allowOnly ??= rule;
      continue;
    }
    if (rule.unlessGrant !== undefined) {
      let grantId: string | undefined;
      try {
        grantId = request.hasGrant?.(rule.unlessGrant);
      } catch {
        grantId = undefined;
      }
      if (grantId !== undefined) {
        grantsUsed.push({ ruleId: rule.id, scope: rule.unlessGrant, grantId });
        continue;
      }
    }
    approvals.push(rule);
  }
  if (approvals.length > 0) {
    const reasons = approvals.map((rule) => {
      const who = rule.approvers.length === 0 ? '' : ' (only ' + rule.approvers.join(' or ') + ' may approve)';
      return 'policy rule "' + rule.id + '"' + (rule.message === undefined ? ' requires approval' : ': ' + rule.message) + who;
    });
    return {
      action: 'require_approval',
      ruleId: (approvals[0] as CompiledRule).id,
      ruleIds: approvals.map((rule) => rule.id),
      reasons,
      approvers: approvals.map((rule) => [...rule.approvers]),
      grantsUsed,
    };
  }
  if (allowOnly !== undefined) return { action: 'allow_only', ruleId: allowOnly.id, grantsUsed };
  return { action: 'default', grantsUsed };
}

/** The decision for a policy file that is there but does not validate: nothing runs until it is fixed. */
export function invalidPolicyDecision(errors: readonly string[]): PolicyDecision {
  return {
    action: 'deny',
    ruleId: 'policy-invalid',
    message: '.vigyl/policy.json is invalid, so nothing runs until it is fixed (vigyl policy validate): ' + errors.slice(0, 3).join('; '),
  };
}
