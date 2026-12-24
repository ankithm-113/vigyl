#!/usr/bin/env node
/**
 * Pulumi MCP server: stacks, outputs (secrets masked) and previews, plus an
 * approved `pulumi up`.
 *
 * pulumi_up quotes a pulumi_preview by id and summary, so the approval request
 * shows what the preview said. Pulumi has no stable saved plan to apply (update
 * plans are still experimental), so just before `up --yes` the preview is run
 * again and must produce the same summary; if the stack or program changed,
 * nothing runs. Runs the operator's own `pulumi` with execFile, never a shell,
 * inside VIGYL_WORKSPACE, and never passes --show-secrets.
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

const SERVER_NAME = 'vigyl-pulumi';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);
const PULUMI = 'pulumi';
const PREVIEW_TTL_MS = 30 * 60_000;
const MAX_NAMED_DELETES = 10;
const SUMMARY_ORDER = ['create', 'update', 'replace', 'delete', 'same'];

export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  pulumi_stacks: 'read',
  pulumi_outputs: 'read',
  pulumi_preview: 'read',
  pulumi_up: 'destructive',
};

export interface PulumiOptions {
  env?: NodeJS.ProcessEnv;
  readTimeoutMs?: number;
  changeTimeoutMs?: number;
}

const dirSchema = z.string().min(1).max(1024).default('.');
// org/project/stack, each part letters, digits, - _ .
const stackSchema = z.string().refine((v) => isSafeName(v, '-_./', 200));

const stacksSchema = z.object({ dir: dirSchema });
const stackArgs = z.object({ dir: dirSchema, stack: stackSchema });
const upSchema = z.object({
  preview_id: z.string().refine(isPreviewId),
  preview_summary: z.string().min(1).max(4000),
});

interface Preview {
  workspace: string;
  dir: string;
  stack: string;
  summary: string;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown, max = 300): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function urnName(urn: unknown): string {
  if (typeof urn !== 'string') return '?';
  const parts = urn.split('::');
  return (parts[parts.length - 1] ?? '?').slice(0, 120);
}

function urnType(urn: unknown): string | undefined {
  if (typeof urn !== 'string') return undefined;
  const parts = urn.split('::');
  return parts.length >= 2 ? (parts[parts.length - 2] ?? '').slice(0, 120) : undefined;
}

/** One line from `pulumi preview --json`: the counts in a fixed order, then what it deletes or replaces. */
export function summarisePreview(stack: string, preview: unknown): { summary: string; steps: Array<{ op?: string; type?: string; name: string }> } {
  const p = obj(preview);
  const counts = obj(p.changeSummary);
  const keys = [
    ...SUMMARY_ORDER.filter((k) => k in counts),
    ...Object.keys(counts).filter((k) => !SUMMARY_ORDER.includes(k)).sort(),
  ];
  const parts = keys
    .filter((k) => typeof counts[k] === 'number')
    .map((k) => k.slice(0, 30) + ' ' + String(counts[k]));
  const steps = (Array.isArray(p.steps) ? p.steps : []).map((s) => {
    const step = obj(s);
    return { op: str(step.op, 40), type: urnType(step.urn), name: urnName(step.urn) };
  });
  const removing = steps.filter((s) => s.op !== undefined && (s.op.includes('delete') || s.op.includes('replace')))
    .map((s) => s.name);
  const unique = [...new Set(removing)];
  let summary = 'Preview of ' + stack + ': ' + (parts.length > 0 ? parts.join(', ') : 'no changes reported') + '.';
  if (unique.length > 0) {
    summary += ' Deletes or replaces: ' + unique.slice(0, MAX_NAMED_DELETES).join(', ') +
      (unique.length > MAX_NAMED_DELETES ? ' and ' + (unique.length - MAX_NAMED_DELETES) + ' more' : '') + '.';
  }
  return { summary, steps };
}

export function registerPulumiTools(server: McpServer, options: PulumiOptions = {}): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const env = options.env ?? process.env;
  const readTimeoutMs = options.readTimeoutMs ?? CLI_READ_TIMEOUT_MS;
  const changeTimeoutMs = options.changeTimeoutMs ?? CLI_CHANGE_TIMEOUT_MS;
  const previews = new PreviewStore<Preview>(PREVIEW_TTL_MS);
  const pulumiEnv = (): NodeJS.ProcessEnv => childEnv(env, { PULUMI_SKIP_UPDATE_CHECK: 'true' });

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
          return errorResult(error instanceof CliError ? error.message : 'The pulumi call failed.');
        }
      },
    );
  };

  const preview = async (dir: string, stack: string): Promise<{ summary: string; steps: Array<{ op?: string; type?: string; name: string }>; diagnostics: string[] } | { failed: string }> => {
    const run = await runCli(PULUMI, ['preview', '--json', '--non-interactive', '--stack', stack], {
      cwd: dir, env: pulumiEnv(), timeoutMs: readTimeoutMs,
    });
    if (run.code !== 0) return { failed: cliFailure(PULUMI, run) };
    let parsed: unknown;
    try {
      parsed = JSON.parse(run.stdout.trim() || '{}');
    } catch {
      return { failed: 'pulumi returned a preview that is not JSON.' };
    }
    const diagnostics = (Array.isArray(obj(parsed).diagnostics) ? obj(parsed).diagnostics as unknown[] : [])
      .map((d) => str(obj(d).message, 500))
      .filter((m): m is string => m !== undefined)
      .slice(0, 20);
    return { ...summarisePreview(stack, parsed), diagnostics };
  };

  tool('pulumi_stacks', 'List Pulumi stacks',
    'List the stacks of the Pulumi project in a directory of the workspace.',
    stacksSchema, 'Invalid request: dir is a directory in the workspace.',
    async (args: z.infer<typeof stacksSchema>) => {
      const workspace = resolveWorkspace(env);
      const dir = confinePath(workspace, args.dir, 'dir', 'dir');
      const run = await runCli(PULUMI, ['stack', 'ls', '--json'], { cwd: dir, env: pulumiEnv(), timeoutMs: readTimeoutMs });
      if (run.code !== 0) return errorResult(cliFailure(PULUMI, run));
      let list: unknown;
      try {
        list = JSON.parse(run.stdout.trim() || '[]');
      } catch {
        return errorResult('pulumi returned output that is not JSON.');
      }
      return dataResult('pulumi stacks', (Array.isArray(list) ? list : []).map((s) => {
        const stack = obj(s);
        return {
          name: str(stack.name, 200),
          current: stack.current === true,
          last_update: str(stack.lastUpdate, 60),
          update_in_progress: stack.updateInProgress === true,
          resource_count: typeof stack.resourceCount === 'number' ? stack.resourceCount : undefined,
          url: str(stack.url, 300),
        };
      }));
    });

  tool('pulumi_outputs', 'Show Pulumi stack outputs',
    'Show the outputs of a stack. Secret outputs stay masked (never --show-secrets), and so does any key named like a secret.',
    stackArgs, 'Invalid request: dir is a directory in the workspace, stack a stack name.',
    async (args: z.infer<typeof stackArgs>) => {
      const workspace = resolveWorkspace(env);
      const dir = confinePath(workspace, args.dir, 'dir', 'dir');
      const run = await runCli(PULUMI, ['stack', 'output', '--json', '--stack', args.stack], { cwd: dir, env: pulumiEnv(), timeoutMs: readTimeoutMs });
      if (run.code !== 0) return errorResult(cliFailure(PULUMI, run));
      let outputs: unknown;
      try {
        outputs = JSON.parse(run.stdout.trim() || '{}');
      } catch {
        return errorResult('pulumi returned output that is not JSON.');
      }
      return dataResult('pulumi outputs (secrets masked)', redactByKey(outputs));
    });

  tool('pulumi_preview', 'Preview a Pulumi update',
    'Run pulumi preview for a stack. Changes nothing. Returns preview_id and summary; pulumi_up needs both, exactly as returned, within 30 minutes.',
    stackArgs, 'Invalid request: dir is a directory in the workspace, stack a stack name.',
    async (args: z.infer<typeof stackArgs>) => {
      const workspace = resolveWorkspace(env);
      const dir = confinePath(workspace, args.dir, 'dir', 'dir');
      const res = await preview(dir, args.stack);
      if ('failed' in res) return errorResult(res.failed);
      const previewId = previews.put({ workspace, dir, stack: args.stack, summary: res.summary });
      return dataResult('pulumi preview', {
        preview_id: previewId,
        summary: res.summary,
        steps: res.steps.filter((s) => s.op !== 'same').slice(0, 200),
        diagnostics: res.diagnostics,
        next: 'To update, call pulumi_up with this preview_id and preview_summary set to the summary exactly.',
      });
    });

  tool('pulumi_up', 'Run pulumi up',
    'Update a stack as a pulumi_preview showed. preview_id and preview_summary must be exactly what the preview returned; ' +
      'the preview is run again first and nothing changes unless it still says the same. Requires approval.',
    upSchema, 'Invalid update: preview_id and preview_summary come from pulumi_preview.',
    async (args: z.infer<typeof upSchema>) => {
      const saved = previews.take(args.preview_id);
      if (!saved) return errorResult('No such preview (each is used once and lasts 30 minutes). Run pulumi_preview again.');
      if (saved.summary !== args.preview_summary) {
        return errorResult('preview_summary does not match what pulumi_preview returned; nothing was changed. Run pulumi_preview again.');
      }
      const workspace = resolveWorkspace(env);
      if (workspace !== saved.workspace) return errorResult('The workspace changed since the preview; nothing was changed.');
      const dir = confinePath(workspace, saved.dir, 'dir', 'dir');
      const again = await preview(dir, saved.stack);
      if ('failed' in again) return errorResult(again.failed);
      if (again.summary !== saved.summary) {
        return errorResult('The stack or program changed since the preview; nothing was changed.' + NL +
          'Now: ' + again.summary + NL + 'Run pulumi_preview again.');
      }
      const run = await runCli(PULUMI, [
        'up', '--yes', '--skip-preview', '--non-interactive', '--color', 'never', '--stack', saved.stack,
      ], { cwd: dir, env: pulumiEnv(), timeoutMs: changeTimeoutMs });
      if (run.code !== 0) return errorResult(cliFailure(PULUMI, run));
      return dataResult('pulumi up done', { stack: saved.stack, applied: saved.summary, output: tail(run.stdout.trim(), 4000) });
    });
}

async function main(): Promise<void> {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerPulumiTools(server);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch(() => {
    process.stderr.write(SERVER_NAME + ' failed to start.' + NL);
    process.exit(1);
  });
}
