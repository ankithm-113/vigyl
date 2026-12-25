/**
 * Runbooks (Month 13, feature 30): a team's own fix-it steps, written as
 * Markdown in <workspace>/.vigyl/runbooks/*.md, that Vigyl can walk through.
 *
 * The rules that matter, each a change from the build guide's sketch:
 *
 *   - Parsed strictly. A numbered line is a step and must carry a tag
 *     ([read], [write] or [destructive]) and exactly one backticked action. An
 *     untagged step, an unknown tag or a step with nothing to run is an error
 *     naming the line, never a step silently skipped or guessed at.
 *   - A tag can only raise the risk. Each step's effective risk is the higher
 *     of its tag and what the system says: an MCP tool's own annotations
 *     through toolGate, a shell command's blocklist check, the operator's
 *     hitl.require_for words and a conservative read-only list. A step tagged
 *     [read] whose tool or command is not read-only runs as a write.
 *   - Only `read` runs freely (correction X-1). Every write and destructive
 *     step goes to a person through the caller's approval path; the engine
 *     has no "approved in advance" input except the index of the one step a
 *     claimed approval was for.
 *   - It stops at the first denial, failure, refusal or unanswered approval,
 *     and every step lands in the hash-chained audit log.
 *   - MCP arguments are JSON, never shell: `tool {"key":"value"}`. Anything
 *     else in backticks is a shell command, which goes through the executor
 *     with its sandbox and blocklist like every other command.
 *
 * Front matter is read by a small parser here, not a YAML library: only
 * id, title, triggers, owner and service are allowed, and anything else is
 * an error.
 */
import * as fs from 'fs';
import * as path from 'path';
import { toolGate, type McpTool, type McpToolCall } from './mcp-guy';
import type { SecurityLayer } from './security';
import type { AuditInput } from './audit-log';
import type { StepJournal } from './durable-runs';
import { limitHit } from './task-limits';

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);
const BACKTICK = '`';

export const RUNBOOK_TAGS = ['read', 'write', 'destructive'] as const;
export type RunbookRisk = (typeof RUNBOOK_TAGS)[number];

const RISK_RANK: Record<RunbookRisk, number> = { read: 0, write: 1, destructive: 2 };

export const RUNBOOK_LIMITS = {
  fileBytes: 64 * 1024,
  files: 200,
  steps: 50,
  triggers: 20,
  triggerMin: 3,
  triggerMax: 200,
  actionChars: 2000,
  /** Characters of one step's output kept in the transcript. */
  outputChars: 800,
} as const;

/** a-z, 0-9 and -, starting with a letter or digit, up to 48 (it rides in a Telegram button). */
export const RUNBOOK_ID_PATTERN = new RegExp('^[a-z0-9][a-z0-9-]{0,47}$');
const TOOL_NAME_PATTERN = new RegExp('^[A-Za-z][A-Za-z0-9_.-]{0,63}$');
const STEP_PATTERN = new RegExp('^[ ]*([0-9]+)[.)][ ]+(.*)$');
// reviewed and imported_from (part 3, feature 132): a SKILL.md import writes
// reviewed: false, and such a runbook never loads or runs until a person
// changes it to true by hand (skills.ts).
const FRONT_KEYS = ['id', 'title', 'triggers', 'owner', 'service', 'reviewed', 'imported_from'] as const;
type FrontKey = (typeof FRONT_KEYS)[number];

export type RunbookAction =
  | { kind: 'mcp'; tool: string; args: Record<string, unknown> }
  | { kind: 'shell'; command: string };

export interface RunbookStep {
  /** The number written in the file, 1-based and sequential. */
  n: number;
  /** Line in the file, 1-based. */
  line: number;
  tag: RunbookRisk;
  /** What the step is for, as written before the action. */
  text: string;
  action: RunbookAction;
}

export interface Runbook {
  id: string;
  title: string;
  owner?: string;
  /** Catalog service this runbook is for (catalog.ts), optional. */
  service?: string;
  triggers: string[];
  steps: RunbookStep[];
  /** Where it was read from, when it came from a file. */
  file?: string;
  /** false: an imported draft nobody has reviewed yet. It is never run. */
  reviewed?: boolean;
  /** Where an imported draft came from, e.g. "skill pdf-tools". */
  importedFrom?: string;
}

/** Why a runbook may not run, or undefined. Only an explicit reviewed: false stops one. */
export function unreviewedReason(runbook: Pick<Runbook, 'reviewed' | 'importedFrom' | 'id'>): string | undefined {
  if (runbook.reviewed !== false) return undefined;
  return 'runbook "' + runbook.id + '" is an unreviewed import' + (runbook.importedFrom === undefined ? '' : ' (' + runbook.importedFrom + ')') +
    ': read every step, then change "reviewed: false" to "reviewed: true" by hand';
}

export interface RunbookParseIssue {
  line: number;
  message: string;
}

export type RunbookParseResult =
  | { ok: true; runbook: Runbook }
  | { ok: false; errors: RunbookParseIssue[] };

/** One readable line per problem: "line 7: ...". */
export function formatParseErrors(errors: readonly RunbookParseIssue[]): string {
  return errors.map((issue) => 'line ' + issue.line + ': ' + issue.message).join('; ');
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code < 32 && code !== 9) || code === 127) return true;
  }
  return false;
}

function parseFrontValue(raw: string): { value?: unknown; error?: string } {
  const text = raw.trim();
  if (text.startsWith('[') || text.startsWith('"')) {
    try {
      return { value: JSON.parse(text) };
    } catch {
      return { error: 'is not valid: use "text" or ["one", "two"] (JSON quoting)' };
    }
  }
  return { value: text };
}

/**
 * Parse one runbook. Pure: no files, no tools. Every problem is collected so
 * `vigyl runbook validate` can list them all at once.
 */
export function parseRunbook(source: string, file?: string): RunbookParseResult {
  const errors: RunbookParseIssue[] = [];
  const lines = source.split(NL).map((line) => (line.endsWith(CR) ? line.slice(0, -1) : line).split(TAB).join('    '));

  if ((lines[0] ?? '').trim() !== '---') {
    return { ok: false, errors: [{ line: 1, message: 'a runbook starts with front matter: a line with only ---' }] };
  }
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if ((lines[i] ?? '').trim() === '---') {
      close = i;
      break;
    }
  }
  if (close === -1) return { ok: false, errors: [{ line: 1, message: 'the front matter is never closed with ---' }] };

  const front: Partial<Record<FrontKey, unknown>> = {};
  const frontLines: Partial<Record<FrontKey, number>> = {};
  for (let i = 1; i < close; i += 1) {
    const raw = lines[i] ?? '';
    const lineNo = i + 1;
    if (raw.trim() === '' || raw.trim().startsWith('#')) continue;
    if (hasControlChars(raw)) {
      errors.push({ line: lineNo, message: 'contains a control character' });
      continue;
    }
    const colon = raw.indexOf(':');
    if (colon <= 0) {
      errors.push({ line: lineNo, message: 'expected "key: value"' });
      continue;
    }
    const key = raw.slice(0, colon).trim();
    if (!(FRONT_KEYS as readonly string[]).includes(key)) {
      errors.push({ line: lineNo, message: 'unknown front matter key "' + key + '" (allowed: ' + FRONT_KEYS.join(', ') + ')' });
      continue;
    }
    if (key in front) {
      errors.push({ line: lineNo, message: '"' + key + '" is given twice' });
      continue;
    }
    const parsed = parseFrontValue(raw.slice(colon + 1));
    if (parsed.error !== undefined) {
      errors.push({ line: lineNo, message: key + ' ' + parsed.error });
      continue;
    }
    front[key as FrontKey] = parsed.value;
    frontLines[key as FrontKey] = lineNo;
  }
  const lineOf = (key: FrontKey): number => frontLines[key] ?? 1;

  const id = front.id;
  if (id === undefined) errors.push({ line: 1, message: 'front matter needs an id' });
  else if (typeof id !== 'string' || !RUNBOOK_ID_PATTERN.test(id)) {
    errors.push({ line: lineOf('id'), message: 'id must be 1 to 48 of a-z, 0-9 and -, starting with a letter or digit' });
  }

  let triggers: string[] = [];
  if (front.triggers !== undefined) {
    const value = front.triggers;
    const list = typeof value === 'string' ? (value === '' ? [] : [value]) : value;
    if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
      errors.push({ line: lineOf('triggers'), message: 'triggers must be a list of strings, e.g. ["too many connections"]' });
    } else {
      triggers = list.map((item: string) => item.trim());
      if (triggers.length > RUNBOOK_LIMITS.triggers) {
        errors.push({ line: lineOf('triggers'), message: 'at most ' + RUNBOOK_LIMITS.triggers + ' triggers' });
      }
      for (const trigger of triggers) {
        if (trigger.length < RUNBOOK_LIMITS.triggerMin || trigger.length > RUNBOOK_LIMITS.triggerMax) {
          errors.push({
            line: lineOf('triggers'),
            message: 'each trigger is ' + RUNBOOK_LIMITS.triggerMin + ' to ' + RUNBOOK_LIMITS.triggerMax + ' characters ("' + trigger + '" is not)',
          });
        }
      }
    }
  }
  let reviewed: boolean | undefined;
  if (front.reviewed !== undefined) {
    if (front.reviewed === 'true') reviewed = true;
    else if (front.reviewed === 'false') reviewed = false;
    else errors.push({ line: lineOf('reviewed'), message: 'reviewed must be true or false' });
  }
  if (front.imported_from !== undefined && (typeof front.imported_from !== 'string' || front.imported_from.length > 200)) {
    errors.push({ line: lineOf('imported_from'), message: 'imported_from must be text, up to 200 characters' });
  }
  for (const key of ['title', 'owner', 'service'] as const) {
    const value = front[key];
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '' || value.length > 200)) {
      errors.push({ line: lineOf(key), message: key + ' must be text, 1 to 200 characters' });
    }
  }

  let title = typeof front.title === 'string' ? front.title.trim() : '';
  const steps: RunbookStep[] = [];
  let inFence = false;
  for (let i = close + 1; i < lines.length; i += 1) {
    const raw = lines[i] ?? '';
    const lineNo = i + 1;
    const trimmed = raw.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (title === '' && trimmed.startsWith('# ')) title = trimmed.slice(2).trim();
    const match = STEP_PATTERN.exec(raw);
    if (match === null) continue;
    if (hasControlChars(raw)) {
      errors.push({ line: lineNo, message: 'contains a control character' });
      continue;
    }
    const number = Number(match[1]);
    const expected = steps.length + 1;
    const step = parseStep(match[2] ?? '', number, lineNo, errors);
    if (number !== expected) {
      errors.push({ line: lineNo, message: 'step numbered ' + number + ', expected ' + expected + ' (steps are numbered 1, 2, 3 in order)' });
    }
    if (step !== undefined) steps.push(step);
    else steps.push({ n: number, line: lineNo, tag: 'read', text: '', action: { kind: 'shell', command: '' } });
  }
  if (steps.length === 0) errors.push({ line: close + 1, message: 'no steps: write numbered lines like 1. [read] Check disk: `df -h`' });
  if (steps.length > RUNBOOK_LIMITS.steps) errors.push({ line: close + 1, message: 'at most ' + RUNBOOK_LIMITS.steps + ' steps' });

  if (errors.length > 0) return { ok: false, errors };
  const runbook: Runbook = {
    id: id as string,
    title: title === '' ? (id as string) : title.slice(0, 200),
    triggers,
    steps,
    ...(typeof front.owner === 'string' ? { owner: front.owner.trim() } : {}),
    ...(typeof front.service === 'string' ? { service: front.service.trim() } : {}),
    ...(file === undefined ? {} : { file }),
    ...(reviewed === undefined ? {} : { reviewed }),
    ...(typeof front.imported_from === 'string' && front.imported_from.trim() !== '' ? { importedFrom: front.imported_from.trim() } : {}),
  };
  return { ok: true, runbook };
}

function parseStep(body: string, n: number, line: number, errors: RunbookParseIssue[]): RunbookStep | undefined {
  const text = body.trim();
  if (!text.startsWith('[')) {
    errors.push({ line, message: 'step ' + n + ' has no tag: start it with [read], [write] or [destructive]' });
    return undefined;
  }
  const end = text.indexOf(']');
  if (end === -1) {
    errors.push({ line, message: 'step ' + n + ': the tag is not closed with ]' });
    return undefined;
  }
  const tag = text.slice(1, end).trim().toLowerCase();
  if (!(RUNBOOK_TAGS as readonly string[]).includes(tag)) {
    errors.push({ line, message: 'step ' + n + ': unknown tag [' + text.slice(1, end) + '] (use read, write or destructive)' });
    return undefined;
  }
  const rest = text.slice(end + 1);
  const parts = rest.split(BACKTICK);
  if (parts.length === 1) {
    errors.push({ line, message: 'step ' + n + ' has no action: put the MCP tool call or shell command in backticks' });
    return undefined;
  }
  if (parts.length % 2 === 0) {
    errors.push({ line, message: 'step ' + n + ': a backtick is not closed' });
    return undefined;
  }
  if (parts.length > 3) {
    errors.push({ line, message: 'step ' + n + ' has more than one backticked action; give each its own step' });
    return undefined;
  }
  const actionText = (parts[1] ?? '').trim();
  if (actionText === '') {
    errors.push({ line, message: 'step ' + n + ': the backticks are empty' });
    return undefined;
  }
  if (actionText.length > RUNBOOK_LIMITS.actionChars) {
    errors.push({ line, message: 'step ' + n + ': the action is longer than ' + RUNBOOK_LIMITS.actionChars + ' characters' });
    return undefined;
  }
  const action = parseAction(actionText);
  if ('error' in action) {
    errors.push({ line, message: 'step ' + n + ': ' + action.error });
    return undefined;
  }
  let description = (parts[0] ?? '').trim();
  while (description.endsWith(':')) description = description.slice(0, -1).trim();
  if (description === '') description = actionText;
  return { n, line, tag: tag as RunbookRisk, text: description, action };
}

/**
 * `name {json}` is an MCP call; anything else is a shell command. A name
 * followed by something that starts with { but is not a JSON object is an
 * error rather than a shell command, so a placeholder like the guide's
 * `k8s_restart {deployment}` is caught instead of sent to a shell.
 */
export function parseAction(text: string): RunbookAction | { error: string } {
  const space = text.indexOf(' ');
  if (space > 0) {
    const name = text.slice(0, space);
    const rest = text.slice(space + 1).trim();
    if (rest.startsWith('{') && TOOL_NAME_PATTERN.test(name)) {
      let args: unknown;
      try {
        args = JSON.parse(rest);
      } catch {
        return { error: 'the arguments to ' + name + ' are not valid JSON (MCP arguments are a JSON object, never shell)' };
      }
      if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        return { error: 'the arguments to ' + name + ' must be a JSON object' };
      }
      return { kind: 'mcp', tool: name, args: args as Record<string, unknown> };
    }
  }
  return { kind: 'shell', command: text };
}

/** The action as one line, for approvals, dry runs and the audit log. */
export function describeAction(action: RunbookAction): string {
  return action.kind === 'mcp' ? action.tool + ' ' + JSON.stringify(action.args) : action.command;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** <workspace>/.vigyl/runbooks, the same state directory as agents and the audit log. */
export function runbooksDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', 'runbooks');
}

/** A runbook runs commands, so like an agent file it must be this user's and not writable by others. */
function ownershipProblem(stat: fs.Stats, what: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && stat.uid !== uid) return what + ' is not owned by this user';
  if ((stat.mode & 0o022) !== 0) return what + ' is writable by group or others (chmod 600)';
  return undefined;
}

export type RunbookFileResult = { ok: true; runbook: Runbook } | { ok: false; reason: string };

/** Read and parse one file. Never follows a symlink; refuses big or shared-writable files. */
export function loadRunbookFile(file: string, options: { checkOwner?: boolean } = {}): RunbookFileResult {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return { ok: false, reason: 'no such file' };
  }
  if (!stat.isFile()) return { ok: false, reason: 'not a regular file' };
  if (stat.size > RUNBOOK_LIMITS.fileBytes) return { ok: false, reason: 'larger than ' + RUNBOOK_LIMITS.fileBytes + ' bytes' };
  if (options.checkOwner !== false) {
    const problem = ownershipProblem(stat, 'the file');
    if (problem !== undefined) return { ok: false, reason: problem };
  }
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    return { ok: false, reason: 'could not be read: ' + (err instanceof Error ? err.message : String(err)) };
  }
  const parsed = parseRunbook(text, file);
  return parsed.ok ? { ok: true, runbook: parsed.runbook } : { ok: false, reason: formatParseErrors(parsed.errors) };
}

export interface LoadedRunbooks {
  runbooks: Map<string, Runbook>;
  skipped: Array<{ file: string; reason: string }>;
}

/** Every valid runbook in the workspace, by id. Invalid files are listed, never half-used. */
export function loadRunbooks(workspaceRoot: string): LoadedRunbooks {
  const dir = runbooksDir(workspaceRoot);
  const result: LoadedRunbooks = { runbooks: new Map(), skipped: [] };
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return result;
  }
  const dirProblem = !dirStat.isDirectory() ? 'the runbooks path is not a directory' : ownershipProblem(dirStat, 'the runbooks directory');
  if (dirProblem !== undefined) {
    result.skipped.push({ file: dir, reason: dirProblem });
    return result;
  }
  const entries = fs.readdirSync(dir).filter((entry) => entry.endsWith('.md')).sort();
  for (const entry of entries.slice(0, RUNBOOK_LIMITS.files)) {
    const file = path.join(dir, entry);
    const loaded = loadRunbookFile(file);
    if (!loaded.ok) {
      result.skipped.push({ file, reason: loaded.reason });
      continue;
    }
    const unreviewed = unreviewedReason(loaded.runbook);
    if (unreviewed !== undefined) {
      result.skipped.push({ file, reason: unreviewed });
      continue;
    }
    if (result.runbooks.has(loaded.runbook.id)) {
      result.skipped.push({ file, reason: 'id "' + loaded.runbook.id + '" is already used by another file' });
      continue;
    }
    result.runbooks.set(loaded.runbook.id, loaded.runbook);
  }
  if (entries.length > RUNBOOK_LIMITS.files) {
    result.skipped.push({ file: dir, reason: 'only the first ' + RUNBOOK_LIMITS.files + ' runbooks are read' });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Risk
// ---------------------------------------------------------------------------

export function higherRisk(a: RunbookRisk, b: RunbookRisk): RunbookRisk {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

/** Correction X-1: only read runs without a person. */
export function needsApproval(risk: RunbookRisk): boolean {
  return risk !== 'read';
}

export interface RiskContext {
  findTool(name: string): McpTool | undefined;
  /** hitl.require_for. */
  triggers: readonly string[];
  security: Pick<SecurityLayer, 'validateCommand' | 'requiresApproval'>;
}

export interface StepAssessment {
  /** The higher of the tag and the system's view; what the run acts on. */
  risk: RunbookRisk;
  tag: RunbookRisk;
  system: RunbookRisk;
  reasons: string[];
  /** The blocklist refuses this shell command: the step can never run. */
  blocked?: string;
  /** The MCP tool is not connected: the step cannot run here. */
  unavailable?: string;
}

/** Shell programs that only read, with a check of their arguments where it matters. */
const READ_ONLY_PROGRAMS: Record<string, (args: string[]) => boolean> = (() => {
  const always = (): boolean => true;
  const sub = (allowed: string[]) => (args: string[]): boolean => {
    const first = args.find((arg) => !arg.startsWith('-'));
    return first !== undefined && allowed.includes(first);
  };
  const none = (forbidden: string[]) => (args: string[]): boolean =>
    !args.some((arg) => forbidden.some((bad) => arg === bad || arg.startsWith(bad + '=')));
  const table: Record<string, (args: string[]) => boolean> = {};
  for (const name of [
    'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'sort', 'uniq', 'cut', 'tr', 'ls', 'stat', 'file',
    'df', 'du', 'free', 'uptime', 'ps', 'pgrep', 'ss', 'netstat', 'lsof', 'date', 'whoami', 'id', 'hostname',
    'uname', 'which', 'pwd', 'echo', 'dmesg', 'vmstat', 'iostat', 'mpstat', 'nproc', 'getent', 'dig',
    'nslookup', 'host', 'jq', 'true',
  ]) {
    table[name] = always;
  }
  table.ping = (args) => args.includes('-c');
  table.top = (args) => args.includes('-b');
  table.find = none(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);
  table.journalctl = none(['--vacuum-size', '--vacuum-time', '--vacuum-files', '--rotate', '--flush', '--sync', '--relinquish-var']);
  table.curl = none(['-X', '--request', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '-F', '--form', '-T', '--upload-file', '-o', '--output', '-O', '--remote-name', '-K', '--config', '-c', '--cookie-jar']);
  table.nginx = (args) => args.length > 0 && args.every((arg) => arg === '-t' || arg === '-T' || arg === '-v' || arg === '-V');
  table.systemctl = sub(['status', 'is-active', 'is-enabled', 'is-failed', 'show', 'list-units', 'list-timers', 'cat']);
  const dockerRead = sub(['ps', 'logs', 'inspect', 'images', 'top', 'port', 'version', 'info', 'stats']);
  table.docker = (args) => {
    const plain = args.filter((arg) => !arg.startsWith('-'));
    return dockerRead(args) || (plain[0] === 'system' && plain[1] === 'df' && plain.length === 2);
  };
  table.kubectl = sub(['get', 'describe', 'logs', 'top', 'version', 'explain', 'api-resources']);
  table.git = sub(['status', 'log', 'diff', 'show', 'branch', 'rev-parse']);
  table.pm2 = sub(['list', 'ls', 'status', 'describe', 'show', 'logs', 'jlist']);
  table.node = (args) => args.length === 1 && (args[0] === '--version' || args[0] === '-v');
  return table;
})();

const DESTRUCTIVE_PROGRAMS = new Set(['rm', 'rmdir', 'kill', 'pkill', 'killall', 'shred', 'truncate', 'dd', 'wipefs', 'fdisk']);
const DESTRUCTIVE_SUBCOMMANDS: Record<string, string[]> = {
  docker: ['rm', 'rmi', 'kill', 'prune'],
  kubectl: ['delete', 'drain'],
  systemctl: ['stop', 'disable', 'mask', 'kill'],
  git: ['clean'],
};
const DESTRUCTIVE_PHRASES = [
  'drop table', 'drop database', 'drop schema', 'truncate table', 'delete from', 'pg_terminate_backend',
  'flushall', 'flushdb', 'reset --hard', 'push --force', 'push -f',
];

/** Split on whitespace, keeping quoted text together. Not a shell parser; only used to look. */
function words(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote = '';
  let has = false;
  for (const char of text) {
    if (quote !== '') {
      if (char === quote) quote = '';
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      has = true;
      continue;
    }
    if (char === ' ' || char === TAB) {
      if (has || current !== '') out.push(current);
      current = '';
      has = false;
      continue;
    }
    current += char;
    has = true;
  }
  if (has || current !== '') out.push(current);
  return out;
}

/**
 * Split a command into pipeline segments, or say why it cannot count as
 * read-only: anything a shell would treat as a second command, a redirect, a
 * substitution or a variable makes it a write.
 */
function pipelineSegments(command: string): { segments: string[] } | { reason: string } {
  const segments: string[] = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < command.length; i += 1) {
    const char = command.charAt(i);
    if (quote === "'") {
      if (char === "'") quote = '';
      current += char;
      continue;
    }
    if (char === '$' || char === BACKTICK || char === String.fromCharCode(92)) {
      return { reason: 'it uses a variable, substitution or escape' };
    }
    if (quote === '"') {
      if (char === '"') quote = '';
      current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === ';' || char === '&' || char === '>' || char === '<' || char === '(' || char === ')' || char === NL) {
      return { reason: 'it chains, redirects or groups commands' };
    }
    if (char === '|') {
      if (command.charAt(i + 1) === '|') return { reason: 'it chains commands' };
      segments.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (quote !== '') return { reason: 'a quote is not closed' };
  segments.push(current);
  if (segments.some((segment) => segment.trim() === '')) return { reason: 'a pipe has an empty side' };
  return { segments };
}

function programName(word: string): string {
  const slash = word.lastIndexOf('/');
  return (slash === -1 ? word : word.slice(slash + 1)).toLowerCase();
}

/** The system's own view of a shell command, before the tag or the operator's words. */
export function classifyShellCommand(command: string): { risk: RunbookRisk; reason: string } {
  const lower = words(command.toLowerCase()).join(' ');
  for (const phrase of DESTRUCTIVE_PHRASES) {
    if (lower.includes(phrase)) return { risk: 'destructive', reason: 'it contains "' + phrase + '"' };
  }
  const loose = command.split('|').join(' ; ').split('&').join(' ; ').split(';');
  for (const part of loose) {
    const ws = words(part.trim());
    if (ws.length === 0) continue;
    const program = programName(ws[0] ?? '');
    if (DESTRUCTIVE_PROGRAMS.has(program)) return { risk: 'destructive', reason: 'it runs ' + program };
    // The first two plain words, so "docker system prune" counts as well as "docker prune".
    const subs = DESTRUCTIVE_SUBCOMMANDS[program];
    const hit = subs === undefined ? undefined : ws.slice(1).filter((w) => !w.startsWith('-')).slice(0, 2).find((w) => subs.includes(w));
    if (hit !== undefined) return { risk: 'destructive', reason: 'it runs ' + program + ' ' + hit };
  }

  const split = pipelineSegments(command);
  if ('reason' in split) return { risk: 'write', reason: split.reason };
  for (const segment of split.segments) {
    const ws = words(segment.trim());
    const head = ws[0] ?? '';
    if (head.includes('=')) return { risk: 'write', reason: 'it sets an environment variable' };
    const program = programName(head);
    const check = READ_ONLY_PROGRAMS[program];
    if (check === undefined) return { risk: 'write', reason: program + ' is not on the read-only list' };
    if (!check(ws.slice(1))) return { risk: 'write', reason: program + ' is not read-only with these arguments' };
  }
  return { risk: 'read', reason: 'every program in it only reads' };
}

/** What a step will really be treated as, and why. */
export function assessStep(step: RunbookStep, context: RiskContext): StepAssessment {
  const reasons: string[] = [];
  let system: RunbookRisk = 'read';
  let blocked: string | undefined;
  let unavailable: string | undefined;

  if (step.action.kind === 'mcp') {
    const tool = context.findTool(step.action.tool);
    const call: McpToolCall = {
      tool: step.action.tool,
      serverId: tool?.serverId ?? '',
      args: step.action.args,
      description: step.text,
    };
    const gate = toolGate(tool, call, context.triggers);
    if (tool === undefined) {
      system = 'write';
      unavailable = '"' + step.action.tool + '" is not a connected MCP tool';
    } else if (tool.destructive) {
      system = 'destructive';
    } else if (gate.needsApproval) {
      system = 'write';
    }
    reasons.push(...gate.reasons);
  } else {
    const command = step.action.command;
    try {
      context.security.validateCommand(command);
    } catch (err) {
      blocked = (err instanceof Error ? err.message : String(err)).split(NL)[0] ?? 'blocked';
    }
    const shell = classifyShellCommand(command);
    system = shell.risk;
    if (shell.risk !== 'read') reasons.push(shell.reason);
    for (const trigger of context.triggers) {
      if (context.security.requiresApproval(command, [trigger])) {
        system = higherRisk(system, 'write');
        reasons.push('it matches the "' + trigger + '" approval rule');
      }
    }
  }

  const risk = higherRisk(step.tag, system);
  if (RISK_RANK[system] > RISK_RANK[step.tag]) {
    reasons.unshift('tagged [' + step.tag + '] but treated as ' + system + ': a tag can only raise the risk');
  } else if (RISK_RANK[step.tag] > RISK_RANK[system]) {
    reasons.unshift('the runbook tags it [' + step.tag + ']');
  }
  return {
    risk,
    tag: step.tag,
    system,
    reasons,
    ...(blocked === undefined ? {} : { blocked }),
    ...(unavailable === undefined ? {} : { unavailable }),
  };
}

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

export interface DryRunStep {
  step: RunbookStep;
  assessment: StepAssessment;
}

/** Each step with its effective risk. Runs nothing. */
export function dryRun(runbook: Runbook, context: RiskContext): DryRunStep[] {
  return runbook.steps.map((step) => ({ step, assessment: assessStep(step, context) }));
}

export function formatDryRun(runbook: Runbook, steps: readonly DryRunStep[]): string {
  const lines = ['Dry run of ' + runbook.id + ' (' + runbook.title + '): nothing is run.'];
  for (const { step, assessment } of steps) {
    const verdict = assessment.blocked !== undefined
      ? 'BLOCKED: ' + assessment.blocked
      : assessment.unavailable !== undefined
        ? 'cannot run here: ' + assessment.unavailable
        : needsApproval(assessment.risk)
          ? 'asks a person first'
          : 'runs directly';
    lines.push(step.n + '. [' + step.tag + '] ' + step.text);
    lines.push('   ' + (step.action.kind === 'mcp' ? 'tool:  ' : 'shell: ') + describeAction(step.action));
    lines.push('   effective risk: ' + assessment.risk + ' -> ' + verdict);
    for (const reason of assessment.reasons) lines.push('   - ' + reason);
  }
  return lines.join(NL);
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export type StepStatus = 'ok' | 'failed' | 'denied' | 'pending' | 'blocked' | 'unanswered';

export interface StepOutcome {
  n: number;
  text: string;
  tag: RunbookRisk;
  risk: RunbookRisk;
  status: StepStatus;
  output?: string;
}

/**
 * What the approval path answered. 'pending' means a person was asked and the
 * run resumes when they answer (the daemon's ApprovalStore); 'unavailable'
 * means nobody could be asked (a CLI with no terminal).
 */
export type ApprovalDecision = 'approved' | 'denied' | 'pending' | 'unavailable';

export interface StepApprovalRequest {
  runbook: Runbook;
  step: RunbookStep;
  index: number;
  assessment: StepAssessment;
  done: readonly StepOutcome[];
}

export interface RunbookRunDeps extends RiskContext {
  runShell(command: string): Promise<{ exitCode: number; output: string }>;
  callTool(call: McpToolCall): Promise<{ isError: boolean; text: string }>;
  requestApproval(request: StepApprovalRequest): Promise<ApprovalDecision>;
  /** Hash-chained audit log; audit-log.ts's audit() bound to the workspace. */
  audit(input: AuditInput): void;
  actor: string;
  onProgress?: (line: string) => void;
  /** Part 3 feature 157: per-step state for .vigyl/runs (durable-runs.ts). */
  journal?: StepJournal;
}

export interface RunbookRunOptions {
  /** Index to start from (resuming after an approval). */
  startAt?: number;
  /** The one step index a claimed approval was for. Nothing else is pre-approved. */
  approvedIndex?: number;
  /** Outcomes of the steps already run, for the transcript. */
  done?: readonly StepOutcome[];
}

export type RunbookRunStatus = 'done' | 'failed' | 'denied' | 'pending' | 'blocked' | 'unanswered';

export interface RunbookRunResult {
  status: RunbookRunStatus;
  runbookId: string;
  /** The step number it stopped at, when it stopped early. */
  at?: number;
  /** Index of that step (for resuming a pending one). */
  index?: number;
  steps: StepOutcome[];
}

function tail(text: string, max: number): string {
  const clean = text.trim();
  return clean.length <= max ? clean : '...' + clean.slice(clean.length - max);
}

function stepAudit(deps: RunbookRunDeps, runbook: Runbook, step: RunbookStep, risk: RunbookRisk, status: StepStatus, extra: Record<string, unknown> = {}): void {
  const outcome = status === 'ok' ? 'success' : status === 'failed' ? 'failure' : status === 'pending' ? 'pending' : 'denied';
  try {
    deps.audit({
      type: 'runbook_step',
      actor: deps.actor,
      target: runbook.id + '#' + step.n,
      outcome,
      detail: {
        runbook: runbook.id,
        step: step.n,
        tag: step.tag,
        risk,
        status,
        kind: step.action.kind,
        action: describeAction(step.action).slice(0, 300),
        ...extra,
      },
    });
  } catch {
    // audit() never throws; a fake that does must not change the run.
  }
}

/**
 * Walk the steps. read steps run directly; every other step goes to
 * deps.requestApproval first. Stops at the first step that is denied, fails,
 * is refused by the blocklist, cannot run here, or is left waiting.
 */
export async function runRunbook(runbook: Runbook, deps: RunbookRunDeps, options: RunbookRunOptions = {}): Promise<RunbookRunResult> {
  const steps: StepOutcome[] = [...(options.done ?? [])];
  const start = Math.max(0, options.startAt ?? 0);
  const stop = (status: RunbookRunStatus, index: number): RunbookRunResult => ({
    status,
    runbookId: runbook.id,
    at: runbook.steps[index]?.n ?? index + 1,
    index,
    steps,
  });

  // An unreviewed import never runs, however it reached here.
  const unreviewed = unreviewedReason(runbook);
  if (unreviewed !== undefined) {
    deps.onProgress?.(unreviewed);
    return { status: 'blocked', runbookId: runbook.id, at: runbook.steps[start]?.n ?? 1, index: start, steps };
  }

  for (let index = start; index < runbook.steps.length; index += 1) {
    const step = runbook.steps[index] as RunbookStep;
    const assessment = assessStep(step, deps);
    const base = { n: step.n, text: step.text, tag: step.tag, risk: assessment.risk };
    // Part 3 feature 160: a task out of budget or time runs no further step.
    const hit = limitHit();
    if (hit !== undefined) {
      steps.push({ ...base, status: 'failed', output: hit.message });
      deps.journal?.finished(index, 'failed', hit.message, steps);
      return stop('failed', index);
    }
    deps.onProgress?.('Step ' + step.n + '/' + runbook.steps.length + ' [' + assessment.risk + '] ' + step.text);

    if (assessment.blocked !== undefined) {
      steps.push({ ...base, status: 'blocked', output: assessment.blocked });
      deps.journal?.finished(index, 'failed', assessment.blocked, steps);
      stepAudit(deps, runbook, step, assessment.risk, 'blocked', { reason: assessment.blocked.slice(0, 200) });
      return stop('blocked', index);
    }
    if (assessment.unavailable !== undefined) {
      steps.push({ ...base, status: 'failed', output: assessment.unavailable });
      deps.journal?.finished(index, 'failed', assessment.unavailable, steps);
      stepAudit(deps, runbook, step, assessment.risk, 'failed', { reason: assessment.unavailable });
      return stop('failed', index);
    }

    let approved = false;
    if (needsApproval(assessment.risk)) {
      if (options.approvedIndex === index) {
        approved = true;
        deps.journal?.approved(index);
      } else {
        let decision: ApprovalDecision;
        try {
          decision = await deps.requestApproval({ runbook, step, index, assessment, done: steps });
        } catch {
          decision = 'unavailable';
        }
        if (decision === 'pending') {
          deps.journal?.waiting(index, steps);
          steps.push({ ...base, status: 'pending' });
          stepAudit(deps, runbook, step, assessment.risk, 'pending', { reasons: assessment.reasons.slice(0, 5) });
          return stop('pending', index);
        }
        if (decision !== 'approved') {
          const status: StepStatus = decision === 'denied' ? 'denied' : 'unanswered';
          steps.push({ ...base, status });
          deps.journal?.finished(index, 'denied', status, steps);
          stepAudit(deps, runbook, step, assessment.risk, status);
          return stop(status, index);
        }
        approved = true;
        deps.journal?.approved(index);
      }
    }

    deps.journal?.started(index);
    let ok = false;
    let output = '';
    try {
      if (step.action.kind === 'mcp') {
        const tool = deps.findTool(step.action.tool);
        const result = await deps.callTool({
          tool: step.action.tool,
          serverId: tool?.serverId ?? '',
          args: step.action.args,
          description: runbook.title + ', step ' + step.n + ': ' + step.text,
        });
        ok = !result.isError;
        output = result.text;
      } else {
        const result = await deps.runShell(step.action.command);
        ok = result.exitCode === 0;
        output = result.output + (ok ? '' : NL + '(exit code ' + result.exitCode + ')');
      }
    } catch (err) {
      ok = false;
      output = (err instanceof Error ? err.message : String(err)).split(NL)[0] ?? 'failed';
    }
    const status: StepStatus = ok ? 'ok' : 'failed';
    steps.push({ ...base, status, output: tail(output, RUNBOOK_LIMITS.outputChars) });
    deps.journal?.finished(index, ok ? 'done' : 'failed', tail(output, RUNBOOK_LIMITS.outputChars), steps);
    stepAudit(deps, runbook, step, assessment.risk, status, approved ? { approved: true } : {});
    deps.onProgress?.('Step ' + step.n + ': ' + (ok ? 'ok' : 'failed'));
    if (!ok) return stop('failed', index);
  }
  return { status: 'done', runbookId: runbook.id, steps };
}

const STATUS_MARK: Record<StepStatus, string> = {
  ok: 'ok',
  failed: 'FAILED',
  denied: 'denied, not run',
  pending: 'waiting for approval',
  blocked: 'refused by the blocklist',
  unanswered: 'nobody could approve it, not run',
};

/** One summary line, for the result title. */
export function summarizeRun(runbook: Runbook, result: RunbookRunResult): string {
  const name = 'Runbook ' + runbook.id;
  switch (result.status) {
    case 'done':
      return name + ': done, ' + runbook.steps.length + ' step(s)';
    case 'pending':
      return name + ': step ' + result.at + ' needs approval';
    case 'denied':
      return name + ': stopped at step ' + result.at + ', denied';
    case 'unanswered':
      return name + ': stopped at step ' + result.at + ', nobody approved it';
    case 'blocked':
      return name + ': stopped at step ' + result.at + ', refused by the blocklist';
    default:
      return name + ': stopped at step ' + result.at + ', it failed';
  }
}

/** Every step that ran or stopped the run, with its output. */
export function formatRunTranscript(runbook: Runbook, result: RunbookRunResult): string {
  const lines = [summarizeRun(runbook, result) + ' (' + runbook.title + ')'];
  for (const step of result.steps) {
    lines.push(step.n + '. [' + step.risk + '] ' + step.text + ': ' + STATUS_MARK[step.status]);
    if (step.output !== undefined && step.output !== '') {
      for (const line of step.output.split(NL).slice(-20)) lines.push('   ' + line);
    }
  }
  const remaining = runbook.steps.length - result.steps.length;
  if (result.status !== 'done' && result.status !== 'pending' && remaining > 0) lines.push(remaining + ' later step(s) not run.');
  return lines.join(NL);
}

// ---------------------------------------------------------------------------
// Matching alerts to runbooks
// ---------------------------------------------------------------------------

export interface RunbookMatch {
  runbook: Runbook;
  trigger: string;
}

/**
 * Runbooks whose triggers appear in this alert or log text, case-insensitive.
 * A match is only ever a suggestion: nothing here runs anything.
 */
export function matchRunbooks(text: string, runbooks: Iterable<Runbook>, limit = 3): RunbookMatch[] {
  const haystack = text.toLowerCase();
  const out: RunbookMatch[] = [];
  for (const runbook of runbooks) {
    const trigger = runbook.triggers.find((t) => t.length >= RUNBOOK_LIMITS.triggerMin && haystack.includes(t.toLowerCase()));
    if (trigger !== undefined) out.push({ runbook, trigger });
    if (out.length >= limit) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The /runbook command
// ---------------------------------------------------------------------------

export type RunbookRequest =
  | { action: 'run'; id: string; dryRun: boolean }
  | { action: 'list' }
  | { action: 'usage'; message: string };

export const RUNBOOK_USAGE = 'Usage: /runbook run <id> [--dry-run], or /runbook list';

/** "/runbook ..." from any channel. undefined when the text is not a runbook command. */
export function parseRunbookCommand(text: string): RunbookRequest | undefined {
  const ws = text.trim().split(' ').filter((w) => w !== '');
  if ((ws[0] ?? '').toLowerCase() !== '/runbook') return undefined;
  const verb = (ws[1] ?? '').toLowerCase();
  if (verb === 'list' && ws.length === 2) return { action: 'list' };
  if (verb === 'run') {
    const rest = ws.slice(2);
    const dryRun = rest.includes('--dry-run');
    const ids = rest.filter((w) => w !== '--dry-run');
    const id = ids[0] ?? '';
    if (ids.length !== 1 || !RUNBOOK_ID_PATTERN.test(id)) return { action: 'usage', message: RUNBOOK_USAGE };
    return { action: 'run', id, dryRun };
  }
  return { action: 'usage', message: RUNBOOK_USAGE };
}
