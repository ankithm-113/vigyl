/**
 * Part 3 feature 180: usage metering.
 *
 * Counts what Vigyl did for one workspace in one calendar month (UTC), from
 * data the daemon already keeps: the audit log (.vigyl/audit, every action
 * and task) and the model usage ledger (.vigyl/llm-usage.json, model calls,
 * tokens and latency). Nothing new is recorded and nothing is sent: `vigyl
 * usage` prints the report, the dashboard shows it at /usage, and `vigyl
 * usage --export <file>` writes a signed JSON report the operator gives to
 * the billing server (POST /usage/report). The daemon makes no network call
 * for any of it.
 *
 * What is counted:
 *   actions  commands run (command_run), MCP gateway tool calls
 *            (mcp_gateway_call), approvals granted, purchases paid
 *   tasks    finished workflow runs, finished runbook steps, schedule runs,
 *            A2A tasks received, delegation contracts
 *   agent time  model time from the usage ledger: the latency samples times
 *            the calls. Exact while a cell has no more calls than samples
 *            (200); above that it is an average, and the report says so.
 *   model    calls, errors and tokens from the ledger. The ledger keeps the
 *            current month only, so a past month has no model figures.
 *
 * The signature is HMAC-SHA256 over the canonical report with the server's
 * licence key as the key; the billing server re-derives that key and checks
 * it. The key never appears in the report, only its SHA-256.
 */
import { createHash, createHmac } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { AuditLog, canonicalJson, type AuditEntry } from './audit-log';
import { USAGE_FILENAME } from './llm-usage';

export const USAGE_REPORT_VERSION = 1;
const PERIOD = new RegExp('^[0-9]{4}-(0[1-9]|1[0-2])$');
const NL = String.fromCharCode(10);
const SAMPLE_CAP = 200;

export interface UsageMeterReport {
  version: 1;
  /** A short hash of the workspace path: which workspace, without the path. */
  workspace: string;
  period: string;
  generated_at: string;
  actions: { commands: number; tool_calls: number; approvals_granted: number; purchases_paid: number; total: number };
  tasks: { workflow_runs: number; runbook_steps: number; schedule_runs: number; a2a_tasks: number; delegations: number; total: number };
  agent_time: { ms: number; approximate: boolean } | null;
  model: { calls: number; errors: number; tokens: number } | null;
  by_agent: Record<string, { actions: number; tasks: number }>;
  notes: string[];
}

export interface SignedUsageReport {
  report: UsageMeterReport;
  signature: { alg: 'HMAC-SHA256'; key_sha256: string; value: string };
}

export function isPeriod(value: unknown): value is string {
  return typeof value === 'string' && PERIOD.test(value);
}

export function workspaceRef(workspaceRoot: string): string {
  return createHash('sha256').update(path.resolve(workspaceRoot)).digest('hex').slice(0, 16);
}

type Kind = 'action' | 'task' | undefined;

function classify(entry: AuditEntry): { kind: Kind; bucket?: string } {
  const detail = entry.detail ?? {};
  switch (entry.type) {
    case 'command_run':
      return { kind: 'action', bucket: 'commands' };
    case 'mcp_gateway_call':
      return { kind: 'action', bucket: 'tool_calls' };
    case 'approval_granted':
      return entry.outcome === 'success' ? { kind: 'action', bucket: 'approvals_granted' } : { kind: undefined };
    case 'purchase':
      return detail['step'] === 'paid' ? { kind: 'action', bucket: 'purchases_paid' } : { kind: undefined };
    case 'workflow_run':
      return entry.outcome === 'pending' ? { kind: undefined } : { kind: 'task', bucket: 'workflow_runs' };
    case 'runbook_step':
      return entry.outcome === 'pending' ? { kind: undefined } : { kind: 'task', bucket: 'runbook_steps' };
    case 'schedule':
      return detail['event'] === 'schedule_run' ? { kind: 'task', bucket: 'schedule_runs' } : { kind: undefined };
    case 'a2a_task':
      return { kind: 'task', bucket: 'a2a_tasks' };
    default:
      return { kind: undefined };
  }
}

interface LedgerCell { agent?: unknown; calls?: unknown; errors?: unknown; tokens?: unknown; latencies?: unknown }

function readLedger(stateDir: string, period: string): { cells: LedgerCell[] } | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, USAGE_FILENAME), 'utf8')) as { month?: unknown; cells?: unknown };
    if (parsed.month !== period || parsed.cells === null || typeof parsed.cells !== 'object') return undefined;
    return { cells: Object.values(parsed.cells as Record<string, LedgerCell>) };
  } catch {
    return undefined;
  }
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0);

export interface MeterOptions {
  /** The workspace's .vigyl directory. */
  stateDir: string;
  workspaceRoot: string;
  /** YYYY-MM; default the current UTC month. */
  period?: string;
  now?: () => Date;
  /** Tests: the entries instead of the audit files. */
  entries?: readonly AuditEntry[];
}

export function meterUsage(options: MeterOptions): UsageMeterReport {
  const now = (options.now ?? (() => new Date()))();
  const period = options.period ?? now.toISOString().slice(0, 7);
  if (!isPeriod(period)) throw new Error('The period is a month: YYYY-MM.');
  const entries = options.entries ?? new AuditLog({ stateDir: options.stateDir }).entries();
  const actions = { commands: 0, tool_calls: 0, approvals_granted: 0, purchases_paid: 0, total: 0 };
  const tasks = { workflow_runs: 0, runbook_steps: 0, schedule_runs: 0, a2a_tasks: 0, delegations: 0, total: 0 };
  const byAgent: Record<string, { actions: number; tasks: number }> = {};
  const delegations = new Set<string>();
  for (const entry of entries) {
    if (entry.at.slice(0, 7) !== period) continue;
    if (entry.type === 'delegation') {
      if (entry.target !== '') delegations.add(entry.target);
      continue;
    }
    const { kind, bucket } = classify(entry);
    if (kind === undefined || bucket === undefined) continue;
    const agent = entry.agent ?? 'agent:none';
    const slot = byAgent[agent] ?? { actions: 0, tasks: 0 };
    if (kind === 'action') {
      actions[bucket as keyof typeof actions] += 1;
      actions.total += 1;
      slot.actions += 1;
    } else {
      tasks[bucket as keyof typeof tasks] += 1;
      tasks.total += 1;
      slot.tasks += 1;
    }
    byAgent[agent] = slot;
  }
  tasks.delegations = delegations.size;
  tasks.total += delegations.size;

  const notes: string[] = [];
  const ledger = readLedger(options.stateDir, period);
  let model: UsageMeterReport['model'] = null;
  let agentTime: UsageMeterReport['agent_time'] = null;
  if (ledger === undefined) {
    notes.push(period === now.toISOString().slice(0, 7)
      ? 'No model calls are recorded for this month.'
      : 'Model calls, tokens and agent time are kept for the current month only, so this month has none.');
  } else {
    model = { calls: 0, errors: 0, tokens: 0 };
    let ms = 0;
    let approximate = false;
    for (const cell of ledger.cells) {
      const calls = count(cell.calls);
      model.calls += calls;
      model.errors += count(cell.errors);
      model.tokens += count(cell.tokens);
      const samples = Array.isArray(cell.latencies) ? cell.latencies.map(count) : [];
      if (samples.length === 0) continue;
      const sum = samples.reduce((a, b) => a + b, 0);
      if (calls <= samples.length) ms += sum;
      else {
        approximate = true;
        ms += Math.round((sum / samples.length) * calls);
      }
    }
    if (approximate) notes.push('Agent time is approximate: some cells had more than ' + SAMPLE_CAP + ' calls, so their average latency was used.');
    agentTime = { ms, approximate };
  }
  return {
    version: USAGE_REPORT_VERSION,
    workspace: workspaceRef(options.workspaceRoot),
    period,
    generated_at: now.toISOString(),
    actions,
    tasks,
    agent_time: agentTime,
    model,
    by_agent: byAgent,
    notes,
  };
}

/** The bytes that are signed: the canonical JSON of the report (sorted keys). */
export function usageSigningInput(report: UsageMeterReport): string {
  return canonicalJson(report);
}

export function signUsageReport(report: UsageMeterReport, licenceKey: string): SignedUsageReport {
  if (typeof licenceKey !== 'string' || licenceKey.length < 8) throw new Error('A licence key is needed to sign the report.');
  return {
    report,
    signature: {
      alg: 'HMAC-SHA256',
      key_sha256: createHash('sha256').update(licenceKey).digest('hex'),
      value: createHmac('sha256', licenceKey).update(usageSigningInput(report)).digest('base64url'),
    },
  };
}

export function formatUsageReport(report: UsageMeterReport): string {
  const lines = [
    'Usage for ' + report.period + ' (workspace ' + report.workspace + ')',
    'Actions: ' + report.actions.total + ' (commands ' + report.actions.commands + ', tool calls ' + report.actions.tool_calls +
      ', approvals granted ' + report.actions.approvals_granted + ', purchases paid ' + report.actions.purchases_paid + ')',
    'Tasks: ' + report.tasks.total + ' (workflow runs ' + report.tasks.workflow_runs + ', runbook steps ' + report.tasks.runbook_steps +
      ', schedule runs ' + report.tasks.schedule_runs + ', A2A tasks ' + report.tasks.a2a_tasks + ', delegations ' + report.tasks.delegations + ')',
    'Agent time: ' + (report.agent_time === null ? 'not recorded' : Math.round(report.agent_time.ms / 1000) + ' s' + (report.agent_time.approximate ? ' (approximate)' : '')),
    'Model: ' + (report.model === null ? 'not recorded' : report.model.calls + ' calls, ' + report.model.tokens + ' tokens, ' + report.model.errors + ' errors'),
  ];
  const agents = Object.entries(report.by_agent).sort((a, b) => b[1].actions + b[1].tasks - (a[1].actions + a[1].tasks));
  if (agents.length > 0) {
    lines.push('By agent:');
    for (const [agent, counts] of agents) lines.push('  ' + agent + ': ' + counts.actions + ' actions, ' + counts.tasks + ' tasks');
  }
  for (const note of report.notes) lines.push('Note: ' + note);
  return lines.join(NL);
}
