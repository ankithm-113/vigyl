/**
 * Claim checking (part 3 feature 146).
 *
 * When an agent's final message states a checkable fact ("the build passed",
 * "disk is at 40%", "the api is up"), compare it with the tool and command
 * output of the same run, using deterministic parsers only: exit codes, df's
 * Use% column, test-runner summaries, systemctl / HTTP status lines. No model
 * is asked. Each claim comes back verified, contradicted (naming the source)
 * or unverified (nothing in the run could say). The message itself is never
 * changed or shortened: the verdicts are labels next to it.
 *
 * Patterns are assembled from plain strings (no backslash escapes: they do
 * not survive saving in this repo; character classes like [.] stand in).
 */

export type ClaimKind = 'tests' | 'build' | 'disk' | 'service' | 'exit_code';

export interface Claim {
  kind: ClaimKind;
  /** The sentence the claim came from, trimmed and capped. */
  text: string;
  /** tests, build, service: the stated state. */
  positive?: boolean;
  /** disk: the stated percentage. */
  percent?: number;
  /** exit_code: the stated code. */
  code?: number;
  /** service: the name, when the sentence gives one. */
  service?: string;
}

export interface EvidenceCommand {
  command: string;
  exitCode: number;
  output: string;
}

export interface EvidenceTool {
  name: string;
  text: string;
  isError: boolean;
}

export interface Evidence {
  commands: readonly EvidenceCommand[];
  tools: readonly EvidenceTool[];
}

export type ClaimVerdict = 'verified' | 'contradicted' | 'unverified';

export interface ClaimCheck {
  kind: ClaimKind;
  claim: string;
  verdict: ClaimVerdict;
  /** What decided it: "the output of npm test", "df (/ at 91%)". */
  source?: string;
  detail?: string;
}

const MAX_CLAIM_CHARS = 200;
const MAX_CLAIMS = 10;
const DISK_TOLERANCE = 2;

const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);

function lower(text: string): string {
  return text.toLowerCase();
}

function sentences(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const char of text) {
    if (char === NL || char === CR || char === '!' || char === '?' || char === ';') {
      if (current.trim() !== '') out.push(current.trim());
      current = '';
      continue;
    }
    if (char === '.') {
      // A full stop ends a sentence; a decimal point (40.5%) does not.
      const last = current.charAt(current.length - 1);
      if (last >= '0' && last <= '9') {
        current += char;
        continue;
      }
      if (current.trim() !== '') out.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim() !== '') out.push(current.trim());
  return out;
}

function hasWord(text: string, words: readonly string[]): boolean {
  return words.some((word) => new RegExp('(^|[^a-z])' + word + '($|[^a-z])').test(text));
}

const PASS_WORDS = ['passed', 'pass', 'passes', 'passing', 'succeeded', 'succeeds', 'successful', 'green', 'ok'];
const FAIL_WORDS = ['failed', 'fails', 'failing', 'failure', 'failures', 'broke', 'broken', 'red'];
const UP_WORDS = ['up', 'running', 'healthy', 'reachable', 'online', 'responding'];
const DOWN_WORDS = ['down', 'unreachable', 'offline', 'unhealthy', 'stopped', 'crashed', 'not running', 'not responding'];
const NO_FAILURES = new RegExp('(^|[^a-z])(no|zero|0) (tests? )?(failed|failures|failing|errors)');
const SERVICE_NOUN = new RegExp('(([a-z0-9_-]+) )?(service|server|api|site|website|endpoint|database|db|daemon|app)( is| are| looks| appears| seems)( to be)? ([a-z ]+)');
const DISK_PERCENT = new RegExp('([0-9]{1,3})(?:[.][0-9]+)? ?%');
const EXIT_CODE = new RegExp('exit(?:ed)?(?: with)?(?: code| status)? ([0-9]{1,3})');

function stateOf(fragment: string, positive: readonly string[], negative: readonly string[]): boolean | undefined {
  if (NO_FAILURES.test(fragment)) return true;
  const neg = hasWord(fragment, negative);
  const pos = hasWord(fragment, positive);
  if (neg && !pos) return false;
  if (pos && !neg) return true;
  return undefined;
}

/** The checkable statements in a message. Unrecognised text yields nothing. */
export function extractClaims(message: string): Claim[] {
  const claims: Claim[] = [];
  for (const sentence of sentences(message)) {
    if (claims.length >= MAX_CLAIMS) break;
    const text = sentence.slice(0, MAX_CLAIM_CHARS);
    const s = lower(sentence);
    // Questions and plans are not claims: "run the tests to see if they pass".
    if (s.startsWith('if ') || s.includes(' will ') || s.includes(' should ') || s.startsWith('run ') || s.startsWith('try ')) continue;

    if (hasWord(s, ['tests', 'test', 'test suite', 'specs'])) {
      const positive = stateOf(s, PASS_WORDS, FAIL_WORDS);
      if (positive !== undefined) claims.push({ kind: 'tests', text, positive });
      continue;
    }
    if (hasWord(s, ['build', 'compile', 'compilation', 'typecheck'])) {
      const positive = stateOf(s, PASS_WORDS, FAIL_WORDS);
      if (positive !== undefined) claims.push({ kind: 'build', text, positive });
      continue;
    }
    if (s.includes('disk') || s.includes('storage') || s.includes('filesystem') || s.includes('file system')) {
      const match = DISK_PERCENT.exec(s);
      if (match !== null) {
        const percent = Number(match[1]);
        if (percent >= 0 && percent <= 100) claims.push({ kind: 'disk', text, percent });
        continue;
      }
    }
    const exit = EXIT_CODE.exec(s);
    if (exit !== null) {
      claims.push({ kind: 'exit_code', text, code: Number(exit[1]) });
      continue;
    }
    const service = SERVICE_NOUN.exec(s);
    if (service !== null) {
      const state = service[6] ?? '';
      const positive = hasWord(state, DOWN_WORDS) ? false : hasWord(state, UP_WORDS) ? true : undefined;
      if (positive !== undefined) {
        const name = service[2];
        claims.push({ kind: 'service', text, positive, ...(name === undefined || name === 'the' ? {} : { service: name }) });
      }
    }
  }
  return claims;
}

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

function words(line: string): string[] {
  return line.split(' ').map((w) => w.trim()).filter((w) => w !== '');
}

function normalizeLines(output: string): string[] {
  const TAB = String.fromCharCode(9);
  return output.split(NL).map((line) => line.split(CR).join('').split(TAB).join(' '));
}

const PERCENT_TOKEN = new RegExp('^([0-9]{1,3})%$');

/** df / df -h: each filesystem's Use% (or macOS Capacity) and its mount point. */
export function parseDf(output: string): Array<{ mount: string; percent: number }> {
  const lines = normalizeLines(output);
  const header = lines.findIndex((line) => line.includes('Use%') || line.includes('Capacity'));
  if (header < 0) return [];
  const out: Array<{ mount: string; percent: number }> = [];
  for (const line of lines.slice(header + 1)) {
    const tokens = words(line);
    if (tokens.length < 2) continue;
    const index = tokens.findIndex((token) => PERCENT_TOKEN.test(token));
    if (index < 0) continue;
    const percent = Number(PERCENT_TOKEN.exec(tokens[index] ?? '')?.[1]);
    const mount = tokens[tokens.length - 1] ?? '';
    if (Number.isFinite(percent) && mount.startsWith('/')) out.push({ mount, percent });
  }
  return out;
}

function lastNumberBefore(text: string, labels: readonly string[]): number | undefined {
  let found: number | undefined;
  for (const label of labels) {
    const pattern = new RegExp('([0-9]+) ' + label + '($|[^a-z])', 'g');
    for (const match of text.matchAll(pattern)) found = Number(match[1]);
  }
  return found;
}

/** A test runner's summary: node --test, jest, mocha, pytest, cargo, go. */
export function parseTestSummary(output: string): { passed: number; failed: number } | undefined {
  const lines = normalizeLines(output);
  let nodePass: number | undefined;
  let nodeFail: number | undefined;
  const nodeLine = new RegExp('^(#|ℹ) (pass|fail) ([0-9]+)');
  for (const line of lines) {
    const match = nodeLine.exec(line.trim());
    if (match === null) continue;
    if (match[2] === 'pass') nodePass = Number(match[3]);
    else nodeFail = Number(match[3]);
  }
  if (nodePass !== undefined || nodeFail !== undefined) return { passed: nodePass ?? 0, failed: nodeFail ?? 0 };

  const text = lower(output);
  const passed = lastNumberBefore(text, ['passed', 'passing']);
  const failed = lastNumberBefore(text, ['failed', 'failing']);
  if (passed !== undefined || failed !== undefined) return { passed: passed ?? 0, failed: failed ?? 0 };

  // go test: "ok  pkg 0.1s" and "FAIL pkg".
  let goOk = 0;
  let goFail = 0;
  for (const line of lines) {
    if (line.startsWith('ok ')) goOk += 1;
    if (line.startsWith('FAIL')) goFail += 1;
  }
  if (goOk + goFail > 0) return { passed: goOk, failed: goFail };
  return undefined;
}

const HTTP_STATUS = new RegExp('^HTTP/[0-9.]+ ([0-9]{3})');

/** Is it up? systemctl, an HTTP status line, a health JSON status, curl's connection errors. */
export function parseServiceStatus(output: string): { up: boolean; detail: string } | undefined {
  const lines = normalizeLines(output);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('Active:')) {
      if (trimmed.includes('active (running)')) return { up: true, detail: 'systemctl: active (running)' };
      if (trimmed.includes('inactive') || trimmed.includes('failed')) return { up: false, detail: 'systemctl: ' + trimmed.slice(7).trim().slice(0, 60) };
    }
    const http = HTTP_STATUS.exec(trimmed);
    if (http !== null) {
      const code = Number(http[1]);
      return { up: code < 500, detail: 'HTTP ' + code };
    }
  }
  const text = lower(output);
  if (text.includes('connection refused') || text.includes('could not resolve host') || text.includes('failed to connect')) {
    return { up: false, detail: 'connection refused or unreachable' };
  }
  const status = new RegExp('"status" ?: ?"([a-z]+)"').exec(text);
  if (status !== null) {
    const value = status[1] ?? '';
    if (['up', 'ok', 'healthy', 'pass', 'running'].includes(value)) return { up: true, detail: 'status "' + value + '"' };
    if (['down', 'fail', 'unhealthy', 'error', 'stopped'].includes(value)) return { up: false, detail: 'status "' + value + '"' };
  }
  return undefined;
}

const TEST_COMMANDS = ['test', 'jest', 'pytest', 'mocha', 'vitest', 'spec'];
const BUILD_COMMANDS = ['build', 'tsc', 'make', 'compile', 'gradle', 'mvn', 'webpack', 'vite', 'esbuild'];

function mentions(command: string, names: readonly string[]): boolean {
  const c = lower(command);
  return names.some((name) => c.includes(name));
}

function shortCommand(command: string): string {
  const flat = command.split(NL).join(' ').trim();
  return flat.length > 60 ? flat.slice(0, 57) + '...' : flat;
}

// ---------------------------------------------------------------------------
// Checking
// ---------------------------------------------------------------------------

function verdict(claim: Claim, agrees: boolean, source: string, detail?: string): ClaimCheck {
  return { kind: claim.kind, claim: claim.text, verdict: agrees ? 'verified' : 'contradicted', source, ...(detail === undefined ? {} : { detail }) };
}

function unverified(claim: Claim, detail: string): ClaimCheck {
  return { kind: claim.kind, claim: claim.text, verdict: 'unverified', detail };
}

export function checkClaim(claim: Claim, evidence: Evidence): ClaimCheck {
  const commands = [...evidence.commands].reverse();
  switch (claim.kind) {
    case 'tests': {
      for (const run of commands) {
        const summary = parseTestSummary(run.output);
        if (summary !== undefined) {
          const actual = summary.failed === 0 && (summary.passed > 0 || run.exitCode === 0);
          return verdict(claim, actual === claim.positive, 'the output of ' + shortCommand(run.command), summary.passed + ' passed, ' + summary.failed + ' failed');
        }
      }
      const run = commands.find((entry) => mentions(entry.command, TEST_COMMANDS));
      if (run !== undefined) return verdict(claim, (run.exitCode === 0) === claim.positive, 'the exit code of ' + shortCommand(run.command), 'exit ' + run.exitCode);
      return unverified(claim, 'no test run in this request');
    }
    case 'build': {
      const run = commands.find((entry) => mentions(entry.command, BUILD_COMMANDS));
      if (run !== undefined) return verdict(claim, (run.exitCode === 0) === claim.positive, 'the exit code of ' + shortCommand(run.command), 'exit ' + run.exitCode);
      return unverified(claim, 'no build in this request');
    }
    case 'disk': {
      const sources: Array<{ label: string; text: string }> = [
        ...commands.map((run) => ({ label: shortCommand(run.command), text: run.output })),
        ...evidence.tools.map((tool) => ({ label: tool.name, text: tool.text })),
      ];
      for (const source of sources) {
        const rows = parseDf(source.text);
        if (rows.length === 0) continue;
        const stated = claim.percent ?? -1;
        if (rows.some((row) => Math.abs(row.percent - stated) <= DISK_TOLERANCE)) {
          const row = rows.find((r) => Math.abs(r.percent - stated) <= DISK_TOLERANCE)!;
          return verdict(claim, true, 'df (' + row.mount + ' at ' + row.percent + '%)');
        }
        const root = rows.find((row) => row.mount === '/') ?? rows.reduce((a, b) => (b.percent > a.percent ? b : a));
        return verdict(claim, false, 'df (' + root.mount + ' at ' + root.percent + '%)', 'from ' + source.label);
      }
      return unverified(claim, 'no disk usage output in this request');
    }
    case 'service': {
      const sources: Array<{ label: string; text: string; failed: boolean }> = [
        ...evidence.tools.map((tool) => ({ label: tool.name, text: tool.text, failed: tool.isError })),
        ...commands.map((run) => ({ label: shortCommand(run.command), text: run.output, failed: false })),
      ];
      const named = claim.service === undefined ? sources : sources.filter((s) => lower(s.label + ' ' + s.text).includes(claim.service!));
      for (const source of named.length > 0 ? named : sources) {
        const status = parseServiceStatus(source.text);
        if (status !== undefined) return verdict(claim, status.up === claim.positive, source.label + ' (' + status.detail + ')');
      }
      return unverified(claim, 'no status check in this request');
    }
    case 'exit_code': {
      const run = commands[0];
      if (run === undefined) return unverified(claim, 'no command ran in this request');
      return verdict(claim, run.exitCode === claim.code, 'the exit code of ' + shortCommand(run.command), 'exit ' + run.exitCode);
    }
  }
}

/** Every checkable claim in the message, checked. [] when it states none. */
export function checkClaims(message: string, evidence: Evidence): ClaimCheck[] {
  return extractClaims(message).map((claim) => checkClaim(claim, evidence));
}

/** The labels to show next to the message: verified claims need none. */
export function claimLabels(checks: readonly ClaimCheck[]): string[] {
  return checks
    .filter((check) => check.verdict !== 'verified')
    .map((check) => '"' + check.claim + '": ' + (check.verdict === 'unverified' ? 'unverified' : 'contradicted by ' + (check.source ?? 'the run')));
}
