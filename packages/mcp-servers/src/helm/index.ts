#!/usr/bin/env node
/**
 * Helm MCP server: releases, status, history and values (secrets redacted),
 * plus an approved upgrade of a chart in the workspace and an approved rollback.
 *
 * Runs the operator's own `helm` with execFile (no shell) and the kubeconfig
 * the daemon already has. An upgrade is two steps: helm_upgrade_preview (read)
 * does `helm upgrade --dry-run` and returns a preview id and summary; the
 * approved helm_upgrade must quote both, so the approval request shows what
 * the dry run said, and it refuses if the chart or values file changed since.
 */
import { SERVER_VERSION } from '../shared/version';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { dataResult, errorResult } from '../shared/untrusted';
import {
  CLI_CHANGE_TIMEOUT_MS,
  CLI_READ_TIMEOUT_MS,
  CliError,
  PreviewStore,
  childEnv,
  cliFailure,
  confinePath,
  isPreviewId,
  isSafeName,
  redactByKey,
  resolveWorkspace,
  runCli,
  sha256File,
  sha256Tree,
  shown,
  tail,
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

const SERVER_NAME = 'vigyl-helm';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);
const HELM = 'helm';
/** Passed to helm itself, so --atomic rolls back before our own timeout kills it. */
const HELM_WAIT = '10m0s';
const PREVIEW_TTL_MS = 60 * 60_000;
const MAX_RESOURCES_IN_SUMMARY = 15;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  helm_list: 'read',
  helm_status: 'read',
  helm_history: 'read',
  helm_get_values: 'read',
  helm_upgrade_preview: 'read',
  helm_upgrade: 'write',
  helm_rollback: 'write',
};

export interface HelmOptions {
  env?: NodeJS.ProcessEnv;
  readTimeoutMs?: number;
  changeTimeoutMs?: number;
}

// Release names are DNS labels of at most 53 characters; namespaces 63.
const releaseSchema = z.string().refine((v) => isSafeName(v, '-.', 53) && v === v.toLowerCase());
const namespaceSchema = z.string().refine((v) => isSafeName(v, '-', 63) && v === v.toLowerCase());
const pathSchema = z.string().min(1).max(1024);

const listSchema = z.object({
  namespace: namespaceSchema.optional(),
  all_namespaces: z.boolean().default(false),
});
const releaseArgs = z.object({ release: releaseSchema, namespace: namespaceSchema.optional() });
const historySchema = releaseArgs.extend({ max: z.number().int().min(1).max(50).default(10) });
const valuesSchema = releaseArgs.extend({
  all: z.boolean().default(false),
  revision: z.number().int().min(1).max(1_000_000).optional(),
});
const previewSchema = releaseArgs.extend({
  chart: pathSchema,
  values_file: pathSchema.optional(),
  install: z.boolean().default(false),
});
const upgradeSchema = z.object({
  preview_id: z.string().refine(isPreviewId),
  preview_summary: z.string().min(1).max(4000),
});
const rollbackSchema = releaseArgs.extend({ revision: z.number().int().min(1).max(1_000_000).optional() });

interface Preview {
  release: string;
  namespace?: string;
  chart: string;
  chartHash: string;
  valuesFile?: string;
  valuesHash?: string;
  install: boolean;
  summary: string;
}

function nsArgs(namespace: string | undefined): string[] {
  return namespace ? ['--namespace', namespace] : [];
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new CliError('helm returned output that is not JSON.');
  }
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown, max = 300): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** kind/name of every object in a rendered manifest, in order. Values and Secret data never leave. */
export function manifestResources(manifest: string): string[] {
  const out: string[] = [];
  for (const doc of manifest.split(NL + '---')) {
    let kind: string | undefined;
    let name: string | undefined;
    let inMetadata = false;
    // The indent of metadata's own keys, so labels.name is not mistaken for metadata.name.
    let metaIndent = -1;
    for (const line of doc.split(NL)) {
      if (line.startsWith('kind:')) kind = line.slice(5).trim();
      if (line.startsWith('metadata:')) {
        inMetadata = true;
        continue;
      }
      if (!inMetadata || line.trim() === '' || line.trim().startsWith('#')) continue;
      const indent = line.length - line.trimStart().length;
      if (indent === 0) {
        inMetadata = false;
        continue;
      }
      if (metaIndent < 0) metaIndent = indent;
      if (indent === metaIndent && name === undefined && line.trim().startsWith('name:')) {
        name = line.trim().slice(5).trim().split('"').join('').split("'").join('');
      }
    }
    if (kind) out.push(kind.slice(0, 60) + '/' + (name ?? '?').slice(0, 120));
  }
  return out;
}

export function registerHelmTools(server: McpServer, options: HelmOptions = {}): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const env = options.env ?? process.env;
  const readTimeoutMs = options.readTimeoutMs ?? CLI_READ_TIMEOUT_MS;
  const changeTimeoutMs = options.changeTimeoutMs ?? CLI_CHANGE_TIMEOUT_MS;
  const previews = new PreviewStore<Preview>(PREVIEW_TTL_MS);

  const helm = async (args: string[], timeoutMs: number): Promise<{ stdout: string } | { failed: string }> => {
    const workspace = resolveWorkspace(env);
    const run = await runCli(HELM, args, { cwd: workspace, env: childEnv(env), timeoutMs });
    if (run.code !== 0) return { failed: cliFailure(HELM, run) };
    return { stdout: run.stdout };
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
          return errorResult(error instanceof CliError ? error.message : 'The helm call failed.');
        }
      },
    );
  };

  tool('helm_list', 'List Helm releases',
    'List releases in a namespace (the kubeconfig default when none is given) or in all namespaces.',
    listSchema, 'Invalid filter: namespace is a Kubernetes namespace name.',
    async (args: z.infer<typeof listSchema>) => {
      const scope = args.all_namespaces ? ['--all-namespaces'] : nsArgs(args.namespace);
      const res = await helm(['list', '--output', 'json', '--max', '256', ...scope], readTimeoutMs);
      if ('failed' in res) return errorResult(res.failed);
      const list = parseJson(res.stdout);
      return dataResult('helm releases', (Array.isArray(list) ? list : []).map((r: Record<string, unknown>) => ({
        name: str(r.name, 60),
        namespace: str(r.namespace, 70),
        revision: str(r.revision, 20) ?? num(r.revision),
        updated: str(r.updated, 60),
        status: str(r.status, 30),
        chart: str(r.chart, 120),
        app_version: str(r.app_version, 60),
      })));
    });

  tool('helm_status', 'Show a Helm release',
    'Status of one release: revision, state, chart and notes. Values and the manifest are not included.',
    releaseArgs, 'Invalid release: release and namespace are lowercase Kubernetes names.',
    async (args: z.infer<typeof releaseArgs>) => {
      const res = await helm(['status', args.release, '--output', 'json', ...nsArgs(args.namespace)], readTimeoutMs);
      if ('failed' in res) return errorResult(res.failed);
      const r = obj(parseJson(res.stdout));
      const info = obj(r.info);
      const meta = obj(obj(r.chart).metadata);
      return dataResult('helm release status', {
        name: str(r.name, 60),
        namespace: str(r.namespace, 70),
        revision: num(r.version),
        status: str(info.status, 30),
        description: str(info.description, 500),
        first_deployed: str(info.first_deployed, 60),
        last_deployed: str(info.last_deployed, 60),
        chart: str(meta.name, 120),
        chart_version: str(meta.version, 60),
        app_version: str(meta.appVersion, 60),
        notes: str(info.notes, 2000),
      });
    });

  tool('helm_history', 'Show a Helm release history',
    'Revisions of one release, newest last (default 10, max 50).',
    historySchema, 'Invalid history request: release, namespace, max 1-50.',
    async (args: z.infer<typeof historySchema>) => {
      const res = await helm(['history', args.release, '--output', 'json', '--max', String(args.max), ...nsArgs(args.namespace)], readTimeoutMs);
      if ('failed' in res) return errorResult(res.failed);
      const list = parseJson(res.stdout);
      return dataResult('helm release history', (Array.isArray(list) ? list : []).map((h: Record<string, unknown>) => ({
        revision: num(h.revision),
        updated: str(h.updated, 60),
        status: str(h.status, 30),
        chart: str(h.chart, 120),
        app_version: str(h.app_version, 60),
        description: str(h.description, 300),
      })));
    });

  tool('helm_get_values', 'Show a Helm release values',
    'The values of a release (user-supplied, or all computed with all=true). Any key named like a password, token, secret or key is redacted.',
    valuesSchema, 'Invalid values request: release, namespace, revision (a positive integer), all.',
    async (args: z.infer<typeof valuesSchema>) => {
      const res = await helm([
        'get', 'values', args.release, '--output', 'json',
        ...(args.all ? ['--all'] : []),
        ...(args.revision ? ['--revision', String(args.revision)] : []),
        ...nsArgs(args.namespace),
      ], readTimeoutMs);
      if ('failed' in res) return errorResult(res.failed);
      return dataResult('helm release values (secrets redacted)', redactByKey(parseJson(res.stdout) ?? {}));
    });

  tool('helm_upgrade_preview', 'Preview a Helm upgrade',
    'Dry-run an upgrade of a release to a chart in the workspace (a directory or .tgz), with an optional values file in the workspace. ' +
      'Changes nothing. Returns preview_id and summary; helm_upgrade needs both, exactly as returned, within an hour.',
    previewSchema, 'Invalid preview: release, chart (a path in the workspace), values_file, namespace, install.',
    async (args: z.infer<typeof previewSchema>) => {
      const workspace = resolveWorkspace(env);
      const chart = confinePath(workspace, args.chart, 'any', 'chart');
      const valuesFile = args.values_file ? confinePath(workspace, args.values_file, 'file', 'values_file') : undefined;
      const chartHash = sha256Tree(chart);
      const valuesHash = valuesFile ? sha256File(valuesFile) : undefined;
      const res = await helm([
        'upgrade', args.release, chart, '--dry-run', '--output', 'json',
        ...(args.install ? ['--install'] : []),
        ...(valuesFile ? ['--values', valuesFile] : []),
        ...nsArgs(args.namespace),
      ], readTimeoutMs);
      if ('failed' in res) return errorResult(res.failed);
      const r = obj(parseJson(res.stdout));
      const meta = obj(obj(r.chart).metadata);
      const resources = manifestResources(typeof r.manifest === 'string' ? r.manifest : '');
      const listed = resources.slice(0, MAX_RESOURCES_IN_SUMMARY).join(', ');
      const more = resources.length > MAX_RESOURCES_IN_SUMMARY ? ' and ' + (resources.length - MAX_RESOURCES_IN_SUMMARY) + ' more' : '';
      const summary = 'Upgrade ' + args.release + ' in ' + (args.namespace ?? 'the default namespace') +
        ' to chart ' + (str(meta.name, 120) ?? '?') + ' ' + (str(meta.version, 60) ?? '?') +
        (num(r.version) !== undefined ? ' (revision ' + num(r.version) + ')' : '') +
        ' from ' + shown(workspace, chart) + (valuesFile ? ' with ' + shown(workspace, valuesFile) : '') +
        ', --atomic. ' + resources.length + ' resources' + (listed ? ': ' + listed + more : '') + '.';
      const previewId = previews.put({
        release: args.release, namespace: args.namespace, chart, chartHash, valuesFile, valuesHash, install: args.install, summary,
      });
      return dataResult('helm upgrade dry run', {
        preview_id: previewId,
        summary,
        resources: resources.slice(0, 200),
        notes: str(obj(r.info).notes, 2000),
        next: 'To upgrade, call helm_upgrade with this preview_id and preview_summary set to the summary exactly.',
      });
    });

  tool('helm_upgrade', 'Upgrade a Helm release',
    'Run the upgrade a helm_upgrade_preview showed, with --atomic (a failed upgrade rolls back). ' +
      'preview_id and preview_summary must be exactly what the preview returned; the chart and values file must be unchanged since. Requires approval.',
    upgradeSchema, 'Invalid upgrade: preview_id and preview_summary come from helm_upgrade_preview.',
    async (args: z.infer<typeof upgradeSchema>) => {
      const preview = previews.take(args.preview_id);
      if (!preview) return errorResult('No such preview (each is used once and lasts an hour). Run helm_upgrade_preview again.');
      if (preview.summary !== args.preview_summary) {
        return errorResult('preview_summary does not match what the preview returned; nothing was changed. Run helm_upgrade_preview again.');
      }
      const workspace = resolveWorkspace(env);
      try {
        confinePath(workspace, preview.chart, 'any', 'chart');
        if (preview.valuesFile) confinePath(workspace, preview.valuesFile, 'file', 'values_file');
      } catch (error) {
        return errorResult(error instanceof CliError ? error.message : 'The chart is gone.');
      }
      if (sha256Tree(preview.chart) !== preview.chartHash ||
          (preview.valuesFile && sha256File(preview.valuesFile) !== preview.valuesHash)) {
        return errorResult('The chart or values file changed since the preview; nothing was changed. Run helm_upgrade_preview again.');
      }
      const res = await helm([
        'upgrade', preview.release, preview.chart, '--atomic', '--timeout', HELM_WAIT, '--output', 'json',
        ...(preview.install ? ['--install'] : []),
        ...(preview.valuesFile ? ['--values', preview.valuesFile] : []),
        ...nsArgs(preview.namespace),
      ], changeTimeoutMs);
      if ('failed' in res) return errorResult(res.failed);
      const r = obj(parseJson(res.stdout));
      return dataResult('helm upgrade done', {
        release: preview.release,
        revision: num(r.version),
        status: str(obj(r.info).status, 30),
        description: str(obj(r.info).description, 500),
      });
    });

  tool('helm_rollback', 'Roll back a Helm release',
    'Roll a release back to a revision (the previous one when none is given) and wait for it. Requires approval.',
    rollbackSchema, 'Invalid rollback: release, namespace, revision (a positive integer).',
    async (args: z.infer<typeof rollbackSchema>) => {
      const res = await helm([
        'rollback', args.release, ...(args.revision ? [String(args.revision)] : []),
        '--wait', '--timeout', HELM_WAIT, ...nsArgs(args.namespace),
      ], changeTimeoutMs);
      if ('failed' in res) return errorResult(res.failed);
      return dataResult('helm rollback done', {
        release: args.release,
        to_revision: args.revision ?? 'previous',
        output: tail(res.stdout.trim(), 2000),
      });
    });
}

async function main(): Promise<void> {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerHelmTools(server);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch(() => {
    process.stderr.write(SERVER_NAME + ' failed to start.' + NL);
    process.exit(1);
  });
}
