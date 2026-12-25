/**
 * Output monitor: a rolling window of recent output, plus the classifier that
 * decides what kind of failure just happened.
 *
 * This is the input to the self-healing loop (Day 6). The classification drives
 * whether Vigyl attempts an automatic fix at all, so a wrong label is not a
 * cosmetic problem: mislabelling a compile error as a config error sends the
 * Supervisor looking for the wrong thing and burns a retry.
 */
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { logger } from './logger';
import { SecurityLayer, isContained } from './security';
import type { AgentStateReporter } from './agent-state';

export const ERROR_TYPES = [
  'syntax_error',
  'dependency_missing',
  'config_error',
  'permission_error',
  'network_error',
  'build_error',
  'test_failure',
  // Added in Month 2 day 4, from the benchmark: both local models labelled
  // resource exhaustion and runtime crashes 'build_error' with high
  // confidence, and so did the rules by omission -- there was nowhere else for
  // them to go.
  'resource_exhausted',
  'runtime_error',
  'unknown',
] as const;

export type ErrorType = (typeof ERROR_TYPES)[number];

export interface ErrorContext {
  type: ErrorType;
  /** The single most relevant line, ready to show a human. */
  message: string;
  /** Path as it appeared in the output — relative to the workspace, usually. */
  file?: string;
  line?: number;
  column?: number;
  /** The tail of the output the classifier looked at. */
  rawLines: string[];
  exitCode: number;
  /** Which detector fired. Logged so misclassifications can be traced. */
  signal: string;
}

const DEFAULT_MAX_BUFFER_LINES = 500;
const DEFAULT_CONTEXT_LINES = 80;
/** A minified bundle on one line would otherwise eat the whole context window. */
const MAX_LINE_LENGTH = 4_000;

interface ClassificationRule {
  type: ErrorType;
  signal: string;
  patterns: readonly RegExp[];
}

/**
 * Ordered most-specific first; the first rule with a matching line wins.
 *
 * Order is load-bearing, and it is where the build guide's version goes wrong.
 * Its config check ran third and fired on `text.includes('config')` combined
 * with the word "error" anywhere in the output — so any project with a
 * vite.config.ts or tsconfig.json in its error output got labelled
 * config_error. Config is now checked late and matches only phrasing that is
 * genuinely about configuration.
 *
 * Likewise syntax runs before build: `error TS1005` contains "error TS", but a
 * TS1xxx code is a parse failure, not a type error, and the two want different
 * fixes.
 */
const RULES: readonly ClassificationRule[] = [
  {
    // First, ahead of everything. When a machine runs out of memory or disk,
    // every other error in the output is a symptom: an OOM build prints
    // "Cannot find module" because the compiler died halfway, and labelling
    // that dependency_missing sends the self-healing loop after an npm install
    // that will not help. Resource exhaustion is the cause, so it wins.
    type: 'resource_exhausted',
    signal: 'resource',
    patterns: [
      /out of memory/i,
      /OutOfMemoryError/,
      /\bENOMEM\b/,
      /heap (?:space|limit|out of memory)/i,
      /cannot allocate memory/i,
      /no space left on device/i,
      /\bENOSPC\b/,
      /disk (?:is )?full/i,
      /quota exceeded/i,
      /too many open files/i,
      /\bEMFILE\b/,
      /killed(?: process)?.*(?:out of memory|oom)/i,
      /\bexit code 137\b/,
    ],
  },
  {
    type: 'dependency_missing',
    signal: 'module-not-found',
    patterns: [
      /cannot find module/i,
      /module not found/i,
      /no module named/i,
      /ERR_MODULE_NOT_FOUND/,
      /could not resolve (?:dependency|import)/i,
      /unable to resolve dependency tree/i,
      /is not recognized as an internal or external command/i,
      /command not found/i,
      /npm ERR! 404/i,
      /package .+ is not installed/i,
      // A shared library the installed package depends on. Python and native
      // Node addons fail this way, and the message never says "module".
      /cannot open shared object file/i,
      /error while loading shared libraries/i,
      /\bImportError\b/,
      /DLL load failed/i,
      /symbol lookup error/i,
      /\bERR_DLOPEN_FAILED\b/,
    ],
  },
  {
    type: 'permission_error',
    signal: 'permission-denied',
    patterns: [
      /permission denied/i,
      /\bEACCES\b/,
      /\bEPERM\b/,
      /access is denied/i,
      /operation not permitted/i,
      /must be run as root/i,
    ],
  },
  {
    type: 'network_error',
    signal: 'network',
    patterns: [
      /\bENOTFOUND\b/,
      /\bECONNREFUSED\b/,
      /\bECONNRESET\b/,
      /\bETIMEDOUT\b/,
      /\bEAI_AGAIN\b/,
      /getaddrinfo/i,
      /socket hang up/i,
      /network (?:error|timeout|is unreachable)/i,
      /certificate has expired/i,
      /unable to get local issuer certificate/i,
      /connect (?:etimedout|econnrefused)/i,
    ],
  },
  {
    // Gradle, npm engines, and anything else refusing to run under the
    // installed toolchain. The code is fine; the machine is set up wrong.
    // Ahead of build_error, which would otherwise claim it via "build failed".
    type: 'config_error',
    signal: 'wrong-runtime',
    patterns: [
      /requires (?:java|jdk|node|node\.js|python|ruby|go|rust) [0-9][0-9.]*/i,
      /unsupported engine/i,
      /requires? (?:a )?(?:minimum|at least) version/i,
      /you are currently using (?:java|node|python) [0-9]/i,
    ],
  },
  {
    type: 'config_error',
    signal: 'loader-missing',
    patterns: [
      /need an appropriate loader/i,
      /no loader (?:is )?configured/i,
      /unknown file extension/i,
    ],
  },
  {
    type: 'syntax_error',
    signal: 'syntax',
    patterns: [
      /SyntaxError/,
      /unexpected token/i,
      /unexpected end of (?:input|file)/i,
      /parse error/i,
      /parsing error/i,
      /unterminated string/i,
      /error TS1\d{3}\b/, // TS1xxx is the syntax/grammar range
      /IndentationError/,
      /expected .+ but found/i,
      /dockerfile parse error/i,
      /module parse failed/i,
      /invalid syntax/i,
    ],
  },
  {
    type: 'build_error',
    signal: 'compile',
    patterns: [
      /error TS(?!1\d{3}\b)\d{3,4}\b/, // every TS code except the TS1xxx syntax range
      /failed to compile/i,
      /compilation (?:failed|error)/i,
      /build failed/i,
      /type error/i,
      /\[vite\]:? .*error/i,
      /webpack.*\berror\b/i,
      /rollup failed/i,
      /error: cannot find name/i,
      // Rust: error[E0502] and the compile summary that follows it.
      /error\[E[0-9]{4}\]/,
      /could not compile/i,
      // Go: "./handlers/user.go:27:2: declared and not used: ctx"
      /declared (?:and|but) not used/i,
      /\.go:[0-9]+:[0-9]+:/,
      /undefined: [A-Za-z_]/,
      // Java/Gradle phrasing that is about the code, not configuration.
      /cannot find symbol/i,
      /incompatible types/i,
    ],
  },
  {
    type: 'test_failure',
    signal: 'tests',
    patterns: [
      /\btests? failed\b/i,
      /test suite failed/i,
      /assertion(?:error)? ?(?:failed)?/i,
      /\bAssertionError\b/,
      /^\s*●\s/,
      /^\s*✕\s/,
      /^not ok \d+/,
      /\btests?:\s*\d+ (?:failed|failing)/i,
      /\d+ (?:tests?|specs?|examples?) (?:failed|failing)\b/i,
      /\d+ (?:failed|failing)\b.*\d+ (?:passed|passing)\b/i,
      /expected .+ (?:to (?:be|equal)|received)/i,
      /timeout of [0-9]+ ?ms exceeded/i,
      /test timed out after/i,
      /toMatchSnapshot/,
      /snapshots?:.*[0-9]+ failed/i,
      // A Rust panic raised from a test module. A panic elsewhere is a runtime
      // failure, so the ::tests:: marker is load-bearing.
      /thread '[^']*::tests?::[^']*' panicked/,
      /panicked at .*tests?[\/\\]/,
    ],
  },
  {
    // After tests, so a rejection thrown inside a test is still a test failure.
    // These are patchable: an unhandled rejection is usually a real code bug.
    type: 'runtime_error',
    signal: 'runtime',
    patterns: [
      /unhandled promise rejection/i,
      /\bUnhandledPromiseRejection\b/,
      /unhandledRejection/,
      /uncaught exception/i,
      /\bUncaughtException\b/,
      /segmentation fault/i,
      /\bSIGSEGV\b/,
      /fatal error in|fatal exception/i,
      /\bTypeError\b.*(?:undefined|null)/,
      /cannot read propert(?:y|ies) .+ of (?:undefined|null)/i,
      /\bNullPointerException\b/,
      /\bpanicked at\b/,
      // Node's "formatPrice is not defined" and a call on something that is
      // not callable: a typo or a missing import in the user's own code, so a
      // patch can fix them. Both used to fall through to unknown, which carries
      // no file, so self-heal had nothing to read (Month 5 Day 8).
      /ReferenceError: /,
      /TypeError: .+ is not a (?:function|constructor)/,
    ],
  },
  {
    type: 'config_error',
    signal: 'configuration',
    patterns: [
      /missing (?:required )?(?:environment variable|env var)/i,
      /environment variable .+ (?:is )?(?:not set|undefined|missing|required)/i,
      /invalid configuration/i,
      /configuration error/i,
      /missing script:/i,
      /no such file or directory.*\.env/i,
      /could not (?:find|load) (?:the )?config/i,
      /\.env.*(?:not found|missing)/i,
      // "FATAL: STRIPE_SECRET must be set before the server can start"
      /\b[A-Z][A-Z0-9_]{2,} (?:must be set|is required|not configured)\b/,
      /must be set (?:before|in|for)/i,
      // Terraform, and anything else rejecting an unknown setting.
      /unsupported argument/i,
      /unsupported block type/i,
      /an argument named .+ is not expected here/i,
      /unknown (?:option|setting|field|property)/i,
      // The resource the configuration points at was never created.
      /database .+ does not exist/i,
      /role .+ does not exist/i,
      /relation .+ does not exist/i,
      /bucket .+ does not exist/i,
      // Webpack and friends: the file is fine, nothing was configured to read it.
      /need an appropriate loader/i,
      /no loader (?:is )?configured/i,
    ],
  },
];

/**
 * Does this line match any classification rule? For the context compactor
 * (compactor.ts, part 3 feature 150), which keeps such lines exactly. None of
 * the rule patterns carries the g flag, so test() holds no state between calls.
 */
export function matchesFailureRule(line: string): boolean {
  return RULES.some((rule) => rule.patterns.some((pattern) => pattern.test(line)));
}

/** Location patterns, tried in order. Every capture group is checked. */
const LOCATION_PATTERNS: readonly RegExp[] = [
  // TypeScript: src/app.ts(12,5): error TS2304: ...
  /^\s*(.+?)\((\d+),(\d+)\):\s*(?:error|warning)/,
  // Python: File "/path/to/x.py", line 12
  /File "(.+?)", line (\d+)/,
  // Node stack frame: at Foo (/path/to/file.js:12:5)
  /\bat .*?\(([^()]+?):(\d+):(\d+)\)/,
  // Node stack frame with no function name: at /path/to/file.js:12:5, and the
  // ESM form at file:///path/to/file.mjs:12:5. Paths with spaces are fine here.
  /^[ ]*at (?:async )?((?:[A-Za-z]:)?[^()]+?):([0-9]+):([0-9]+)(?![0-9])/,
  // Bare path with line:col, including Windows drive letters
  /(?:^|[\s(])((?:[A-Za-z]:)?[^\s:()]+\.[A-Za-z]\w*):(\d+):(\d+)/,
  // Bare path with line only
  /(?:^|[\s(])((?:[A-Za-z]:)?[^\s:()]+\.[A-Za-z]\w*):(\d+)(?![\d:])/,
  // The header Node prints above the caret for an ES module: file:///x.mjs:2
  /^[ ]*(file:[/][^ ()]+[.][A-Za-z0-9]+):([0-9]+)(?![0-9:])/,
];

const BACKSLASH = String.fromCharCode(92);

/** ESM stacks name files as file:// URLs; everything downstream wants a path. */
function fromFileUrl(file: string): string | undefined {
  if (!file.startsWith('file:')) return file;
  try {
    return fileURLToPath(file);
  } catch {
    return undefined;
  }
}

function toPositiveInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export interface ExtractedLocation {
  file: string;
  line?: number;
  column?: number;
}

/**
 * Pull a file/line/column out of a line of output.
 *
 * Every capture group is read through a guard rather than indexed directly.
 * The build guide's version did `fileMatch?.[1]` for the file but then
 * `parseInt(fileMatch[2])` for the line — which both loses the optional check
 * and, under noUncheckedIndexedAccess, does not compile.
 */
export function extractLocation(line: string): ExtractedLocation | undefined {
  for (const pattern of LOCATION_PATTERNS) {
    const match = pattern.exec(line);
    if (match === null) continue;

    const raw = match[1];
    if (raw === undefined || raw.trim() === '') continue;
    const file = fromFileUrl(raw.trim());
    if (file === undefined) continue;

    const lineNumber = toPositiveInt(match[2]);
    const column = toPositiveInt(match[3]);

    return {
      file: file.trim(),
      ...(lineNumber === undefined ? {} : { line: lineNumber }),
      ...(column === undefined ? {} : { column }),
    };
  }
  return undefined;
}

/**
 * Decide what kind of failure `lines` describes.
 *
 * Pure and exported on its own so callers can classify without owning a
 * Monitor — the build guide reached for a throwaway Monitor plus a
 * once('failure') listener to get at this, which only worked because
 * EventEmitter happens to dispatch synchronously.
 */
export interface ClassifyOptions {
  /**
   * The workspace the command ran in. When given, a location is reported only
   * for an existing file inside it (canonicalized, then the same isContained
   * check SecurityLayer uses), and is reported workspace-relative with forward
   * slashes. Without it, locations are reported as printed.
   */
  workspaceRoot?: string;
}

export function classifyError(
  lines: readonly string[],
  exitCode: number,
  options: ClassifyOptions = {},
): ErrorContext {
  const rawLines = [...lines];
  const accept = locationFilter(options.workspaceRoot);

  for (const rule of RULES) {
    for (let index = rawLines.length - 1; index >= 0; index--) {
      // Scan from the end: the actionable error is usually the last one
      // reported, not the first warning of the run.
      const line = rawLines[index];
      if (line === undefined || line.trim() === '') continue;

      const matched = rule.patterns.some((pattern) => pattern.test(line));
      if (!matched) continue;

      const location = findLocation(rawLines, index, accept);
      return {
        type: rule.type,
        message: line.trim(),
        ...(location === undefined ? {} : location),
        rawLines,
        exitCode,
        signal: rule.signal,
      };
    }
  }

  const lastMeaningful = [...rawLines].reverse().find((line) => line.trim() !== '');
  return {
    type: 'unknown',
    message: lastMeaningful?.trim() ?? `Process exited with code ${exitCode}`,
    rawLines,
    exitCode,
    signal: 'fallback',
  };
}

/**
 * Is this a file the developer could actually edit?
 *
 * A Node stack trace is mostly internals and dependency code. Reporting
 * node:internal/modules/cjs/loader as "the file with the error" would send the
 * Day 6 patch generator after a file that does not exist on disk -- the sandbox
 * would reject the write, but only after burning a retry and an LLM call.
 * Better to report no location and let the raw lines speak.
 */
export function isLikelyUserFile(file: string): boolean {
  // Forward slashes first: the old character-class check had lost its
  // backslash on save, so a Windows node_modules frame counted as user code.
  const forward = file.split(BACKSLASH).join('/');
  if (forward.startsWith('node:')) return false;
  if (forward.startsWith('internal/')) return false;
  if (forward.startsWith('node_modules/') || forward.includes('/node_modules/')) return false;
  return true;
}

type LocationFilter = (location: ExtractedLocation) => ExtractedLocation | undefined;

function locationFilter(workspaceRoot: string | undefined): LocationFilter {
  if (workspaceRoot === undefined) {
    return (location) => (isLikelyUserFile(location.file) ? location : undefined);
  }
  const root = new SecurityLayer(workspaceRoot).workspaceRoot;
  return (location) => {
    if (!isLikelyUserFile(location.file)) return undefined;
    const file = location.file;
    // Absolute on the other platform (a drive path on POSIX): path.resolve
    // would treat it as a relative name inside the workspace.
    if (!path.isAbsolute(file) && (path.win32.isAbsolute(file) || path.posix.isAbsolute(file))) {
      return undefined;
    }
    let canonical: string;
    try {
      canonical = fs.realpathSync.native(path.resolve(root, file));
      if (!fs.statSync(canonical).isFile()) return undefined;
    } catch {
      return undefined; // not on disk, so not something a patch can edit
    }
    if (!isContained(root, canonical)) return undefined;
    return { ...location, file: path.relative(root, canonical).split(path.sep).join('/') };
  };
}

const STACK_FRAME = /^[ ]*at /;

/**
 * A JS error followed by its stack: the first acceptable frame is where the
 * error was raised in the user's code, so it wins over anything nearby. Then
 * the "file:line" header Node prints above the source line and caret.
 */
function findInStack(
  lines: readonly string[],
  matchedIndex: number,
  accept: LocationFilter,
): ExtractedLocation | undefined {
  for (let index = matchedIndex + 1; index < lines.length; index++) {
    const line = lines[index];
    if (line === undefined || !STACK_FRAME.test(line)) break;
    const frame = extractLocation(line);
    const accepted = frame === undefined ? undefined : accept(frame);
    if (accepted !== undefined) return accepted;
  }
  for (let index = matchedIndex - 1; index >= Math.max(0, matchedIndex - 4); index--) {
    const line = lines[index]?.trim();
    if (line === undefined || line === '') continue;
    const header = extractLocation(line);
    if (header?.line === undefined || header.column !== undefined) continue;
    if (!line.endsWith(':' + String(header.line))) continue;
    const accepted = accept(header);
    if (accepted !== undefined) return accepted;
  }
  return undefined;
}

/** Look for a location on the matched line first, then its stack, then nearby, then anywhere. */
function findLocation(
  lines: readonly string[],
  matchedIndex: number,
  accept: LocationFilter,
): ExtractedLocation | undefined {
  const matchedLine = lines[matchedIndex];
  if (matchedLine !== undefined) {
    const onMatch = extractLocation(matchedLine);
    const accepted = onMatch === undefined ? undefined : accept(onMatch);
    if (accepted !== undefined) return accepted;
  }

  const next = lines[matchedIndex + 1];
  if (next !== undefined && STACK_FRAME.test(next)) {
    const inStack = findInStack(lines, matchedIndex, accept);
    if (inStack !== undefined) return inStack;
  }

  for (let offset = 1; offset <= 3; offset++) {
    for (const index of [matchedIndex - offset, matchedIndex + offset]) {
      if (index < 0 || index >= lines.length) continue;
      const line = lines[index];
      if (line === undefined) continue;
      const nearby = extractLocation(line);
      const accepted = nearby === undefined ? undefined : accept(nearby);
      if (accepted !== undefined) return accepted;
    }
  }

  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (line === undefined) continue;
    const anywhere = extractLocation(line);
    const accepted = anywhere === undefined ? undefined : accept(anywhere);
    if (accepted !== undefined) return accepted;
  }
  return undefined;
}

export interface MonitorEvents {
  line: (line: string) => void;
  success: (payload: { exitCode: number; output: string }) => void;
  failure: (context: ErrorContext) => void;
}

export declare interface Monitor {
  on<E extends keyof MonitorEvents>(event: E, listener: MonitorEvents[E]): this;
  once<E extends keyof MonitorEvents>(event: E, listener: MonitorEvents[E]): this;
  off<E extends keyof MonitorEvents>(event: E, listener: MonitorEvents[E]): this;
  emit<E extends keyof MonitorEvents>(event: E, ...args: Parameters<MonitorEvents[E]>): boolean;
}

export class Monitor extends EventEmitter {
  private buffer: string[] = [];
  private partial = '';
  private readonly maxBufferLines: number;


  private agentState?: AgentStateReporter;
  private watching?: () => void;

  /** Report activity to the app's agent pipeline. Optional: works without. */
  attachAgentState(reporter: AgentStateReporter): void {
    this.agentState = reporter;
  }
  constructor(maxBufferLines: number = DEFAULT_MAX_BUFFER_LINES) {
    super();
    this.maxBufferLines = Math.max(1, maxBufferLines);
  }

  /** Lines currently retained, oldest first. */
  get lines(): readonly string[] {
    return this.buffer;
  }

  get size(): number {
    return this.buffer.length;
  }

  /**
   * Feed an arbitrary chunk of output. Chunks split mid-line all the time, so
   * an incomplete trailing line is held back until the rest arrives.
   */
  feed(chunk: string): void {
    // One watching activity per monitor, started on its first output and
    // released by release(), so another run's cleanup cannot end it.
    if (chunk !== '' && this.agentState && !this.watching) this.watching = this.agentState.begin('monitor', 'watching');
    if (chunk === '') return;

    const combined = this.partial + chunk;
    const segments = combined.split('\n');
    // The final segment has no newline yet, so it may still be incomplete.
    this.partial = segments.pop() ?? '';

    for (const segment of segments) {
      this.feedLine(segment);
    }
  }

  /** Feed exactly one complete line. */
  feedLine(line: string): void {
    const trimmed = line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}…` : line;
    this.buffer.push(trimmed);

    if (this.buffer.length > this.maxBufferLines) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferLines);
    }
    this.emit('line', trimmed);
  }

  /** Emit any held partial line. Called automatically by onExit. */
  flush(): void {
    if (this.partial === '') return;
    const remaining = this.partial;
    this.partial = '';
    this.feedLine(remaining);
  }

  /**
   * Classify the current buffer without emitting anything or resetting.
   * This is what the self-healing loop should call.
   */
  classify(
    exitCode: number,
    contextLines: number = DEFAULT_CONTEXT_LINES,
    options: ClassifyOptions = {},
  ): ErrorContext {
    if (!this.agentState) return this.classifyImpl(exitCode, contextLines, options);
    // Classifying takes over from watching (the run is over): begin it first,
    // then end watching, so the screen goes watching -> classifying -> idle.
    const classifying = this.agentState.begin('monitor', 'classifying');
    this.release();
    try {
      return this.classifyImpl(exitCode, contextLines, options);
    } finally {
      classifying();
    }
  }

  private classifyImpl(exitCode: number, contextLines: number, options: ClassifyOptions): ErrorContext {
    const window = this.buffer.slice(-Math.max(1, contextLines));
    return classifyError(window, exitCode, options);
  }

  /**
   * Report the process exit. Emits `success` or `failure`, then clears the
   * buffer ready for the next command. Returns the context on failure so
   * callers do not have to go through the event to get it.
   */
  onExit(exitCode: number, contextLines: number = DEFAULT_CONTEXT_LINES): ErrorContext | undefined {
    this.flush();

    if (exitCode === 0) {
      this.emit('success', { exitCode, output: this.buffer.join('\n') });
      this.reset();
      return undefined;
    }

    const context = this.classify(exitCode, contextLines);
    logger.warn('Failure detected', {
      exitCode,
      type: context.type,
      signal: context.signal,
      file: context.file,
      line: context.line,
    });
    this.emit('failure', context);
    this.reset();
    return context;
  }

  /** End this monitor's watching activity (idempotent). */
  release(): void {
    this.watching?.();
    this.watching = undefined;
  }

  reset(): void {
    this.release();
    this.buffer = [];
    this.partial = '';
  }
}
