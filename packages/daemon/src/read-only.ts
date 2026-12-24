/**
 * Read-only access for investigation (Month 13, features 21 and 22).
 *
 * The guide's hard rule: an investigation may only call read tools, and that
 * is enforced in code, not in the prompt. Two things here do the enforcing:
 *
 *   `ReadOnlyHub`        wraps McpHub. callTool throws (and audits) for any
 *                        tool that is unknown, in ALWAYS_APPROVE, from a
 *                        plugin, destructive, not declared readOnlyHint:true,
 *                        or that the approval gate would stop.
 *   `buildCheckCommand`  turns a typed check ({ name, args }) into one of a
 *                        fixed set of read commands. The model never writes
 *                        the command string: it picks a name from the menu
 *                        and supplies arguments this code validates and
 *                        quotes. Anything else is refused.
 *
 * Neither consults the model. A hypothesis that asks for k8s_delete_pod, or
 * for "rm -rf /", is refused here whatever the model said about it.
 */
import { realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { logger } from './logger';
import { ALWAYS_APPROVE, toolGate, type McpCallResult, type McpTool } from './mcp-guy';
import { isContained, SecurityLayer } from './security';

export type RefusalCode =
  | 'unknown_tool'
  | 'always_approve'
  | 'plugin_tool'
  | 'destructive'
  | 'not_read_only'
  | 'gate'
  | 'bad_args'
  | 'unknown_command'
  | 'unsupported_platform'
  | 'path_not_allowed';

export class ReadOnlyRefusal extends Error {
  constructor(
    readonly code: RefusalCode,
    readonly subject: string,
    message: string,
  ) {
    super(message);
    this.name = 'ReadOnlyRefusal';
  }
}

/** What is told about each refusal; the daemon writes it to the audit log. */
export interface RefusalRecord {
  kind: 'tool' | 'command';
  subject: string;
  code: RefusalCode;
  reason: string;
}

export type RefusalSink = (record: RefusalRecord) => void;

/** The slice of McpHub used here, so tests can pass a fake. */
export interface HubLike {
  findTool(name: string): McpTool | undefined;
  getToolManifest(): readonly McpTool[];
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
}

/** Arguments to one tool call are kept small: a check reads, it does not upload. */
export const MAX_TOOL_ARGS_BYTES = 2_048;

/**
 * Why this tool may not be called by an investigation, or undefined when it
 * may. Every condition fails closed.
 */
export function readOnlyVerdict(tool: McpTool | undefined, name: string): { code: RefusalCode; reason: string } | undefined {
  if (ALWAYS_APPROVE.has(name)) return { code: 'always_approve', reason: `"${name}" changes something; Vigyl always asks before it` };
  if (tool === undefined) return { code: 'unknown_tool', reason: `"${name}" is not a tool this daemon knows about` };
  // A plugin's readOnly flag is the operator's trust_tools list, not the
  // tool's own annotation: investigation does not run third-party code.
  if (tool.plugin === true) return { code: 'plugin_tool', reason: `"${name}" comes from a plugin` };
  if (tool.destructive) return { code: 'destructive', reason: `"${name}" declares itself destructive` };
  if (tool.readOnly !== true) return { code: 'not_read_only', reason: `"${name}" is not declared read-only` };
  // Belt and braces: whatever the gate would stop, investigation refuses.
  const gate = toolGate(tool, { tool: name, serverId: tool.serverId, args: {}, description: '' });
  if (gate.needsApproval) return { code: 'gate', reason: gate.reasons.join('; ') };
  return undefined;
}

/** A plain JSON object of strings, numbers, booleans and short arrays of them. */
export function checkToolArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new ReadOnlyRefusal('bad_args', 'args', 'Tool arguments must be a JSON object.');
  }
  let text: string;
  try {
    text = JSON.stringify(args);
  } catch {
    throw new ReadOnlyRefusal('bad_args', 'args', 'Tool arguments could not be serialised.');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_TOOL_ARGS_BYTES) {
    throw new ReadOnlyRefusal('bad_args', 'args', `Tool arguments are over ${MAX_TOOL_ARGS_BYTES} bytes.`);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

export class ReadOnlyHub {
  constructor(
    private readonly hub: HubLike,
    private readonly onRefusal: RefusalSink = () => undefined,
  ) {}

  /** The tools an investigation may call: the menu shown to the model. */
  readTools(): McpTool[] {
    return this.hub.getToolManifest().filter((tool) => readOnlyVerdict(tool, tool.name) === undefined);
  }

  /** The hub lists this tool at all, read or not. */
  knows(name: string): boolean {
    return this.hub.findTool(name) !== undefined;
  }

  /** Why this tool may not be called, or undefined when it may. */
  verdict(name: string): { code: RefusalCode; reason: string } | undefined {
    return readOnlyVerdict(this.hub.findTool(name), name);
  }

  isReadTool(name: string): boolean {
    return readOnlyVerdict(this.hub.findTool(name), name) === undefined;
  }

  /** Call a read tool, or throw ReadOnlyRefusal (recorded) for anything else. */
  async callTool(name: string, args: unknown): Promise<McpCallResult> {
    const verdict = readOnlyVerdict(this.hub.findTool(name), name);
    if (verdict !== undefined) throw this.refuse('tool', name, verdict.code, verdict.reason);
    let checked: Record<string, unknown>;
    try {
      checked = checkToolArgs(args);
    } catch (err) {
      if (err instanceof ReadOnlyRefusal) throw this.refuse('tool', name, err.code, err.message);
      throw err;
    }
    return this.hub.callTool(name, checked);
  }

  /** Record a refusal made elsewhere (a command) through the same sink. */
  refuse(kind: 'tool' | 'command', subject: string, code: RefusalCode, reason: string): ReadOnlyRefusal {
    logger.warn('Investigation refused a non-read action', { kind, subject, code, reason });
    try {
      this.onRefusal({ kind, subject, code, reason });
    } catch (err) {
      logger.warn('Could not record an investigation refusal', { reason: err instanceof Error ? err.message : String(err) });
    }
    return new ReadOnlyRefusal(code, subject, reason);
  }
}

// ---------------------------------------------------------------------------
// The command allow-list
// ---------------------------------------------------------------------------

export const COMMAND_CHECKS = [
  'disk_usage',
  'memory',
  'uptime',
  'processes',
  'listening_ports',
  'service_status',
  'journal',
  'tail_file',
  'grep_count',
] as const;

export type CommandCheckName = (typeof COMMAND_CHECKS)[number];

/** One line per command for the model's menu: the name and the arguments it takes. */
export const COMMAND_MENU: Readonly<Record<CommandCheckName, string>> = {
  disk_usage: 'disk space per filesystem (df -h). No arguments.',
  memory: 'memory in use (free -m). No arguments. Linux only.',
  uptime: 'uptime and load average. No arguments.',
  processes: 'running processes with CPU and memory (ps aux). No arguments.',
  listening_ports: 'TCP ports that are listening (ss -tln). No arguments.',
  service_status: 'the status of a systemd unit. Arguments: {"unit": "nginx"}.',
  journal: 'the newest journal lines of a systemd unit. Arguments: {"unit": "nginx", "lines": 100} (lines 1-500).',
  tail_file: 'the last lines of a log file the operator allowed. Arguments: {"path": "/var/log/app.log", "lines": 100} (lines 1-500).',
  grep_count: 'how many lines of an allowed log file contain a fixed string. Arguments: {"path": "/var/log/app.log", "pattern": "timeout"}.',
};

export const MAX_COMMAND_LINES = 500;
const MAX_PATTERN_CHARS = 200;
const UNIT_PATTERN = new RegExp('^[A-Za-z0-9@._-]{1,128}$');

export interface CommandContext {
  /** Roots a tail_file or grep_count path must be inside (realpath'd here). */
  allowedPaths: readonly string[];
  /** Where relative paths resolve; the workspace root. */
  workspaceRoot: string;
  platform?: NodeJS.Platform;
}

/** A command built by this code, ready for the executor. */
export interface BuiltCommand {
  name: CommandCheckName;
  argv: string[];
  /** argv quoted for a POSIX shell. */
  command: string;
}

function isCommandCheckName(name: string): name is CommandCheckName {
  return (COMMAND_CHECKS as readonly string[]).includes(name);
}

/** Printable, no quote: safe inside single quotes in a POSIX shell. */
export function isSafeToken(token: string): boolean {
  if (token.length === 0 || token.length > 1024) return false;
  for (const char of token) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127 || code === 39) return false;
    if (code >= 0x80 && code <= 0x9f) return false;
    if (code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

export function shellQuote(token: string): string {
  return "'" + token + "'";
}

function argObject(args: unknown): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new ReadOnlyRefusal('bad_args', 'args', 'Command arguments must be a JSON object.');
  }
  return args as Record<string, unknown>;
}

function onlyKeys(name: string, args: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new ReadOnlyRefusal('bad_args', name, `"${name}" does not take an argument called "${key}".`);
    }
  }
}

function unitArg(name: string, args: Record<string, unknown>): string {
  const unit = args.unit;
  if (typeof unit !== 'string' || !UNIT_PATTERN.test(unit) || unit.startsWith('-')) {
    throw new ReadOnlyRefusal('bad_args', name, 'unit must be a service name: letters, digits, @ . _ and -, not starting with -.');
  }
  return unit;
}

function linesArg(name: string, args: Record<string, unknown>): number {
  const lines = args.lines ?? 100;
  if (typeof lines !== 'number' || !Number.isInteger(lines) || lines < 1 || lines > MAX_COMMAND_LINES) {
    throw new ReadOnlyRefusal('bad_args', name, `lines must be a whole number from 1 to ${MAX_COMMAND_LINES}.`);
  }
  return lines;
}

export const MAX_SINCE_MINUTES = 10_080;

function sinceArg(name: string, args: Record<string, unknown>): number {
  const since = args.since_minutes;
  if (typeof since !== 'number' || !Number.isInteger(since) || since < 1 || since > MAX_SINCE_MINUTES) {
    throw new ReadOnlyRefusal('bad_args', name, `since_minutes must be a whole number from 1 to ${MAX_SINCE_MINUTES}.`);
  }
  return since;
}

/** A file inside the allowed roots, by its real path. */
export function allowedFile(name: string, raw: unknown, context: CommandContext): string {
  if (typeof raw !== 'string' || raw.trim() === '' || raw.startsWith('~')) {
    throw new ReadOnlyRefusal('bad_args', name, 'path must be a file path (no "~").');
  }
  const absolute = path.resolve(context.workspaceRoot, raw);
  let real: string;
  try {
    real = realpathSync.native(absolute);
  } catch {
    // Same answer for "missing" and "outside": probing must not tell what exists.
    throw new ReadOnlyRefusal('path_not_allowed', name, 'That path is not one investigation may read.');
  }
  const roots: string[] = [];
  for (const root of context.allowedPaths) {
    try {
      roots.push(realpathSync.native(root));
    } catch {
      // A missing root grants nothing.
    }
  }
  if (!roots.some((root) => isContained(root, real))) {
    throw new ReadOnlyRefusal('path_not_allowed', name, 'That path is not one investigation may read.');
  }
  let isFile = false;
  try {
    isFile = statSync(real).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) throw new ReadOnlyRefusal('path_not_allowed', name, 'That path is not one investigation may read.');
  return real;
}

/**
 * The argv for one allow-listed check, built from validated arguments. Throws
 * ReadOnlyRefusal for a name off the list, unexpected or bad arguments, or a
 * path outside the allowed roots.
 */
export function buildCheckCommand(name: string, rawArgs: unknown, context: CommandContext): BuiltCommand {
  if (!isCommandCheckName(name)) {
    throw new ReadOnlyRefusal('unknown_command', name, `"${name}" is not on the investigation command list.`);
  }
  const platform = context.platform ?? process.platform;
  if (platform === 'win32') {
    throw new ReadOnlyRefusal('unsupported_platform', name, 'Command checks need a POSIX shell; this is Windows.');
  }
  const args = argObject(rawArgs);
  let argv: string[];
  switch (name) {
    case 'disk_usage':
      onlyKeys(name, args, []);
      argv = ['df', '-h'];
      break;
    case 'memory':
      onlyKeys(name, args, []);
      argv = ['free', '-m'];
      break;
    case 'uptime':
      onlyKeys(name, args, []);
      argv = ['uptime'];
      break;
    case 'processes':
      onlyKeys(name, args, []);
      argv = ['ps', 'aux'];
      break;
    case 'listening_ports':
      onlyKeys(name, args, []);
      argv = platform === 'linux' ? ['ss', '-tln'] : ['netstat', '-an'];
      break;
    case 'service_status':
      onlyKeys(name, args, ['unit']);
      argv = ['systemctl', 'status', unitArg(name, args), '--no-pager'];
      break;
    case 'journal': {
      onlyKeys(name, args, ['unit', 'lines', 'since_minutes']);
      argv = ['journalctl', '-u', unitArg(name, args), '--no-pager', '-n', String(linesArg(name, args))];
      // Part 2 (log search): an optional window, a whole number of minutes, one token.
      if (args.since_minutes !== undefined) argv.push('--since=-' + String(sinceArg(name, args)) + 'min');
      break;
    }
    case 'tail_file':
      onlyKeys(name, args, ['path', 'lines']);
      argv = ['tail', '-n', String(linesArg(name, args)), allowedFile(name, args.path, context)];
      break;
    case 'grep_count': {
      onlyKeys(name, args, ['path', 'pattern']);
      const pattern = args.pattern;
      if (typeof pattern !== 'string' || pattern.length > MAX_PATTERN_CHARS || !isSafeToken(pattern)) {
        throw new ReadOnlyRefusal('bad_args', name, `pattern must be printable text up to ${MAX_PATTERN_CHARS} characters, without a single quote.`);
      }
      // -F: a fixed string, never a regular expression; -e: a pattern starting with - is still a pattern.
      argv = ['grep', '-c', '-F', '-e', pattern, allowedFile(name, args.path, context)];
      break;
    }
  }
  for (const token of argv) {
    if (!isSafeToken(token)) throw new ReadOnlyRefusal('bad_args', name, 'An argument contains characters a check cannot pass.');
  }
  const command = argv.map(shellQuote).join(' ');
  // The executor checks the blocklist again; this is the same check, earlier.
  new SecurityLayer(context.workspaceRoot).validateCommand(command);
  return { name, argv, command };
}
