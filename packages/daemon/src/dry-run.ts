/**
 * Dry-run mode (part 2, feature 64): "show me what would happen".
 *
 * `/dryrun <request>` and `vigyl run --dry-run "<request>"` parse the
 * request, then report the command, its risk (the HITL reasons, the runbook
 * classifier and the policy decision), the files and folders it names and
 * the catalog services it mentions. NOTHING RUNS: this module has no executor,
 * no approval store and no file writes, and buildDryRun() takes only pure
 * inputs. `/dryrun /runbook run <id>` is the runbook dry run (runbooks.ts).
 *
 * The path list is a static reading of the command's arguments, not a trace:
 * a script can touch files it does not name, so the report says so.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { confidenceReasons, confidenceView, formatConfidence, type ConfidenceView } from './confidence';
import { approvalReasons } from './hitl';
import { commandRisk, type PolicyDecision, type Risk } from './policy';
import { classifyShellCommand } from './runbooks';
import { isContained, type SecurityLayer } from './security';
import { isRefusal, type ParsedCommand } from './supervisor';

export type DryRunCommand =
  | { kind: 'request'; request: string }
  | { kind: 'runbook'; text: string }
  | { kind: 'usage'; message: string };

export const DRYRUN_USAGE = 'Use /dryrun <request> to see what Vigyl would run, or /dryrun /runbook run <id> for a runbook. Nothing is run.';

/** Parse "/dryrun ..." or undefined when the text is not one. */
export function parseDryRunCommand(text: string): DryRunCommand | undefined {
  const trimmed = text.trim();
  const space = trimmed.indexOf(' ');
  const head = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase();
  if (head !== '/dryrun' && head !== '/dry_run' && head !== '/dry-run') return undefined;
  const rest = space < 0 ? '' : trimmed.slice(space + 1).trim();
  if (rest === '') return { kind: 'usage', message: DRYRUN_USAGE };
  const words = rest.split(' ').filter((word) => word !== '');
  const first = (words[0] ?? '').toLowerCase();
  if (first === '/runbook' || first === 'runbook') {
    // "/dryrun runbook <id>" and "/dryrun /runbook run <id>" both mean the runbook's own dry run.
    const id = (words[1] ?? '').toLowerCase() === 'run' ? words[2] : words[1];
    if (id === undefined || words.length > ((words[1] ?? '').toLowerCase() === 'run' ? 3 : 2)) return { kind: 'usage', message: DRYRUN_USAGE };
    return { kind: 'runbook', text: '/runbook run ' + id + ' --dry-run' };
  }
  if (rest.startsWith('/')) return { kind: 'usage', message: 'A dry run takes a plain request, or /runbook run <id>.' };
  return { kind: 'request', request: rest };
}

export interface PathTouch {
  /** As written in the command. */
  arg: string;
  /** Resolved against the workspace, for display. */
  resolved: string;
  inside: boolean;
  exists: boolean;
  /** Contains * ? or [ : the shell would expand it. */
  pattern: boolean;
}

const OPERATORS: ReadonlySet<string> = new Set(['|', '||', '&&', ';', '&', '>', '>>', '<', '2>', '2>>', '&>']);

/** Words of a command, honouring simple single and double quotes. */
function shellWords(command: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote = '';
  let started = false;
  for (const char of command) {
    if (quote !== '') {
      if (char === quote) quote = '';
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    const code = char.charCodeAt(0);
    if (char === ' ' || code === 9 || code === 10) {
      if (started || current !== '') out.push(current);
      current = '';
      started = false;
      continue;
    }
    current += char;
  }
  if (started || current !== '') out.push(current);
  return out;
}

/** Programs whose first plain argument is a subcommand, not a path. */
const SUBCOMMAND_PROGRAMS: ReadonlySet<string> = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'docker', 'kubectl', 'helm', 'systemctl', 'pm2', 'terraform', 'cargo', 'go', 'pip', 'apt', 'brew', 'make',
]);

function looksLikePath(word: string): boolean {
  return word.includes('/') || word.includes('.') || word.includes('*') || word.startsWith('~');
}

/**
 * The path arguments a command names, resolved against the workspace. A
 * static reading: arguments after the program (and its subcommand), the
 * value of --flag=value, and the target of a redirection. A plain word is
 * listed only when it exists in the workspace or looks like a path.
 */
export function commandPaths(command: string, workspaceRoot: string): PathTouch[] {
  // Compare like with like: realpath.native expands Windows 8.3 short names
  // (RUNNER~1) that a plain realpath leaves, so the root is canonicalised the same way.
  let rootCanonical = workspaceRoot;
  try {
    rootCanonical = fs.realpathSync.native(workspaceRoot);
  } catch {
    rootCanonical = workspaceRoot;
  }
  const words = shellWords(command);
  const out: PathTouch[] = [];
  const seen = new Set<string>();
  let atProgram = true;
  let skipSubcommand = false;
  let afterRedirect = false;
  for (const word of words) {
    if (OPERATORS.has(word)) {
      afterRedirect = word.includes('>') || word === '<';
      if (!afterRedirect) atProgram = true;
      continue;
    }
    if (atProgram) {
      atProgram = false;
      const program = path.basename(word).toLowerCase();
      skipSubcommand = SUBCOMMAND_PROGRAMS.has(program);
      continue;
    }
    let candidate = word;
    if (!afterRedirect) {
      if (word.startsWith('-')) {
        const eq = word.indexOf('=');
        if (eq < 0) continue;
        candidate = word.slice(eq + 1);
      } else if (skipSubcommand) {
        skipSubcommand = false;
        continue;
      }
    }
    const redirected = afterRedirect;
    afterRedirect = false;
    if (candidate === '' || candidate.includes('://')) continue;
    const resolved = path.resolve(workspaceRoot, candidate);
    let exists = false;
    try {
      exists = fs.existsSync(resolved);
    } catch {
      exists = false;
    }
    if (!redirected && !exists && !looksLikePath(candidate)) continue;
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    let canonical = resolved;
    try {
      canonical = fs.realpathSync.native(resolved);
    } catch {
      // Not there yet: judge the path as written.
    }
    const pattern = candidate.includes('*') || candidate.includes('?') || candidate.includes('[');
    out.push({
      arg: candidate,
      resolved: canonical,
      inside: !candidate.startsWith('~') && isContained(rootCanonical, canonical),
      exists,
      pattern,
    });
    if (out.length >= 50) break;
  }
  return out;
}

/** Catalog service names the command or its target mention as whole words. */
export function servicesMentioned(text: string, names: Iterable<string>): string[] {
  const lower = text.toLowerCase();
  const found: string[] = [];
  for (const name of names) {
    let from = 0;
    for (;;) {
      const at = lower.indexOf(name, from);
      if (at < 0) break;
      const before = at === 0 ? '' : lower.charAt(at - 1);
      const after = lower.charAt(at + name.length);
      const edge = (c: string): boolean => c === '' || !new RegExp('[a-z0-9_-]').test(c);
      if (edge(before) && edge(after)) {
        found.push(name);
        break;
      }
      from = at + 1;
    }
  }
  return found.sort();
}

export interface DryRunReport {
  request: string;
  refused: boolean;
  command: string;
  description: string;
  blocked?: string;
  shellRisk: { risk: string; reason: string };
  policyRisk: Risk;
  policy: string;
  approvalReasons: string[];
  wouldAsk: boolean;
  confidence?: ConfidenceView;
  paths: PathTouch[];
  services: string[];
  /** Why no services are listed: no catalog, or none mentioned. */
  servicesNote?: string;
}

export interface DryRunInputs {
  request: string;
  parsed: ParsedCommand;
  security: SecurityLayer;
  triggers: readonly string[];
  /** The policy's decision for this command, already evaluated. */
  policy: PolicyDecision;
  /** Catalog service names, or undefined when there is no catalog. */
  services?: Iterable<string>;
}

/** Build the report. Runs nothing and writes nothing. */
export function buildDryRun(inputs: DryRunInputs): DryRunReport {
  const { parsed, security } = inputs;
  const refused = isRefusal(parsed.command);
  let blocked: string | undefined;
  try {
    security.validateCommand(parsed.command);
  } catch (err) {
    blocked = (err instanceof Error ? err.message : String(err)).split(String.fromCharCode(10))[0];
  }
  const shell = classifyShellCommand(parsed.command);
  const policy = inputs.policy;
  const policyText = policy.action === 'deny'
    ? 'deny (' + policy.ruleId + '): ' + policy.message
    : policy.action === 'require_approval'
      ? 'require approval (' + policy.ruleIds.join(', ') + ')'
      : policy.action === 'allow_only' ? 'allowed by rule ' + policy.ruleId : 'no rule applies';
  const reasons = [
    ...(policy.action === 'require_approval' ? policy.reasons : []),
    ...approvalReasons(parsed, inputs.triggers, security),
    ...confidenceReasons(parsed),
  ];
  const destructive = parsed.isDestructive || shell.risk === 'destructive' || commandRisk(parsed.command, parsed.isDestructive) === 'destructive';
  if (destructive && reasons.length === 0) reasons.push("Vigyl's own check finds it destructive (" + shell.reason + ')');
  const view = confidenceView(parsed);
  const text = parsed.command + ' ' + parsed.target;
  const services = inputs.services === undefined ? [] : servicesMentioned(text, inputs.services);
  return {
    request: inputs.request,
    refused,
    command: parsed.command,
    description: parsed.description,
    ...(blocked === undefined ? {} : { blocked }),
    shellRisk: shell,
    policyRisk: commandRisk(parsed.command, parsed.isDestructive),
    policy: policyText,
    approvalReasons: reasons,
    wouldAsk: !refused && blocked === undefined && policy.action !== 'deny' && reasons.length > 0,
    ...(view === undefined ? {} : { confidence: view }),
    paths: refused ? [] : commandPaths(parsed.command, security.workspaceRoot),
    services,
    ...(inputs.services === undefined ? { servicesNote: 'no service catalog (.vigyl/catalog.json)' } : services.length === 0 ? { servicesNote: 'no catalog service is named' } : {}),
  };
}

export function formatDryRun(report: DryRunReport): string {
  const lines = ['Dry run: nothing was run.', 'Request: ' + report.request];
  if (report.refused) {
    lines.push('The model would refuse this: ' + report.description);
    return lines.join(String.fromCharCode(10));
  }
  lines.push('Command: ' + report.command, 'What it does: ' + report.description);
  if (report.confidence !== undefined) lines.push('Confidence: ' + formatConfidence(report.confidence));
  lines.push('Risk: ' + report.shellRisk.risk + ' (' + report.shellRisk.reason + '); policy risk ' + report.policyRisk);
  lines.push('Policy: ' + report.policy);
  const verdict = report.blocked !== undefined
    ? 'BLOCKED by the security policy: ' + report.blocked
    : report.policy.startsWith('deny')
      ? 'refused by the policy'
      : report.wouldAsk ? 'it would ask for approval first' : 'it would run without asking';
  lines.push('Outcome: ' + verdict);
  for (const reason of report.approvalReasons) lines.push('  - ' + reason);
  lines.push('Files and folders it names:');
  if (report.paths.length === 0) lines.push('  (none named)');
  for (const touch of report.paths) {
    const where = touch.inside ? 'in the workspace' : 'OUTSIDE the workspace';
    lines.push('  ' + touch.arg + ' (' + where + (touch.pattern ? ', a pattern the shell expands' : touch.exists ? '' : ', does not exist yet') + ')');
  }
  lines.push('Services: ' + (report.services.length === 0 ? '(' + (report.servicesNote ?? 'none') + ')' : report.services.join(', ')));
  lines.push('This is a static reading of the command: a script can touch files it does not name.');
  return lines.join(String.fromCharCode(10));
}
