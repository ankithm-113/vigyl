#!/usr/bin/env node
/**
 * Vulnerability scan MCP server (Month 15, feature 41): the operator's own
 * `trivy` (filesystem, image, IaC config) and `snyk test`, summarised.
 *
 * Every tool is a read. Nothing here installs a scanner or changes a file:
 * a missing CLI comes back as a plain "not installed" result. Paths are
 * confined to VIGYL_WORKSPACE (shared/workspace-cli.ts), every run is an
 * execFile with an argument array (never a shell), with a timeout and an
 * output cap, and the child never sees Vigyl's own keys.
 *
 * Results are summarised: counts by severity, then the top findings
 * (critical first, fixable first) with the fixed version and, where the
 * package manager is known, the command that upgrades it. The full JSON is
 * never returned: trivy's output for one image can be megabytes.
 */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';
import {
  CLI_READ_TIMEOUT_MS,
  CliError,
  childEnv,
  cliFailure,
  confinePath,
  resolveWorkspace,
  runCli,
  shown,
} from '../shared/workspace-cli';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

type RegisterTool = (
  name: string,
  config: {
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const SERVER_NAME = 'vigyl-scanner';
const NL = String.fromCharCode(10);
const TRIVY = 'trivy';
const SNYK = 'snyk';
/** Top findings returned; the counts cover everything. */
export const TOP_FINDINGS = 20;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  scan_trivy_fs: 'read',
  scan_trivy_image: 'read',
  scan_trivy_config: 'read',
  scan_snyk_test: 'read',
};

export interface ScannerOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'] as const;
export type Severity = (typeof SEVERITIES)[number];
const RANK: Record<Severity, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, UNKNOWN: 4 };

const IMAGE_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-/:@';
const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * An image reference as one argument: registry/name[:tag][@sha256:digest].
 * Lowercase repository, never starting with '-' (a flag) and no shell
 * characters; trivy is never given a shell anyway, this keeps flags out.
 */
export function isImageRef(value: string): boolean {
  if (value.length === 0 || value.length > 255) return false;
  if (!ALNUM.includes(value.charAt(0))) return false;
  for (const char of value) if (!IMAGE_CHARS.includes(char)) return false;
  if (value.includes('//') || value.includes('..')) return false;
  const at = value.indexOf('@');
  const name = at === -1 ? value : value.slice(0, at);
  if (at !== -1) {
    const digest = value.slice(at + 1);
    if (!digest.startsWith('sha256:') || digest.length !== 7 + 64) return false;
    for (const char of digest.slice(7)) if (!'0123456789abcdef'.includes(char)) return false;
  }
  // The tag is after the last ':' that follows the last '/' (a registry port is before it).
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  const repo = colon > slash ? name.slice(0, colon) : name;
  const tag = colon > slash ? name.slice(colon + 1) : '';
  if (repo.length === 0 || repo.endsWith('/')) return false;
  const path = repo.includes('/') && (repo.split('/')[0]!.includes('.') || repo.split('/')[0]!.includes(':'))
    ? repo.slice(repo.indexOf('/') + 1)
    : repo;
  if (path !== path.toLowerCase() || path.includes(':') || path.includes('@')) return false;
  if (colon > slash) {
    if (tag.length === 0 || tag.length > 128) return false;
    for (const char of tag) if (!'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-'.includes(char)) return false;
  }
  return true;
}

const severitySchema = z.array(z.enum(SEVERITIES)).min(1).max(5).optional();
const pathSchema = z.string().min(1).max(1024);
const fsSchema = z.object({ path: pathSchema.default('.'), severity: severitySchema });
const imageSchema = z.object({ image: z.string().refine(isImageRef), severity: severitySchema });
const configSchema = z.object({ path: pathSchema.default('.'), severity: severitySchema });
const snykSchema = z.object({
  path: pathSchema.default('.'),
  severity_threshold: z.enum(['low', 'medium', 'high', 'critical']).optional(),
});

export interface Finding {
  id: string;
  severity: Severity;
  title?: string;
  target?: string;
  package?: string;
  installed?: string;
  fixed?: string;
  fix?: string;
  line?: number;
  url?: string;
}

export interface ScanSummary {
  scanner: string;
  scanned: string;
  total: number;
  by_severity: Record<Severity, number>;
  fixable: number;
  top: Finding[];
  /** Present when more findings exist than `top` holds. */
  more?: number;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown, max = 200): string | undefined {
  return typeof value === 'string' && value !== '' ? value.slice(0, max) : undefined;
}

export function toSeverity(value: unknown): Severity {
  const upper = typeof value === 'string' ? value.toUpperCase() : '';
  return (SEVERITIES as readonly string[]).includes(upper) ? (upper as Severity) : 'UNKNOWN';
}

/** The first fixed version of "1.2.3, 2.0.1" (trivy lists one per branch). */
function firstVersion(value: unknown): string | undefined {
  const text = str(value, 200);
  if (text === undefined) return undefined;
  const first = text.split(',')[0]!.trim();
  return first === '' ? undefined : first.slice(0, 80);
}

/** The upgrade command for a package manager we know; otherwise undefined. */
export function fixCommand(type: string | undefined, pkg: string | undefined, version: string | undefined): string | undefined {
  if (pkg === undefined || version === undefined) return undefined;
  switch ((type ?? '').toLowerCase()) {
    case 'npm':
    case 'node-pkg':
      return 'npm install ' + pkg + '@' + version;
    case 'yarn':
      return 'yarn add ' + pkg + '@' + version;
    case 'pnpm':
      return 'pnpm add ' + pkg + '@' + version;
    case 'pip':
    case 'pipenv':
    case 'poetry':
    case 'python-pkg':
      return 'pip install ' + pkg + '==' + version;
    case 'gomod':
    case 'gobinary':
      return 'go get ' + pkg + '@' + (version.startsWith('v') ? version : 'v' + version);
    case 'cargo':
      return 'cargo update -p ' + pkg + ' --precise ' + version;
    case 'bundler':
    case 'gemspec':
      return 'bundle update ' + pkg;
    case 'composer':
      return 'composer require ' + pkg + ':' + version;
    default:
      return 'upgrade ' + pkg + ' to ' + version;
  }
}

export function summarise(scanner: string, scanned: string, findings: Finding[], top = TOP_FINDINGS): ScanSummary {
  const bySeverity: Record<Severity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
  for (const f of findings) bySeverity[f.severity] += 1;
  const sorted = [...findings].sort((a, b) => {
    const rank = RANK[a.severity] - RANK[b.severity];
    if (rank !== 0) return rank;
    return (a.fixed === undefined ? 1 : 0) - (b.fixed === undefined ? 1 : 0);
  });
  const out: ScanSummary = {
    scanner,
    scanned,
    total: findings.length,
    by_severity: bySeverity,
    fixable: findings.filter((f) => f.fixed !== undefined).length,
    top: sorted.slice(0, top),
  };
  if (findings.length > top) out.more = findings.length - top;
  return out;
}

/** trivy fs / image JSON: Results[].Vulnerabilities[]. */
export function trivyVulnerabilities(report: unknown): Finding[] {
  const out: Finding[] = [];
  for (const result of arr(obj(report).Results)) {
    const r = obj(result);
    const target = str(r.Target, 300);
    const type = str(r.Type, 40);
    for (const vuln of arr(r.Vulnerabilities)) {
      const v = obj(vuln);
      const pkg = str(v.PkgName, 200);
      const fixed = firstVersion(v.FixedVersion);
      const finding: Finding = {
        id: str(v.VulnerabilityID, 80) ?? '?',
        severity: toSeverity(v.Severity),
      };
      const title = str(v.Title, 200);
      if (title) finding.title = title;
      if (target) finding.target = target;
      if (pkg) finding.package = pkg;
      const installed = str(v.InstalledVersion, 80);
      if (installed) finding.installed = installed;
      if (fixed) {
        finding.fixed = fixed;
        const fix = fixCommand(type, pkg, fixed);
        if (fix) finding.fix = fix;
      }
      const url = str(v.PrimaryURL, 300);
      if (url) finding.url = url;
      out.push(finding);
    }
  }
  return out;
}

/** trivy config JSON: Results[].Misconfigurations[] that failed. */
export function trivyMisconfigurations(report: unknown): Finding[] {
  const out: Finding[] = [];
  for (const result of arr(obj(report).Results)) {
    const r = obj(result);
    const target = str(r.Target, 300);
    for (const item of arr(r.Misconfigurations)) {
      const m = obj(item);
      if (str(m.Status, 20) !== undefined && m.Status !== 'FAIL') continue;
      const finding: Finding = {
        id: str(m.AVDID, 80) ?? str(m.ID, 80) ?? '?',
        severity: toSeverity(m.Severity),
      };
      const title = str(m.Title, 200);
      if (title) finding.title = title;
      if (target) finding.target = target;
      const line = obj(m.CauseMetadata).StartLine;
      if (typeof line === 'number' && Number.isInteger(line) && line > 0) finding.line = line;
      const resolution = str(m.Resolution, 300);
      if (resolution) finding.fix = resolution;
      const url = str(m.PrimaryURL, 300);
      if (url) finding.url = url;
      out.push(finding);
    }
  }
  return out;
}

/** snyk test --json: one project object, or an array of them (--all-projects). */
export function snykFindings(report: unknown): Finding[] {
  const projects = Array.isArray(report) ? report : [report];
  const out: Finding[] = [];
  for (const project of projects) {
    const p = obj(project);
    const target = str(p.displayTargetFile, 300) ?? str(p.targetFile, 300);
    const type = str(p.packageManager, 40);
    for (const vuln of arr(p.vulnerabilities)) {
      const v = obj(vuln);
      const pkg = str(v.packageName, 200);
      const fixedIn = arr(v.fixedIn).filter((x): x is string => typeof x === 'string');
      const finding: Finding = { id: str(v.id, 120) ?? '?', severity: toSeverity(v.severity) };
      const title = str(v.title, 200);
      if (title) finding.title = title;
      if (target) finding.target = target;
      if (pkg) finding.package = pkg;
      const installed = str(v.version, 80);
      if (installed) finding.installed = installed;
      const fixed = fixedIn.length > 0 ? fixedIn[0]!.slice(0, 80) : undefined;
      if (fixed) {
        finding.fixed = fixed;
        const fix = fixCommand(type, pkg, fixed);
        if (fix) finding.fix = fix;
      }
      out.push(finding);
    }
  }
  // snyk lists one entry per path to a vulnerable package; count each issue once per package.
  const seen = new Set<string>();
  return out.filter((f) => {
    const key = f.id + ' ' + (f.package ?? '') + ' ' + (f.target ?? '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseJson(bin: string, text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new CliError(bin + ' returned output that is not JSON.');
  }
}

/** The message runCli gives for a binary that is not on the PATH. */
function notInstalled(bin: string, error: unknown): boolean {
  return error instanceof CliError && error.message === bin + ' is not installed or not on the PATH.';
}

const INSTALL_HINTS: Record<string, string> = {
  trivy: 'https://trivy.dev (for example: brew install trivy)',
  snyk: 'https://docs.snyk.io/snyk-cli (for example: npm install -g snyk, then snyk auth)',
};

function notInstalledResult(bin: string): ToolResult {
  return dataResult(bin + ' scan', {
    installed: false,
    message: bin + ' is not installed (or not on the PATH). Vigyl does not install scanners; install it yourself: ' + INSTALL_HINTS[bin] + '.',
  });
}

function severityArgs(severity: readonly Severity[] | undefined): string[] {
  return severity === undefined ? [] : ['--severity', [...new Set(severity)].join(',')];
}

export function registerScannerTools(server: McpServer, options: ScannerOptions = {}): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? CLI_READ_TIMEOUT_MS;

  const run = async (bin: string, args: string[], cwd: string, okCodes: readonly number[] = [0]): Promise<{ stdout: string; code: number } | { failed: string } | { missing: true }> => {
    try {
      const res = await runCli(bin, args, { cwd, env: childEnv(env), timeoutMs });
      if (!okCodes.includes(res.code)) return { failed: cliFailure(bin, res) };
      return { stdout: res.stdout, code: res.code };
    } catch (error) {
      if (notInstalled(bin, error)) return { missing: true };
      throw error;
    }
  };

  const tool = (
    name: string,
    title: string,
    description: string,
    schema: z.ZodObject<z.ZodRawShape>,
    invalid: string,
    handler: (args: never) => Promise<ToolResult>,
  ): void => {
    const risk = TOOL_RISKS[name]!;
    registerTool(
      name,
      { title, description: riskLabel(risk) + description, inputSchema: schema.shape, annotations: { ...riskAnnotations(risk) } },
      async (raw: never): Promise<ToolResult> => {
        const parsed = schema.safeParse(raw);
        if (!parsed.success) return errorResult(invalid);
        try {
          return await handler(parsed.data as never);
        } catch (error) {
          return errorResult(error instanceof CliError ? error.message : 'The scan failed.');
        }
      },
    );
  };

  tool('scan_trivy_fs', 'Scan a directory for vulnerable dependencies (trivy)',
    'Run trivy fs on a directory in the workspace (default the workspace itself): dependency vulnerabilities, counted by severity, with the top 20 and the version that fixes each. Changes nothing.',
    fsSchema, 'Invalid scan: path is a directory in the workspace; severity is a list of CRITICAL, HIGH, MEDIUM, LOW, UNKNOWN.',
    async (args: z.infer<typeof fsSchema>) => {
      const workspace = resolveWorkspace(env);
      const dir = confinePath(workspace, args.path, 'any', 'path');
      const res = await run(TRIVY, ['fs', '--format', 'json', '--quiet', '--scanners', 'vuln', ...severityArgs(args.severity), dir], workspace);
      if ('missing' in res) return notInstalledResult(TRIVY);
      if ('failed' in res) return errorResult(res.failed);
      return dataResult('trivy filesystem scan', summarise('trivy fs', shown(workspace, dir), trivyVulnerabilities(parseJson(TRIVY, res.stdout))));
    });

  tool('scan_trivy_image', 'Scan a container image for vulnerabilities (trivy)',
    'Run trivy image on an image reference (registry/name:tag or name@sha256:digest): OS and library vulnerabilities by severity, with the top 20 and fixed versions. Pulls image layers through trivy if needed; changes nothing.',
    imageSchema, 'Invalid scan: image is a reference such as nginx:1.27 or ghcr.io/org/app@sha256:<64 hex>; severity is a list of CRITICAL, HIGH, MEDIUM, LOW, UNKNOWN.',
    async (args: z.infer<typeof imageSchema>) => {
      const workspace = resolveWorkspace(env);
      const res = await run(TRIVY, ['image', '--format', 'json', '--quiet', '--scanners', 'vuln', ...severityArgs(args.severity), args.image], workspace);
      if ('missing' in res) return notInstalledResult(TRIVY);
      if ('failed' in res) return errorResult(res.failed);
      return dataResult('trivy image scan', summarise('trivy image', args.image, trivyVulnerabilities(parseJson(TRIVY, res.stdout))));
    });

  tool('scan_trivy_config', 'Scan infrastructure code for misconfigurations (trivy)',
    'Run trivy config on a directory or file in the workspace (Terraform, Kubernetes YAML, Dockerfiles, Helm charts, CloudFormation): failed checks by severity, with the top 20 and how to resolve each. Changes nothing.',
    configSchema, 'Invalid scan: path is in the workspace; severity is a list of CRITICAL, HIGH, MEDIUM, LOW, UNKNOWN.',
    async (args: z.infer<typeof configSchema>) => {
      const workspace = resolveWorkspace(env);
      const target = confinePath(workspace, args.path, 'any', 'path');
      const res = await run(TRIVY, ['config', '--format', 'json', '--quiet', ...severityArgs(args.severity), target], workspace);
      if ('missing' in res) return notInstalledResult(TRIVY);
      if ('failed' in res) return errorResult(res.failed);
      return dataResult('trivy config scan', summarise('trivy config', shown(workspace, target), trivyMisconfigurations(parseJson(TRIVY, res.stdout))));
    });

  tool('scan_snyk_test', 'Test a project for vulnerable dependencies (snyk)',
    'Run snyk test on a project directory in the workspace, when the snyk CLI is installed and SNYK_TOKEN is set: issues by severity, the top 20 and the version that fixes each. Uploads the dependency list to Snyk, as snyk test always does; changes nothing locally.',
    snykSchema, 'Invalid scan: path is a directory in the workspace; severity_threshold is low, medium, high or critical.',
    async (args: z.infer<typeof snykSchema>) => {
      if (!env.SNYK_TOKEN || env.SNYK_TOKEN.trim() === '') {
        return dataResult('snyk scan', { configured: false, message: 'SNYK_TOKEN is not set, so snyk test is not run. Set it in .env (see docs/SECURITY-SCANS.md).' });
      }
      const workspace = resolveWorkspace(env);
      const dir = confinePath(workspace, args.path, 'dir', 'path');
      // snyk: 0 no issues, 1 issues found, 2 failure, 3 no supported project.
      const res = await run(SNYK, ['test', '--json', ...(args.severity_threshold ? ['--severity-threshold=' + args.severity_threshold] : [])], dir, [0, 1]);
      if ('missing' in res) return notInstalledResult(SNYK);
      if ('failed' in res) return errorResult(res.failed);
      return dataResult('snyk test', summarise('snyk test', shown(workspace, dir), snykFindings(parseJson(SNYK, res.stdout))));
    });
}

async function main(): Promise<void> {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerScannerTools(server);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch(() => {
    process.stderr.write(SERVER_NAME + ' failed to start.' + NL);
    process.exit(1);
  });
}
