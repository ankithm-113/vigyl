/**
 * Secrets gate (Month 15, feature 42): before a deploy runs, scan the
 * workspace with the operator's own gitleaks and stop the deploy when it
 * finds a secret.
 *
 * What counts as a deploy is the deploy watch's rule (isDeployCommand) for
 * shell commands, and the deploy tools below for MCP calls. The scan is
 *   gitleaks detect --no-git --source <workspace> --report-format json --redact
 * with the report written to a private temp file. --redact means the secret
 * never reaches Vigyl: a finding is shown as file, line and rule only.
 *
 * Off by default (`secrets_gate.enabled`). When on:
 *   - findings and block: true (default)  -> the deploy does not run;
 *   - findings and block: false           -> it runs, and the findings are reported;
 *   - gitleaks not installed               -> warn once, and the deploy goes on to
 *                                             its normal approval: a missing tool
 *                                             never blocks;
 *   - gitleaks failed or timed out          -> blocked when block is true, since the
 *                                             gate was asked for and could not say
 *                                             the workspace is clean.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';

import { lastLine, opsChildEnv, runOps, type OpsRun, type OpsRunOptions } from './ops-cli';

export const GITLEAKS = 'gitleaks';

export const SecretsGateConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    block: z.boolean().default(true),
    timeout_seconds: z.number().int().min(5).max(900).default(120),
  })
  .strict();

export type SecretsGateConfig = z.infer<typeof SecretsGateConfigSchema>;

/**
 * MCP tools that deploy: the deploy watch's DEPLOY_TOOLS (a test keeps this a
 * superset), plus the infrastructure applies. Listed here rather than
 * imported, because config.ts imports this file and deploy-watch.ts reaches
 * config.ts through self-heal.ts.
 */
export const SECRETS_GATE_TOOLS: ReadonlySet<string> = new Set([
  'vercel_redeploy',
  'railway_deploy',
  'argocd_sync',
  'helm_upgrade',
  'k8s_apply',
  'terraform_apply',
  'pulumi_up',
]);

export interface SecretFinding {
  /** Relative to the workspace, '/' separated. */
  file: string;
  line: number;
  rule: string;
}

export type GateVerdict =
  | { status: 'off' }
  | { status: 'clean' }
  | { status: 'missing' }
  | { status: 'findings'; findings: SecretFinding[]; blocked: boolean }
  | { status: 'error'; reason: string; blocked: boolean };

/** At most this many findings are listed in a message; the count covers all. */
export const MAX_LISTED_FINDINGS = 10;

function printable(value: string, max: number): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127 && !(code >= 128 && code < 160)) out += char;
  }
  return out.length > max ? out.slice(0, max) : out;
}

/**
 * gitleaks' JSON report: an array of findings. Only File, StartLine and
 * RuleID are kept; Secret, Match and the commit fields are dropped here, so
 * even an unredacted report could not leak through a message.
 */
export function parseGitleaksReport(text: string, workspace: string): SecretFinding[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  const parsed: unknown = JSON.parse(trimmed);
  if (!Array.isArray(parsed)) throw new Error('the gitleaks report is not a list');
  const out: SecretFinding[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const rawFile = typeof record.File === 'string' ? record.File : '?';
    const rel = path.isAbsolute(rawFile) ? path.relative(workspace, rawFile) : rawFile;
    const line = typeof record.StartLine === 'number' && Number.isInteger(record.StartLine) ? record.StartLine : 0;
    const rule = typeof record.RuleID === 'string' ? record.RuleID : 'unknown-rule';
    out.push({ file: printable(rel.split(path.sep).join('/'), 300), line, rule: printable(rule, 80) });
  }
  return out;
}

/** One message for a person: what was found and where; never the secret. */
export function findingsMessage(findings: readonly SecretFinding[], blocked: boolean): string {
  const NL = String.fromCharCode(10);
  const n = findings.length;
  const head = blocked
    ? 'Deploy blocked: gitleaks found ' + n + ' possible secret' + (n === 1 ? '' : 's') + ' in the workspace.'
    : 'gitleaks found ' + n + ' possible secret' + (n === 1 ? '' : 's') + ' in the workspace; the deploy was not blocked (secrets_gate.block is false).';
  const lines = findings.slice(0, MAX_LISTED_FINDINGS).map((f) => '- ' + f.file + ':' + f.line + ' (' + f.rule + ')');
  if (n > MAX_LISTED_FINDINGS) lines.push('- and ' + (n - MAX_LISTED_FINDINGS) + ' more');
  const tail = blocked
    ? 'Remove the secret (or mark a false positive in .gitleaksignore), then deploy again. The values were redacted and are not shown.'
    : 'The values were redacted and are not shown.';
  return [head, ...lines, tail].join(NL);
}

export interface SecretsGateOptions {
  config: SecretsGateConfig;
  workspace: string;
  env?: NodeJS.ProcessEnv;
  /** Tests pass a fake; default runs the real binary. */
  run?: (bin: string, args: readonly string[], options: OpsRunOptions) => Promise<OpsRun>;
  /** Called once per daemon when gitleaks is missing. */
  onMissing?: () => void;
}

export class SecretsGate {
  private warnedMissing = false;

  constructor(private readonly options: SecretsGateOptions) {}

  get enabled(): boolean {
    return this.options.config.enabled;
  }

  /** Scan the workspace now. Never throws. */
  async check(): Promise<GateVerdict> {
    const { config, workspace } = this.options;
    if (!config.enabled) return { status: 'off' };
    const block = config.block;
    let dir: string | undefined;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-gitleaks-'));
      fs.chmodSync(dir, 0o700);
      const report = path.join(dir, 'report.json');
      const run = this.options.run ?? runOps;
      const result = await run(
        GITLEAKS,
        [
          'detect', '--no-git', '--source', workspace, '--report-format', 'json', '--redact',
          '--report-path', report, '--exit-code', '1', '--no-banner',
        ],
        { cwd: workspace, env: opsChildEnv(this.options.env ?? process.env), timeoutMs: config.timeout_seconds * 1000 },
      );
      if (result.status === 'missing') {
        if (!this.warnedMissing) {
          this.warnedMissing = true;
          this.options.onMissing?.();
        }
        return { status: 'missing' };
      }
      if (result.status === 'timeout') return { status: 'error', reason: 'gitleaks did not finish within ' + result.seconds + ' seconds', blocked: block };
      if (result.status === 'failed') return { status: 'error', reason: result.message, blocked: block };
      if (result.code !== 0 && result.code !== 1) {
        const said = lastLine(result.stderr || result.stdout);
        return { status: 'error', reason: 'gitleaks failed (exit ' + result.code + ')' + (said ? ': ' + said : ''), blocked: block };
      }
      let findings: SecretFinding[];
      try {
        findings = fs.existsSync(report) ? parseGitleaksReport(fs.readFileSync(report, 'utf8'), workspace) : [];
      } catch {
        return { status: 'error', reason: 'the gitleaks report could not be read', blocked: block };
      }
      // Exit 1 with an empty report would be a gitleaks oddity; trust the report, but never call exit 1 clean.
      if (findings.length === 0 && result.code === 1) {
        return { status: 'error', reason: 'gitleaks reported leaks but its report lists none', blocked: block };
      }
      if (findings.length === 0) return { status: 'clean' };
      return { status: 'findings', findings, blocked: block };
    } catch (err) {
      return { status: 'error', reason: err instanceof Error ? err.message : String(err), blocked: block };
    } finally {
      if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** The text a blocked deploy answers with; undefined when the deploy may go on. */
export function blockReason(verdict: GateVerdict): string | undefined {
  if (verdict.status === 'findings' && verdict.blocked) return findingsMessage(verdict.findings, true);
  if (verdict.status === 'error' && verdict.blocked) {
    return 'Deploy blocked: the secrets scan could not finish (' + verdict.reason + '). Fix gitleaks or set secrets_gate.block to false, then deploy again.';
  }
  return undefined;
}
