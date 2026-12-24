#!/usr/bin/env node
/**
 * Terraform MCP server: plan, state list, workspaces and outputs (sensitive
 * ones masked), plus an approved apply of a saved plan.
 *
 * terraform_apply never runs a fresh `terraform apply`: it applies only a plan
 * file that terraform_plan wrote in this workspace's .vigyl/plans, quoted by
 * id and summary, so the approval request shows what will change and the
 * change cannot differ from it (terraform itself refuses a stale plan, and the
 * file's hash is checked here). Runs the operator's own `terraform` with
 * execFile, never a shell, inside VIGYL_WORKSPACE.
 */
import { SERVER_VERSION } from '../shared/version';
import * as fs from 'node:fs';
import * as path from 'node:path';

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

const SERVER_NAME = 'vigyl-terraform';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);
const TERRAFORM = 'terraform';
const PLAN_TTL_MS = 60 * 60_000;
const MAX_NAMED_DESTROYS = 10;

export const PLANS_DIR = path.join('.vigyl', 'plans');

export const TOOL_RISKS: Readonly<Record<string, Risk>> = {
  terraform_plan: 'read',
  terraform_state_list: 'read',
  terraform_workspaces: 'read',
  terraform_output: 'read',
  terraform_apply: 'destructive',
};

export interface TerraformOptions {
  env?: NodeJS.ProcessEnv;
  readTimeoutMs?: number;
  changeTimeoutMs?: number;
}

const dirSchema = z.string().min(1).max(1024).default('.');
const tfWorkspaceSchema = z.string().refine((v) => isSafeName(v, '-_', 90));

const planSchema = z.object({
  dir: dirSchema,
  tf_workspace: tfWorkspaceSchema.optional(),
  destroy: z.boolean().default(false),
});
const dirArgs = z.object({ dir: dirSchema, tf_workspace: tfWorkspaceSchema.optional() });
const workspacesSchema = z.object({ dir: dirSchema });
const applySchema = z.object({
  plan_id: z.string().refine(isPreviewId),
  plan_summary: z.string().min(1).max(4000),
});

interface SavedPlan {
  workspace: string;
  dir: string;
  planPath: string;
  hash: string;
  tfWorkspace?: string;
  summary: string;
}

/**
 * The headline terraform prints ("Plan: 1 to add, 0 to change, 2 to destroy.")
 * plus every resource it will destroy or replace, by address, because those are
 * the lines a person approving needs to see.
 */
export function summarisePlan(stdout: string): { summary: string; changes: string[] } {
  const lines = stdout.split(NL).map((line) => line.trim());
  const headline = lines.find((line) => line.startsWith('Plan: ')) ??
    (lines.some((line) => line.startsWith('No changes.')) ? 'No changes.' : 'Plan summary not found in terraform output.');
  const changes = lines.filter((line) => line.startsWith('# ') && (line.includes(' will be ') || line.includes(' must be ')));
  const destroys = changes
    .filter((line) => line.includes('destroyed') || line.includes('replaced'))
    .map((line) => line.slice(2).split(' ')[0]!);
  let summary = headline;
  if (destroys.length > 0) {
    summary += ' Destroys or replaces: ' + destroys.slice(0, MAX_NAMED_DESTROYS).join(', ') +
      (destroys.length > MAX_NAMED_DESTROYS ? ' and ' + (destroys.length - MAX_NAMED_DESTROYS) + ' more' : '') + '.';
  }
  return { summary, changes: changes.map((line) => line.slice(2)) };
}

export function registerTerraformTools(server: McpServer, options: TerraformOptions = {}): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const env = options.env ?? process.env;
  const readTimeoutMs = options.readTimeoutMs ?? CLI_READ_TIMEOUT_MS;
  const changeTimeoutMs = options.changeTimeoutMs ?? CLI_CHANGE_TIMEOUT_MS;
  const plans = new PreviewStore<SavedPlan>(PLAN_TTL_MS);

  const tfEnv = (tfWorkspace: string | undefined): NodeJS.ProcessEnv =>
    childEnv(env, { TF_IN_AUTOMATION: '1', TF_INPUT: '0', TF_WORKSPACE: tfWorkspace });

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
          return errorResult(error instanceof CliError ? error.message : 'The terraform call failed.');
        }
      },
    );
  };

  tool('terraform_plan', 'Plan a Terraform change',
    'Run terraform plan (-input=false -lock=false) in a directory of the workspace and save the plan under .vigyl/plans. Changes no infrastructure. ' +
      'Returns plan_id and summary; terraform_apply needs both, exactly as returned, within an hour.',
    planSchema, 'Invalid plan request: dir is a directory in the workspace, tf_workspace a workspace name, destroy true or false.',
    async (args: z.infer<typeof planSchema>) => {
      const workspace = resolveWorkspace(env);
      const dir = confinePath(workspace, args.dir, 'dir', 'dir');
      const plansDir = path.join(workspace, PLANS_DIR);
      fs.mkdirSync(plansDir, { recursive: true });
      const realPlans = confinePath(workspace, PLANS_DIR, 'dir', '.vigyl/plans');
      const stamp = Date.now().toString(36) + '-' + process.pid.toString(36);
      const planPath = path.join(realPlans, 'plan-' + stamp + '-' + Math.random().toString(36).slice(2, 8) + '.tfplan');
      const run = await runCli(TERRAFORM, [
        'plan', '-input=false', '-no-color', '-lock=false', '-detailed-exitcode', '-out=' + planPath,
        ...(args.destroy ? ['-destroy'] : []),
      ], { cwd: dir, env: tfEnv(args.tf_workspace), timeoutMs: readTimeoutMs });
      if (run.code !== 0 && run.code !== 2) {
        fs.rmSync(planPath, { force: true });
        return errorResult(cliFailure(TERRAFORM, run));
      }
      const { summary, changes } = summarisePlan(run.stdout);
      if (run.code === 0) {
        fs.rmSync(planPath, { force: true });
        return dataResult('terraform plan', { summary: 'No changes.', changes: [], plan_text: tail(run.stdout.trim(), 8000) });
      }
      if (!fs.existsSync(planPath)) return errorResult('terraform reported changes but wrote no plan file.');
      const planId = plans.put({ workspace, dir, planPath, hash: sha256File(planPath), tfWorkspace: args.tf_workspace, summary });
      return dataResult('terraform plan', {
        plan_id: planId,
        summary,
        plan_file: shown(workspace, planPath),
        changes: changes.slice(0, 200),
        plan_text: tail(run.stdout.trim(), 12000),
        next: 'To apply, call terraform_apply with this plan_id and plan_summary set to the summary exactly.',
      });
    });

  tool('terraform_state_list', 'List Terraform state',
    'List the resource addresses in the state of a directory in the workspace.',
    dirArgs, 'Invalid request: dir is a directory in the workspace, tf_workspace a workspace name.',
    async (args: z.infer<typeof dirArgs>) => {
      const workspace = resolveWorkspace(env);
      const dir = confinePath(workspace, args.dir, 'dir', 'dir');
      const run = await runCli(TERRAFORM, ['state', 'list'], { cwd: dir, env: tfEnv(args.tf_workspace), timeoutMs: readTimeoutMs });
      if (run.code !== 0) return errorResult(cliFailure(TERRAFORM, run));
      const addresses = run.stdout.split(NL).map((line) => line.trim()).filter((line) => line !== '');
      return dataResult('terraform state', { count: addresses.length, addresses: addresses.slice(0, 1000) });
    });

  tool('terraform_workspaces', 'List Terraform workspaces',
    'List the Terraform workspaces of a directory in the workspace, marking the current one.',
    workspacesSchema, 'Invalid request: dir is a directory in the workspace.',
    async (args: z.infer<typeof workspacesSchema>) => {
      const workspace = resolveWorkspace(env);
      const dir = confinePath(workspace, args.dir, 'dir', 'dir');
      const run = await runCli(TERRAFORM, ['workspace', 'list'], { cwd: dir, env: tfEnv(undefined), timeoutMs: readTimeoutMs });
      if (run.code !== 0) return errorResult(cliFailure(TERRAFORM, run));
      const names = run.stdout.split(NL).map((line) => line.trim()).filter((line) => line !== '');
      return dataResult('terraform workspaces', names.map((line) => ({
        name: (line.startsWith('* ') ? line.slice(2) : line).slice(0, 100),
        current: line.startsWith('* '),
      })));
    });

  tool('terraform_output', 'Show Terraform outputs',
    'Show the root module outputs of a directory in the workspace. Sensitive outputs are masked, and so is any key named like a secret.',
    dirArgs, 'Invalid request: dir is a directory in the workspace, tf_workspace a workspace name.',
    async (args: z.infer<typeof dirArgs>) => {
      const workspace = resolveWorkspace(env);
      const dir = confinePath(workspace, args.dir, 'dir', 'dir');
      const run = await runCli(TERRAFORM, ['output', '-no-color', '-json'], { cwd: dir, env: tfEnv(args.tf_workspace), timeoutMs: readTimeoutMs });
      if (run.code !== 0) return errorResult(cliFailure(TERRAFORM, run));
      let parsed: unknown;
      try {
        parsed = JSON.parse(run.stdout.trim() || '{}');
      } catch {
        return errorResult('terraform returned output that is not JSON.');
      }
      const out: Record<string, unknown> = {};
      for (const [name, entry] of Object.entries((parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>)) {
        const item = (entry && typeof entry === 'object' ? entry : {}) as { sensitive?: unknown; value?: unknown };
        // Anything but an explicit sensitive:false is masked, so a missing flag fails closed.
        const masked = redactByKey({ [name]: item.value }) as Record<string, unknown>;
        out[name] = item.sensitive === false ? masked[name] : '[sensitive]';
      }
      return dataResult('terraform outputs (sensitive values masked)', out);
    });

  tool('terraform_apply', 'Apply a saved Terraform plan',
    'Apply exactly the plan terraform_plan saved, never a fresh apply. plan_id and plan_summary must be exactly what terraform_plan returned; ' +
      'the summary (what is added, changed and destroyed) is what the approval shows. Each plan is applied at most once. Requires approval.',
    applySchema, 'Invalid apply: plan_id and plan_summary come from terraform_plan.',
    async (args: z.infer<typeof applySchema>) => {
      const plan = plans.take(args.plan_id);
      if (!plan) return errorResult('No such plan (each is applied once and lasts an hour). Run terraform_plan again.');
      if (plan.summary !== args.plan_summary) {
        return errorResult('plan_summary does not match what terraform_plan returned; nothing was applied. Run terraform_plan again.');
      }
      const workspace = resolveWorkspace(env);
      if (workspace !== plan.workspace) return errorResult('The workspace changed since the plan; nothing was applied.');
      let planPath: string;
      let dir: string;
      try {
        planPath = confinePath(workspace, plan.planPath, 'file', 'plan file');
        dir = confinePath(workspace, plan.dir, 'dir', 'dir');
      } catch (error) {
        return errorResult(error instanceof CliError ? error.message : 'The plan file is gone.');
      }
      const plansDir = confinePath(workspace, PLANS_DIR, 'dir', '.vigyl/plans');
      if (path.dirname(planPath) !== plansDir || sha256File(planPath) !== plan.hash) {
        return errorResult('The plan file changed since terraform_plan wrote it; nothing was applied. Run terraform_plan again.');
      }
      try {
        const run = await runCli(TERRAFORM, ['apply', '-input=false', '-no-color', planPath], {
          cwd: dir, env: tfEnv(plan.tfWorkspace), timeoutMs: changeTimeoutMs,
        });
        if (run.code !== 0) return errorResult(cliFailure(TERRAFORM, run));
        return dataResult('terraform apply done', { applied: plan.summary, output: tail(run.stdout.trim(), 4000) });
      } finally {
        fs.rmSync(planPath, { force: true });
      }
    });
}

async function main(): Promise<void> {
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerTerraformTools(server);
  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch(() => {
    process.stderr.write(SERVER_NAME + ' failed to start.' + NL);
    process.exit(1);
  });
}
