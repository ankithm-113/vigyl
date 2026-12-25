/**
 * Workflows (Month 16, feature 52): trigger, then steps, each optionally
 * behind a condition. Files are <workspace>/.vigyl/workflows/<name>.json.
 *
 * The guide shows YAML. These are JSON so there is no YAML dependency: the
 * same fields, written as JSON (docs/WORKFLOWS.md has the guide's example
 * converted).
 *
 *   {
 *     "name": "nightly-ops",
 *     "trigger": { "cron": "0 2 * * *", "tz": "Asia/Kolkata" },
 *     "steps": [
 *       { "run": "runbook:backup-verify" },
 *       { "if": "steps.0.failed", "run": "notify.slack", "with": { "text": "Backup verify failed" } },
 *       { "run": "tool:ssl_check", "with": { "host": "example.com" } }
 *     ]
 *   }
 *
 * trigger: { cron, tz? } | { webhook: <webhook id> } | { alert: { source?, pattern } };
 * absent means manual only (/workflow run, vigyl workflow run).
 *
 * run: runbook:<id>, tool:<mcp tool>, request (with.text, a Vigyl request),
 * notify.slack (with.text), notify.app (with.text, title?, level?) or wait
 * (with.seconds, 1 to 900).
 *
 * if: steps.N.ok, steps.N.failed, steps.N.skipped or steps.N.output contains
 * "text", optionally inside ${{ }}. N is an earlier step. That is the whole
 * language: a hand-written parser that accepts exactly those forms and
 * nothing else. It is never evaluated as code (no eval, no Function).
 *
 * The rule, from the guide: a workflow can NEVER execute a destructive
 * action. Each step's risk comes from runbooks.ts's assessStep (every step of
 * a runbook) or toolGate (a tool's own annotations, the operator's
 * hitl.require_for words), and a request's text from requestRisk. A
 * destructive step makes the whole workflow invalid (validateWorkflow: it
 * cannot be saved from the editor, listed as runnable or started), and every
 * step is assessed again when it runs (runWorkflow): one that has become
 * destructive since is refused and the run stops. Read steps run directly;
 * a write step asks a person through an approval store at run time and the
 * run waits; an approval nobody answers expires and the run is marked
 * expired. A request step goes through handleCommand unattended, so the
 * daemon's own gates decide and its approval is the normal one.
 *
 * A failed step does not stop the run (later steps can test steps.N.failed);
 * a refused, denied or expired step does. Every step lands in the
 * hash-chained audit log, and the last 50 runs are kept in
 * .vigyl/workflow-runs.json.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ApprovalStore, type ApprovalDelegate, type ApprovalOwner, type PendingApproval } from './hitl';
import { logger } from './logger';
import { toolGate, type McpTool, type McpToolCall } from './mcp-guy';
import {
  RUNBOOK_ID_PATTERN,
  assessStep,
  higherRisk,
  loadRunbooks,
  runRunbook,
  type ApprovalDecision,
  type RiskContext,
  type Runbook,
  type RunbookRisk,
} from './runbooks';
import type { AuditInput } from './audit-log';
import { limitHit } from './task-limits';
import { journalFor, planResume, type DurableRun, type DurableStatus, type RunStore, type StepJournal } from './durable-runs';
import type { CommandResult } from './daemon';
import { decideDue, describeResult, isValidTimeZone, parseCron, requestRisk, type AutomationNotice } from './schedules';

const NL = String.fromCharCode(10);
const QUOTE = '"';

export const WORKFLOW_LIMITS = {
  fileBytes: 32 * 1024,
  files: 100,
  steps: 30,
  textChars: 2000,
  waitSeconds: 900,
  /** Characters of one step's output kept in the run history. */
  outputChars: 600,
  runs: 50,
  patternChars: 200,
} as const;

/** Same shape as a runbook id: it rides in a Telegram button and a file name. */
export const WORKFLOW_NAME_PATTERN = RUNBOOK_ID_PATTERN;
const TOOL_NAME_PATTERN = new RegExp('^[A-Za-z][A-Za-z0-9_.-]{0,63}$');
const DIGITS = new RegExp('^[0-9]+$');
const WEBHOOK_ID_PATTERN = new RegExp('^[A-Za-z0-9_-]{4,64}$');
const ALERT_SOURCES = ['log', 'health', 'escalation'] as const;

// ---------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------

export type WorkflowTrigger =
  | { kind: 'cron'; cron: string; tz?: string }
  | { kind: 'webhook'; webhook: string }
  | { kind: 'alert'; source?: (typeof ALERT_SOURCES)[number]; pattern: string }
  | { kind: 'manual' };

export type StepRun =
  | { kind: 'runbook'; id: string }
  | { kind: 'tool'; name: string; args: Record<string, unknown> }
  | { kind: 'request'; text: string }
  | { kind: 'notify.slack'; text: string }
  | { kind: 'notify.app'; text: string; title?: string; level: 'info' | 'warning' | 'error' }
  | { kind: 'wait'; seconds: number };

export type Condition =
  | { step: number; test: 'ok' | 'failed' | 'skipped' }
  | { step: number; test: 'contains'; text: string };

export interface WorkflowStep {
  index: number;
  /** As written, for showing. */
  run: string;
  action: StepRun;
  if?: Condition;
  ifSource?: string;
}

export interface Workflow {
  name: string;
  trigger: WorkflowTrigger;
  steps: WorkflowStep[];
  file?: string;
}

// ---------------------------------------------------------------------------
// The expression language
// ---------------------------------------------------------------------------

export type ConditionParse = { ok: true; condition: Condition } | { ok: false; error: string };

/**
 * steps.N.ok | steps.N.failed | steps.N.skipped | steps.N.output contains "x",
 * optionally wrapped in ${{ }}. Read character by character; anything else is
 * an error, never code.
 */
export function parseCondition(source: string, stepIndex: number): ConditionParse {
  let text = source.trim();
  if (text.startsWith('${{')) {
    if (!text.endsWith('}}')) return { ok: false, error: 'an expression that opens with ${{ must close with }}' };
    text = text.slice(3, text.length - 2).trim();
  }
  const fail = (why: string): ConditionParse => ({
    ok: false,
    error: why + '. Allowed: steps.N.ok, steps.N.failed, steps.N.skipped, steps.N.output contains "text"',
  });
  if (!text.startsWith('steps.')) return fail('"' + source.trim().slice(0, 60) + '" is not an expression this language has');
  let i = 'steps.'.length;
  let digits = '';
  while (i < text.length && text.charAt(i) >= '0' && text.charAt(i) <= '9') {
    digits += text.charAt(i);
    i += 1;
  }
  if (digits === '' || digits.length > 3) return fail('steps. must be followed by a step number');
  const step = Number(digits);
  if (step >= stepIndex) return fail('steps.' + step + ' is not an earlier step (this is step ' + stepIndex + ')');
  if (text.charAt(i) !== '.') return fail('a step number must be followed by .ok, .failed, .skipped or .output');
  i += 1;
  let field = '';
  while (i < text.length && text.charAt(i) >= 'a' && text.charAt(i) <= 'z') {
    field += text.charAt(i);
    i += 1;
  }
  const rest = text.slice(i);
  if (field === 'ok' || field === 'failed' || field === 'skipped') {
    if (rest.trim() !== '') return fail('unexpected "' + rest.trim().slice(0, 40) + '" after steps.' + step + '.' + field);
    return { ok: true, condition: { step, test: field } };
  }
  if (field !== 'output') return fail('"' + field + '" is not a step field');
  if (!rest.startsWith(' ')) return fail('steps.' + step + '.output must be followed by contains "text"');
  const afterSpace = rest.trimStart();
  if (!afterSpace.startsWith('contains ')) return fail('steps.' + step + '.output must be followed by contains "text"');
  const literal = afterSpace.slice('contains '.length).trim();
  if (literal.length < 2 || !literal.startsWith(QUOTE) || !literal.endsWith(QUOTE)) return fail('contains takes one "quoted" text');
  const inner = literal.slice(1, literal.length - 1);
  if (inner.includes(QUOTE)) return fail('the quoted text may not contain a quote, and nothing may follow it');
  if (inner === '' || inner.length > WORKFLOW_LIMITS.patternChars) return fail('the quoted text must be 1 to ' + WORKFLOW_LIMITS.patternChars + ' characters');
  return { ok: true, condition: { step, test: 'contains', text: inner } };
}

export type StepStatus = 'ok' | 'failed' | 'skipped' | 'waiting' | 'denied' | 'expired' | 'refused';

export interface StepResult {
  index: number;
  run: string;
  risk: RunbookRisk;
  status: StepStatus;
  output?: string;
}

/** Only ever compares a stored result: there is nothing here that could run code. */
export function evaluateCondition(condition: Condition, results: readonly StepResult[]): boolean {
  const result = results.find((entry) => entry.index === condition.step);
  if (result === undefined) return false;
  if (condition.test === 'contains') return (result.output ?? '').toLowerCase().includes(condition.text.toLowerCase());
  return result.status === condition.test;
}

// ---------------------------------------------------------------------------
// Parsing a file
// ---------------------------------------------------------------------------

export type WorkflowParse = { ok: true; workflow: Workflow } | { ok: false; errors: string[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function printable(value: unknown, limit: number, multiline = false): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > limit) return undefined;
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if ((code < 32 && !(multiline && code === 10)) || code === 127) return undefined;
  }
  return trimmed;
}

function unknownKeys(value: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

function parseTrigger(value: unknown, errors: string[]): WorkflowTrigger {
  if (value === undefined) return { kind: 'manual' };
  if (!isObject(value)) {
    errors.push('trigger must be an object: { "cron": ... }, { "webhook": ... } or { "alert": ... }');
    return { kind: 'manual' };
  }
  const keys = Object.keys(value);
  if ('cron' in value) {
    const extra = unknownKeys(value, ['cron', 'tz']);
    if (extra.length > 0) errors.push('trigger: unknown field(s) ' + extra.join(', '));
    const cron = typeof value['cron'] === 'string' ? parseCron(value['cron']) : { ok: false as const, error: 'cron must be a string' };
    if (!cron.ok) errors.push('trigger.cron: ' + cron.error);
    const tz = value['tz'];
    if (tz !== undefined && (typeof tz !== 'string' || !isValidTimeZone(tz))) errors.push('trigger.tz must be an IANA time zone such as Asia/Kolkata');
    return { kind: 'cron', cron: cron.ok ? cron.cron.source : String(value['cron']), ...(typeof tz === 'string' ? { tz } : {}) };
  }
  if ('webhook' in value) {
    if (keys.length !== 1) errors.push('trigger: a webhook trigger has only "webhook"');
    const id = value['webhook'];
    if (typeof id !== 'string' || !WEBHOOK_ID_PATTERN.test(id)) errors.push('trigger.webhook must be a webhook id (vigyl webhook list shows them)');
    return { kind: 'webhook', webhook: typeof id === 'string' ? id : '' };
  }
  if ('alert' in value) {
    if (keys.length !== 1) errors.push('trigger: an alert trigger has only "alert"');
    const alert = value['alert'];
    if (!isObject(alert)) {
      errors.push('trigger.alert must be an object: { "source": "health", "pattern": "disk" }');
      return { kind: 'manual' };
    }
    const extra = unknownKeys(alert, ['source', 'pattern']);
    if (extra.length > 0) errors.push('trigger.alert: unknown field(s) ' + extra.join(', '));
    const pattern = printable(alert['pattern'], WORKFLOW_LIMITS.patternChars);
    if (pattern === undefined || pattern.length < 3) errors.push('trigger.alert.pattern must be 3 to ' + WORKFLOW_LIMITS.patternChars + ' characters (plain text, matched case-insensitively)');
    const source = alert['source'];
    if (source !== undefined && !ALERT_SOURCES.includes(source as (typeof ALERT_SOURCES)[number])) {
      errors.push('trigger.alert.source must be one of ' + ALERT_SOURCES.join(', '));
    }
    return {
      kind: 'alert',
      pattern: pattern ?? '',
      ...(typeof source === 'string' && ALERT_SOURCES.includes(source as (typeof ALERT_SOURCES)[number]) ? { source: source as (typeof ALERT_SOURCES)[number] } : {}),
    };
  }
  errors.push('trigger must have one of: cron, webhook, alert');
  return { kind: 'manual' };
}

function parseRun(index: number, run: unknown, withValue: unknown, errors: string[]): StepRun | undefined {
  const where = 'steps[' + index + ']';
  if (typeof run !== 'string' || run.trim() === '') {
    errors.push(where + '.run must be a string: runbook:<id>, tool:<name>, request, notify.slack, notify.app or wait');
    return undefined;
  }
  if (withValue !== undefined && !isObject(withValue)) {
    errors.push(where + '.with must be an object');
    return undefined;
  }
  const params = (withValue ?? {}) as Record<string, unknown>;
  const allow = (keys: readonly string[]): boolean => {
    const extra = unknownKeys(params, keys);
    if (extra.length > 0) errors.push(where + '.with: unknown field(s) ' + extra.join(', ') + ' for ' + run);
    return extra.length === 0;
  };
  if (run.startsWith('runbook:')) {
    const id = run.slice('runbook:'.length);
    if (!RUNBOOK_ID_PATTERN.test(id)) errors.push(where + ': "' + id + '" is not a runbook id');
    allow([]);
    return { kind: 'runbook', id };
  }
  if (run.startsWith('tool:')) {
    const name = run.slice('tool:'.length);
    if (!TOOL_NAME_PATTERN.test(name)) errors.push(where + ': "' + name + '" is not a tool name');
    return { kind: 'tool', name, args: params };
  }
  if (run === 'request') {
    allow(['text']);
    const text = printable(params['text'], WORKFLOW_LIMITS.textChars);
    if (text === undefined) errors.push(where + ': request needs with.text, 1 to ' + WORKFLOW_LIMITS.textChars + ' characters on one line');
    return { kind: 'request', text: text ?? '' };
  }
  if (run === 'notify.slack') {
    allow(['text']);
    const text = printable(params['text'], WORKFLOW_LIMITS.textChars, true);
    if (text === undefined) errors.push(where + ': notify.slack needs with.text');
    return { kind: 'notify.slack', text: text ?? '' };
  }
  if (run === 'notify.app') {
    allow(['text', 'title', 'level']);
    const text = printable(params['text'], WORKFLOW_LIMITS.textChars, true);
    if (text === undefined) errors.push(where + ': notify.app needs with.text');
    const title = params['title'] === undefined ? undefined : printable(params['title'], 60);
    if (params['title'] !== undefined && title === undefined) errors.push(where + ': notify.app with.title is 1 to 60 characters');
    const level = params['level'] ?? 'info';
    if (level !== 'info' && level !== 'warning' && level !== 'error') errors.push(where + ': notify.app with.level is info, warning or error');
    return {
      kind: 'notify.app',
      text: text ?? '',
      ...(title === undefined ? {} : { title }),
      level: level === 'warning' || level === 'error' ? level : 'info',
    };
  }
  if (run === 'wait') {
    allow(['seconds']);
    const seconds = params['seconds'];
    if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > WORKFLOW_LIMITS.waitSeconds) {
      errors.push(where + ': wait needs with.seconds, a whole number from 1 to ' + WORKFLOW_LIMITS.waitSeconds);
    }
    return { kind: 'wait', seconds: typeof seconds === 'number' ? seconds : 0 };
  }
  errors.push(where + ': unknown run "' + run.slice(0, 60) + '". Use runbook:<id>, tool:<name>, request, notify.slack, notify.app or wait');
  return undefined;
}

/** Shape only: no files, no tools. validateWorkflow adds the risk check. */
export function parseWorkflow(raw: unknown, file?: string): WorkflowParse {
  const errors: string[] = [];
  if (!isObject(raw)) return { ok: false, errors: ['a workflow is a JSON object with name, trigger and steps'] };
  const extra = unknownKeys(raw, ['name', 'trigger', 'steps', 'description']);
  if (extra.length > 0) errors.push('unknown field(s): ' + extra.join(', '));
  const name = raw['name'];
  if (typeof name !== 'string' || !WORKFLOW_NAME_PATTERN.test(name)) {
    errors.push('name must be a-z, 0-9 and -, starting with a letter or digit, up to 48 characters');
  } else if (file !== undefined && path.basename(file) !== name + '.json') {
    errors.push('the file for workflow "' + name + '" must be called ' + name + '.json');
  }
  if (raw['description'] !== undefined && printable(raw['description'], 300) === undefined) errors.push('description is 1 to 300 characters on one line');
  const trigger = parseTrigger(raw['trigger'], errors);
  const stepsValue = raw['steps'];
  const steps: WorkflowStep[] = [];
  if (!Array.isArray(stepsValue) || stepsValue.length === 0) {
    errors.push('steps must be a non-empty list');
  } else if (stepsValue.length > WORKFLOW_LIMITS.steps) {
    errors.push('at most ' + WORKFLOW_LIMITS.steps + ' steps');
  } else {
    stepsValue.forEach((value, index) => {
      if (!isObject(value)) {
        errors.push('steps[' + index + '] must be an object with "run"');
        return;
      }
      const extraKeys = unknownKeys(value, ['run', 'with', 'if', 'name']);
      if (extraKeys.length > 0) errors.push('steps[' + index + ']: unknown field(s) ' + extraKeys.join(', '));
      const action = parseRun(index, value['run'], value['with'], errors);
      let condition: Condition | undefined;
      const ifSource = value['if'];
      if (ifSource !== undefined) {
        if (typeof ifSource !== 'string') {
          errors.push('steps[' + index + '].if must be a string');
        } else {
          const parsed = parseCondition(ifSource, index);
          if (parsed.ok) condition = parsed.condition;
          else errors.push('steps[' + index + '].if: ' + parsed.error);
        }
      }
      if (action !== undefined) {
        steps.push({
          index,
          run: String(value['run']),
          action,
          ...(condition === undefined ? {} : { if: condition, ifSource: String(ifSource) }),
        });
      }
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, workflow: { name: name as string, trigger, steps, ...(file === undefined ? {} : { file }) } };
}

// ---------------------------------------------------------------------------
// Risk
// ---------------------------------------------------------------------------

export interface WorkflowRiskContext extends RiskContext {
  /** The runbook a step names, read fresh. */
  loadRunbook(id: string): Runbook | undefined;
}

export interface StepPlan {
  index: number;
  run: string;
  risk: RunbookRisk;
  verdict: 'runs directly' | 'asks a person first' | 'daemon decides when it runs' | 'refused';
  reasons: string[];
  warnings: string[];
}

/** Name words that mark a tool destructive when it is not connected to say for itself. */
const DESTRUCTIVE_NAME_PARTS = ['delete', 'destroy', 'drop', 'remove', 'terminate', 'purge', 'wipe', 'truncate', 'kill', 'erase'];

/** The system's view of one step. Destructive is never allowed. */
export function assessWorkflowStep(step: WorkflowStep, context: WorkflowRiskContext): StepPlan {
  const reasons: string[] = [];
  const warnings: string[] = [];
  let risk: RunbookRisk = 'read';
  let verdict: StepPlan['verdict'] = 'runs directly';
  const action = step.action;
  if (action.kind === 'runbook') {
    const runbook = context.loadRunbook(action.id);
    if (runbook === undefined) {
      return { index: step.index, run: step.run, risk: 'write', verdict: 'refused', reasons: ['no valid runbook "' + action.id + '" (vigyl runbook list)'], warnings };
    }
    for (const runbookStep of runbook.steps) {
      const assessment = assessStep(runbookStep, context);
      if (assessment.blocked !== undefined) {
        return { index: step.index, run: step.run, risk: 'destructive', verdict: 'refused', reasons: ['runbook step ' + runbookStep.n + ' is refused by the blocklist: ' + assessment.blocked], warnings };
      }
      if (assessment.risk === 'destructive') reasons.push('runbook step ' + runbookStep.n + ' is destructive (' + runbookStep.text + ')');
      if (assessment.unavailable !== undefined) warnings.push('runbook step ' + runbookStep.n + ': ' + assessment.unavailable);
      risk = higherRisk(risk, assessment.risk);
    }
    if (risk === 'write') reasons.push('the runbook has write steps');
  } else if (action.kind === 'tool') {
    const tool = context.findTool(action.name);
    const call: McpToolCall = { tool: action.name, serverId: tool?.serverId ?? '', args: action.args, description: 'workflow step ' + step.index };
    const gate = toolGate(tool, call, context.triggers);
    if (tool === undefined) {
      const lower = action.name.toLowerCase();
      const part = DESTRUCTIVE_NAME_PARTS.find((word) => lower.includes(word));
      if (part !== undefined) {
        risk = 'destructive';
        reasons.push('"' + action.name + '" is not connected here and its name says ' + part);
      } else {
        risk = 'write';
        warnings.push('"' + action.name + '" is not a connected MCP tool here; it is checked again when it runs');
      }
    } else if (tool.destructive) {
      risk = 'destructive';
      reasons.push('the tool declares itself destructive');
    } else if (gate.needsApproval) {
      risk = 'write';
      reasons.push(...gate.reasons);
    }
  } else if (action.kind === 'request') {
    if (action.text.startsWith('/')) {
      return { index: step.index, run: step.run, risk: 'write', verdict: 'refused', reasons: ['a request step is a plain request, not a slash command'], warnings };
    }
    const assessed = requestRisk(action.text, { security: context.security });
    if (assessed.risk === 'destructive') {
      risk = 'destructive';
      reasons.push(...assessed.reasons);
    } else {
      return {
        index: step.index,
        run: step.run,
        risk: 'write',
        verdict: 'daemon decides when it runs',
        reasons: ['a Vigyl request: read-only commands run directly, anything else asks a person, destructive is refused'],
        warnings,
      };
    }
  }
  // notify.* and wait change nothing on this machine: read.
  if (risk === 'destructive') verdict = 'refused';
  else if (risk === 'write') verdict = 'asks a person first';
  return { index: step.index, run: step.run, risk, verdict, reasons, warnings };
}

export type WorkflowValidation =
  | { ok: true; workflow: Workflow; plan: StepPlan[] }
  | { ok: false; errors: string[]; plan: StepPlan[]; workflow?: Workflow };

/** Shape, then every step's risk. Any destructive or refused step makes the whole workflow invalid. */
export function validateWorkflow(raw: unknown, context: WorkflowRiskContext, file?: string): WorkflowValidation {
  const parsed = parseWorkflow(raw, file);
  if (!parsed.ok) return { ok: false, errors: parsed.errors, plan: [] };
  const plan = parsed.workflow.steps.map((step) => assessWorkflowStep(step, context));
  const errors: string[] = [];
  for (const entry of plan) {
    if (entry.risk === 'destructive') {
      errors.push('steps[' + entry.index + '] (' + entry.run + ') is destructive: workflows can never run destructive actions (' + entry.reasons.join('; ') + ')');
    } else if (entry.verdict === 'refused') {
      errors.push('steps[' + entry.index + '] (' + entry.run + '): ' + entry.reasons.join('; '));
    }
  }
  if (errors.length > 0) return { ok: false, errors, plan, workflow: parsed.workflow };
  return { ok: true, workflow: parsed.workflow, plan };
}

/** JSON text to a validation, with a JSON error as a validation error. */
export function validateWorkflowSource(source: string, context: WorkflowRiskContext, file?: string): WorkflowValidation {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (err) {
    return { ok: false, errors: ['not valid JSON: ' + (err instanceof Error ? err.message : String(err))], plan: [] };
  }
  return validateWorkflow(raw, context, file);
}

function describeTrigger(trigger: WorkflowTrigger): string {
  switch (trigger.kind) {
    case 'cron':
      return 'cron ' + trigger.cron + (trigger.tz === undefined ? '' : ' ' + trigger.tz);
    case 'webhook':
      return 'webhook ' + trigger.webhook;
    case 'alert':
      return 'alert ' + (trigger.source ?? 'any') + ' "' + trigger.pattern + '"';
    case 'manual':
      return 'manual';
  }
}

/** The dry run: what each step would be treated as. Runs nothing. */
export function formatPlan(validation: WorkflowValidation): string {
  const lines: string[] = [];
  const workflow = validation.workflow;
  lines.push(workflow === undefined ? 'Invalid workflow.' : 'Dry run of ' + workflow.name + ' (trigger: ' + describeTrigger(workflow.trigger) + '): nothing is run.');
  for (const entry of validation.plan) {
    const step = workflow?.steps.find((candidate) => candidate.index === entry.index);
    lines.push(entry.index + '. ' + entry.run + (step?.ifSource === undefined ? '' : ' if ' + step.ifSource));
    lines.push('   risk: ' + entry.risk + ' -> ' + entry.verdict);
    for (const reason of entry.reasons) lines.push('   - ' + reason);
    for (const warning of entry.warnings) lines.push('   ! ' + warning);
  }
  if (!validation.ok) for (const error of validation.errors) lines.push('ERROR: ' + error);
  return lines.join(NL);
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export function workflowsDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', 'workflows');
}

function ownershipProblem(stat: fs.Stats, what: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && stat.uid !== uid) return what + ' is not owned by this user';
  if ((stat.mode & 0o022) !== 0) return what + ' is writable by group or others (chmod 600)';
  return undefined;
}

export interface WorkflowFile {
  name: string;
  file: string;
  source: string;
  validation: WorkflowValidation;
}

export interface LoadedWorkflows {
  files: WorkflowFile[];
  skipped: Array<{ file: string; reason: string }>;
}

/** Every workflow file, each with its validation. Never follows a symlink. */
export function loadWorkflows(workspaceRoot: string, context: WorkflowRiskContext): LoadedWorkflows {
  const dir = workflowsDir(workspaceRoot);
  const result: LoadedWorkflows = { files: [], skipped: [] };
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return result;
  }
  const dirProblem = !dirStat.isDirectory() ? 'the workflows path is not a directory' : ownershipProblem(dirStat, 'the workflows directory');
  if (dirProblem !== undefined) {
    result.skipped.push({ file: dir, reason: dirProblem });
    return result;
  }
  const entries = fs.readdirSync(dir).filter((entry) => entry.endsWith('.json')).sort();
  for (const entry of entries.slice(0, WORKFLOW_LIMITS.files)) {
    const file = path.join(dir, entry);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      result.skipped.push({ file, reason: 'not a regular file' });
      continue;
    }
    if (stat.size > WORKFLOW_LIMITS.fileBytes) {
      result.skipped.push({ file, reason: 'larger than ' + WORKFLOW_LIMITS.fileBytes + ' bytes' });
      continue;
    }
    const problem = ownershipProblem(stat, 'the file');
    if (problem !== undefined) {
      result.skipped.push({ file, reason: problem });
      continue;
    }
    const source = fs.readFileSync(file, 'utf-8');
    result.files.push({ name: entry.slice(0, entry.length - '.json'.length), file, source, validation: validateWorkflowSource(source, context, file) });
  }
  return result;
}

/** The workflow named `name`, validated. */
export function findWorkflow(workspaceRoot: string, name: string, context: WorkflowRiskContext): WorkflowFile | undefined {
  if (!WORKFLOW_NAME_PATTERN.test(name)) return undefined;
  return loadWorkflows(workspaceRoot, context).files.find((entry) => entry.name === name);
}

export type SaveWorkflowResult = { ok: true; file: string; validation: WorkflowValidation } | { ok: false; errors: string[]; validation?: WorkflowValidation };

/** Write <name>.json (0600) only when it validates. The editor's Save. */
export function saveWorkflow(workspaceRoot: string, name: string, source: string, context: WorkflowRiskContext): SaveWorkflowResult {
  if (!WORKFLOW_NAME_PATTERN.test(name)) return { ok: false, errors: ['name must be a-z, 0-9 and -, up to 48 characters'] };
  if (Buffer.byteLength(source, 'utf-8') > WORKFLOW_LIMITS.fileBytes) return { ok: false, errors: ['larger than ' + WORKFLOW_LIMITS.fileBytes + ' bytes'] };
  const dir = workflowsDir(workspaceRoot);
  const file = path.join(dir, name + '.json');
  const validation = validateWorkflowSource(source, context, file);
  if (!validation.ok) return { ok: false, errors: validation.errors, validation };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const existing = fs.lstatSync(file);
    if (!existing.isFile()) return { ok: false, errors: [name + '.json exists and is not a regular file'] };
  } catch {
    // new file
  }
  const temp = file + '.' + randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(temp, source.endsWith(NL) ? source : source + NL, { mode: 0o600 });
  try {
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  return { ok: true, file, validation };
}

// ---------------------------------------------------------------------------
// Run history
// ---------------------------------------------------------------------------

export type RunStatus = 'running' | 'ok' | 'failed' | 'refused' | 'denied' | 'waiting' | 'expired' | 'interrupted';

export interface WorkflowRunRecord {
  runId: string;
  workflow: string;
  trigger: string;
  owner?: string;
  startedAt: number;
  finishedAt?: number;
  status: RunStatus;
  steps: StepResult[];
  /** While waiting. */
  approvalId?: string;
  expiresAt?: number;
  /** Part 3 feature 157: its record in .vigyl/runs. */
  durableId?: string;
}

export const WORKFLOW_RUNS_FILE = 'workflow-runs.json';

interface RunsFile {
  version: 1;
  runs: WorkflowRunRecord[];
  /** Per workflow: the last cron tick (run or skipped). */
  cron: Record<string, number>;
}

export function runsPath(stateDir: string): string {
  return path.join(stateDir, WORKFLOW_RUNS_FILE);
}

export function readRuns(stateDir: string): RunsFile {
  const empty: RunsFile = { version: 1, runs: [], cron: {} };
  try {
    const stat = fs.lstatSync(runsPath(stateDir));
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return empty;
    const raw = JSON.parse(fs.readFileSync(runsPath(stateDir), 'utf-8')) as unknown;
    if (!isObject(raw) || !Array.isArray(raw['runs'])) return empty;
    const cron = isObject(raw['cron']) ? (raw['cron'] as Record<string, unknown>) : {};
    const cronOut: Record<string, number> = {};
    for (const [key, value] of Object.entries(cron)) if (typeof value === 'number' && WORKFLOW_NAME_PATTERN.test(key)) cronOut[key] = value;
    const runs = (raw['runs'] as unknown[]).filter((entry): entry is WorkflowRunRecord => isObject(entry) && typeof entry['runId'] === 'string' && Array.isArray(entry['steps']));
    return { version: 1, runs: runs.slice(-WORKFLOW_LIMITS.runs), cron: cronOut };
  } catch {
    return empty;
  }
}

export function writeRuns(stateDir: string, runs: RunsFile): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = runsPath(stateDir);
  const temp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  const body = { version: 1, runs: runs.runs.slice(-WORKFLOW_LIMITS.runs), cron: runs.cron };
  fs.writeFileSync(temp, JSON.stringify(body, null, 2) + NL, { mode: 0o600 });
  try {
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export type RequestOutcome =
  | { status: 'ok' | 'failed' | 'refused'; output: string }
  | { status: 'pending'; approvalId: string; expiresAt: number; description: string };

export interface WorkflowApprovalRequest {
  workflow: Workflow;
  step: WorkflowStep;
  plan: StepPlan;
  results: readonly StepResult[];
}

export interface WorkflowRunDeps extends WorkflowRiskContext {
  runShell(command: string): Promise<{ exitCode: number; output: string }>;
  callTool(call: McpToolCall): Promise<{ isError: boolean; text: string }>;
  /** A request step, through handleCommand unattended. Absent (the CLI): request steps cannot run here. */
  runRequest?(text: string): Promise<RequestOutcome>;
  notifySlack(text: string): Promise<boolean>;
  notifyApp(title: string, text: string, level: 'info' | 'warning' | 'error'): void;
  /** Ask for one write step. 'pending' pauses the run until it is answered. */
  requestApproval(request: WorkflowApprovalRequest): Promise<ApprovalDecision>;
  audit(input: AuditInput): void;
  actor: string;
  runId: string;
  sleep(ms: number): Promise<void>;
  onProgress?(line: string): void;
  /** Part 3 feature 157: per-step state for .vigyl/runs (durable-runs.ts). */
  journal?: StepJournal;
}

export interface WorkflowRunOptions {
  startAt?: number;
  /** The one step a claimed approval was for. */
  approvedIndex?: number;
  results?: readonly StepResult[];
}

export interface WorkflowRunResult {
  status: Exclude<RunStatus, 'running' | 'expired' | 'interrupted'>;
  results: StepResult[];
  /** Where it stopped, when waiting or stopped early. */
  index?: number;
  /** A request step's approval lives in the daemon's own stores. */
  external?: { approvalId: string; expiresAt: number; description: string };
}

function cut(text: string, max: number = WORKFLOW_LIMITS.outputChars): string {
  const clean = text.trim();
  return clean.length <= max ? clean : '...' + clean.slice(clean.length - max);
}

function stepAudit(deps: WorkflowRunDeps, workflow: Workflow, step: WorkflowStep, risk: RunbookRisk, status: StepStatus, extra: Record<string, unknown> = {}): void {
  const outcome = status === 'ok' || status === 'skipped' ? 'success' : status === 'failed' ? 'failure' : status === 'waiting' ? 'pending' : 'denied';
  try {
    deps.audit({
      type: 'workflow_step',
      actor: deps.actor,
      target: workflow.name + '#' + step.index,
      outcome,
      detail: { workflow: workflow.name, run: deps.runId, step: step.index, action: step.run.slice(0, 100), risk, status, ...extra },
    });
  } catch {
    // never let a failing audit change the run
  }
}

/**
 * Walk the steps. read steps run directly; a write step asks first; a
 * request step goes to the daemon. Every step is re-assessed here, and a
 * destructive one is refused even if it was not when the workflow was saved.
 */
export async function runWorkflow(workflow: Workflow, deps: WorkflowRunDeps, options: WorkflowRunOptions = {}): Promise<WorkflowRunResult> {
  const results: StepResult[] = [...(options.results ?? [])];
  for (let index = Math.max(0, options.startAt ?? 0); index < workflow.steps.length; index += 1) {
    const step = workflow.steps[index] as WorkflowStep;
    const plan = assessWorkflowStep(step, deps);
    const base = { index: step.index, run: step.run, risk: plan.risk };
    // Part 3 feature 160: a run out of budget or time runs no further step.
    const hit = limitHit();
    if (hit !== undefined) {
      results.push({ ...base, status: 'refused', output: hit.message });
      deps.journal?.finished(index, 'denied', hit.message, results);
      return { status: 'refused', results, index };
    }
    if (step.if !== undefined && !evaluateCondition(step.if, results)) {
      results.push({ ...base, status: 'skipped' });
      deps.journal?.finished(index, 'skipped', undefined, results);
      stepAudit(deps, workflow, step, plan.risk, 'skipped');
      continue;
    }
    deps.onProgress?.('Step ' + step.index + ' [' + plan.risk + '] ' + step.run);
    if (plan.risk === 'destructive' || plan.verdict === 'refused') {
      results.push({ ...base, status: 'refused', output: plan.reasons.join('; ') });
      deps.journal?.finished(index, 'denied', plan.reasons.join('; '), results);
      stepAudit(deps, workflow, step, plan.risk, 'refused', { reasons: plan.reasons.slice(0, 5) });
      return { status: 'refused', results, index };
    }

    const action = step.action;
    if (action.kind === 'request') {
      if (deps.runRequest === undefined) {
        results.push({ ...base, status: 'refused', output: 'request steps run only in the daemon (/workflow run in Telegram)' });
        stepAudit(deps, workflow, step, plan.risk, 'refused');
        return { status: 'refused', results, index };
      }
      let outcome: RequestOutcome;
      deps.journal?.started(index);
      try {
        outcome = await deps.runRequest(action.text);
      } catch (err) {
        outcome = { status: 'failed', output: err instanceof Error ? err.message : String(err) };
      }
      if (outcome.status === 'pending') {
        deps.journal?.waiting(index, results);
        results.push({ ...base, status: 'waiting', output: outcome.description });
        stepAudit(deps, workflow, step, plan.risk, 'waiting');
        return { status: 'waiting', results, index, external: { approvalId: outcome.approvalId, expiresAt: outcome.expiresAt, description: outcome.description } };
      }
      results.push({ ...base, status: outcome.status, output: cut(outcome.output) });
      deps.journal?.finished(index, outcome.status === 'ok' ? 'done' : outcome.status === 'refused' ? 'denied' : 'failed', cut(outcome.output), results);
      stepAudit(deps, workflow, step, plan.risk, outcome.status);
      if (outcome.status === 'refused') return { status: 'refused', results, index };
      continue;
    }

    let approved = false;
    if (plan.risk === 'write') {
      if (options.approvedIndex === index) {
        approved = true;
        deps.journal?.approved(index);
      } else {
        let decision: ApprovalDecision;
        try {
          decision = await deps.requestApproval({ workflow, step, plan, results });
        } catch {
          decision = 'unavailable';
        }
        if (decision === 'pending') {
          deps.journal?.waiting(index, results);
          results.push({ ...base, status: 'waiting' });
          stepAudit(deps, workflow, step, plan.risk, 'waiting', { reasons: plan.reasons.slice(0, 5) });
          return { status: 'waiting', results, index };
        }
        if (decision !== 'approved') {
          results.push({ ...base, status: 'denied', output: decision === 'denied' ? 'denied' : 'nobody could approve it' });
          deps.journal?.finished(index, 'denied', decision, results);
          stepAudit(deps, workflow, step, plan.risk, 'denied');
          return { status: 'denied', results, index };
        }
        approved = true;
        deps.journal?.approved(index);
      }
    }

    deps.journal?.started(index);
    let ok = false;
    let output = '';
    try {
      if (action.kind === 'runbook') {
        const runbook = deps.loadRunbook(action.id);
        if (runbook === undefined) throw new Error('runbook ' + action.id + ' is gone');
        const run = await runRunbook(runbook, {
          findTool: (name: string): McpTool | undefined => deps.findTool(name),
          triggers: deps.triggers,
          security: deps.security,
          runShell: (command) => deps.runShell(command),
          callTool: (call) => deps.callTool(call),
          audit: (input) => deps.audit(input),
          actor: deps.actor,
          // The workflow step's one approval covers the runbook's write steps; nothing covers a destructive one.
          requestApproval: async (request) => (request.assessment.risk === 'destructive' ? 'denied' : approved ? 'approved' : 'unavailable'),
        });
        ok = run.status === 'done';
        output = run.steps.map((entry) => entry.n + ' ' + entry.status + (entry.output === undefined ? '' : ': ' + entry.output)).join(NL);
      } else if (action.kind === 'tool') {
        const tool = deps.findTool(action.name);
        if (tool === undefined) throw new Error('"' + action.name + '" is not a connected MCP tool');
        const result = await deps.callTool({ tool: action.name, serverId: tool.serverId, args: action.args, description: 'Workflow ' + workflow.name + ', step ' + step.index });
        ok = !result.isError;
        output = result.text;
      } else if (action.kind === 'notify.slack') {
        ok = await deps.notifySlack('Workflow ' + workflow.name + ': ' + action.text);
        output = ok ? 'sent' : 'Slack is not connected';
      } else if (action.kind === 'notify.app') {
        deps.notifyApp('Workflow ' + workflow.name + ': ' + (action.title ?? 'notice'), action.text, action.level);
        ok = true;
        output = 'sent';
      } else {
        await deps.sleep(action.seconds * 1000);
        ok = true;
        output = 'waited ' + action.seconds + ' s';
      }
    } catch (err) {
      ok = false;
      output = (err instanceof Error ? err.message : String(err)).split(NL)[0] ?? 'failed';
    }
    const status: StepStatus = ok ? 'ok' : 'failed';
    results.push({ ...base, status, output: cut(output) });
    deps.journal?.finished(index, ok ? 'done' : 'failed', cut(output), results);
    stepAudit(deps, workflow, step, plan.risk, status, approved ? { approved: true } : {});
  }
  return { status: results.some((entry) => entry.status === 'failed') ? 'failed' : 'ok', results };
}

export function formatRun(record: WorkflowRunRecord): string {
  const lines = ['Workflow ' + record.workflow + ' run ' + record.runId + ' (' + record.trigger + '): ' + record.status];
  for (const step of record.steps) lines.push(step.index + '. ' + step.run + ': ' + step.status + (step.output === undefined ? '' : ' ' + cut(step.output, 200)));
  return lines.join(NL);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export type WorkflowCommand =
  | { action: 'usage'; message: string }
  | { action: 'list' }
  | { action: 'run'; name: string; dryRun: boolean };

export const WORKFLOW_USAGE = 'Usage: /workflow run <name> [--dry-run], or /workflow list';

export function parseWorkflowCommand(text: string): WorkflowCommand | undefined {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (lower === '/workflows') return { action: 'list' };
  if (lower !== '/workflow' && !lower.startsWith('/workflow ')) return undefined;
  const words = trimmed.slice('/workflow'.length).trim().split(' ').filter((word) => word !== '');
  if (words.length === 1 && words[0] === 'list') return { action: 'list' };
  if (words[0] === 'run' && (words.length === 2 || (words.length === 3 && words[2] === '--dry-run'))) {
    const name = words[1] ?? '';
    if (!WORKFLOW_NAME_PATTERN.test(name)) return { action: 'usage', message: '"' + name.slice(0, 48) + '" is not a workflow name. ' + WORKFLOW_USAGE };
    return { action: 'run', name, dryRun: words.length === 3 };
  }
  return { action: 'usage', message: WORKFLOW_USAGE };
}

// ---------------------------------------------------------------------------
// The daemon's service
// ---------------------------------------------------------------------------

export interface WorkflowApprovalSubject {
  runId: string;
  workflow: Workflow;
  index: number;
  results: StepResult[];
  owner?: ApprovalOwner;
}

export interface WorkflowServiceOptions {
  workspaceRoot: string;
  stateDir: string;
  timeoutSeconds: number;
  /** findTool, hitl.require_for and the security layer, read fresh each time. */
  riskContext(): RiskContext;
  callTool(call: McpToolCall): Promise<{ isError: boolean; text: string }>;
  runShell(command: string): Promise<{ exitCode: number; output: string }>;
  /** daemon.handleCommand with unattended: true. */
  runRequest(text: string, owner: ApprovalOwner, delegates: readonly ApprovalDelegate[]): Promise<CommandResult>;
  deny(approvalId: string, owner: ApprovalOwner): void;
  /** Who may answer a triggered run's approvals (the owner's private chats). */
  approvers(): readonly ApprovalDelegate[];
  notify(notice: AutomationNotice): void;
  notifySlack(text: string): Promise<boolean>;
  notifyApp(title: string, text: string, level: 'info' | 'warning' | 'error'): void;
  audit(input: AuditInput): void;
  defaultTz: string;
  graceMs: number;
  alertCooldownMs: number;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  /** Part 3 feature 157: durable per-step state; absent, runs are not resumable after a restart. */
  runStore?: RunStore;
  /** Part 3 feature 160: run each drive as a task with its limits. */
  runTask?<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

export interface WorkflowHandleContext {
  owner?: ApprovalOwner;
  delegates?: readonly ApprovalDelegate[];
  charge?: () => void;
}

export interface StartedRun {
  runId: string;
  /** Settles when the run finishes or pauses; never rejects. */
  settled: Promise<WorkflowRunRecord>;
}

interface ExternalWait {
  runId: string;
  workflow: Workflow;
  index: number;
  results: StepResult[];
  owner?: ApprovalOwner;
}

export class WorkflowService {
  readonly approvals: ApprovalStore<WorkflowApprovalSubject>;
  private readonly external = new Map<string, ExternalWait>();
  private readonly lastAlertRun = new Map<string, number>();
  private ticking = false;

  constructor(private readonly options: WorkflowServiceOptions) {
    this.approvals = new ApprovalStore<WorkflowApprovalSubject>(
      options.timeoutSeconds,
      (subject) => 'workflow ' + subject.workflow.name + ' step ' + subject.index,
    );
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  riskContext(): WorkflowRiskContext {
    const base = this.options.riskContext();
    return {
      ...base,
      loadRunbook: (id) => loadRunbooks(this.options.workspaceRoot).runbooks.get(id),
    };
  }

  load(): LoadedWorkflows {
    return loadWorkflows(this.options.workspaceRoot, this.riskContext());
  }

  runs(): WorkflowRunRecord[] {
    return readRuns(this.options.stateDir).runs;
  }

  /** On start: a run left waiting or running by a previous process lost its approval with it. */
  init(): void {
    const file = readRuns(this.options.stateDir);
    let changed = false;
    for (const run of file.runs) {
      if (run.status === 'waiting' || run.status === 'running') {
        run.status = run.status === 'waiting' ? 'expired' : 'interrupted';
        run.finishedAt = this.now();
        delete run.approvalId;
        delete run.expiresAt;
        changed = true;
      }
    }
    if (changed) this.save(file);
  }

  /** "/workflow ..." from any channel. */
  async handle(command: WorkflowCommand, context: WorkflowHandleContext): Promise<CommandResult> {
    if (command.action === 'usage') return { status: 'rejected', reason: command.message };
    if (command.action === 'list') {
      const loaded = this.load();
      const lines = loaded.files.map((entry) =>
        entry.name + ': ' + (entry.validation.ok ? entry.validation.workflow.steps.length + ' steps, trigger ' + describeTrigger(entry.validation.workflow.trigger) : 'INVALID: ' + entry.validation.errors.join('; ')),
      );
      for (const skipped of loaded.skipped) lines.push('skipped ' + skipped.file + ': ' + skipped.reason);
      if (lines.length === 0) lines.push('No workflows yet. Put them in ' + workflowsDir(this.options.workspaceRoot) + ' (docs/WORKFLOWS.md), or use the dashboard editor.');
      return { status: 'tool_result', tool: 'workflow', description: 'Workflows', text: lines.join(NL), isError: false };
    }
    const found = findWorkflow(this.options.workspaceRoot, command.name, this.riskContext());
    if (found === undefined) return { status: 'rejected', reason: 'No workflow "' + command.name + '". /workflow list shows them.' };
    if (command.dryRun) {
      return { status: 'tool_result', tool: 'workflow', description: 'Dry run: ' + command.name, text: formatPlan(found.validation), isError: !found.validation.ok };
    }
    if (!found.validation.ok) return { status: 'rejected', reason: 'Workflow ' + command.name + ' is invalid, so it does not run: ' + found.validation.errors.join('; ') };
    const owner = context.owner;
    // A webhook may start only the workflow whose trigger names it.
    if (typeof owner === 'string' && owner.startsWith('webhook:')) {
      const trigger = found.validation.workflow.trigger;
      if (trigger.kind !== 'webhook' || 'webhook:' + trigger.webhook !== owner) {
        return { status: 'rejected', reason: 'This webhook is not the trigger of workflow ' + command.name + '.' };
      }
    }
    context.charge?.();
    // Webhook and API callers cannot approve: their runs' approvals go to the approver chats like a triggered run.
    const personal = owner !== undefined && !(typeof owner === 'string' && (owner.startsWith('webhook:') || owner.startsWith('api:')));
    const started = this.start(found.validation.workflow, 'manual by ' + (owner === undefined ? 'local' : String(owner)), personal ? owner : undefined);
    return {
      status: 'tool_result',
      tool: 'workflow',
      description: 'Workflow ' + command.name + ' started',
      text: 'Run ' + started.runId + ' started. Read steps run directly; a write step asks first; results arrive as a notice.' + NL + formatPlan(found.validation),
      isError: false,
    };
  }

  /** Start a run in the background. */
  start(workflow: Workflow, trigger: string, owner?: ApprovalOwner): StartedRun {
    const runId = 'r-' + randomBytes(4).toString('hex');
    const record: WorkflowRunRecord = {
      runId,
      workflow: workflow.name,
      trigger,
      ...(owner === undefined ? {} : { owner: String(owner) }),
      startedAt: this.now(),
      status: 'running',
      steps: [],
    };
    const durable = this.durableStart(workflow, owner);
    if (durable !== undefined) record.durableId = durable;
    this.upsert(record);
    try {
      this.options.audit({ type: 'workflow_run', actor: owner === undefined ? 'system' : String(owner), target: workflow.name, outcome: 'pending', detail: { run: runId, trigger } });
    } catch {
      // ignore
    }
    const settled = this.drive(workflow, record, owner, {});
    return { runId, settled };
  }

  /** Record a new run in .vigyl/runs; undefined when there is no store or it cannot be written. */
  private durableStart(workflow: Workflow, owner: ApprovalOwner | undefined): string | undefined {
    const store = this.options.runStore;
    if (store === undefined) return undefined;
    try {
      const context = this.riskContext();
      return store.create({
        kind: 'workflow',
        name: workflow.name,
        owner,
        steps: workflow.steps.map((step) => ({ name: step.run, risk: assessWorkflowStep(step, context).risk })),
        definition: workflow,
      }).id;
    } catch (err) {
      logger.warn('Could not record a durable workflow run', { reason: err instanceof Error ? err.message : String(err) });
      return undefined;
    }
  }

  private durableEnd(record: WorkflowRunRecord, status: DurableStatus): void {
    if (this.options.runStore === undefined || record.durableId === undefined) return;
    try {
      this.options.runStore.update(record.durableId, (run) => {
        run.status = status;
      });
    } catch {
      // the run's outcome stands either way
    }
  }

  /**
   * Part 3 feature 157: continue an interrupted durable run, at the step
   * planResume picks, with nothing pre-approved: a write step asks again.
   */
  resumeDurable(run: DurableRun, owner: ApprovalOwner | undefined): CommandResult {
    const workflow = run.definition as Workflow;
    if (workflow === null || typeof workflow !== 'object' || !Array.isArray(workflow.steps)) {
      return { status: 'rejected', reason: 'Run ' + run.id + ' has no workflow definition to resume.' };
    }
    const plan = planResume(run);
    const record: WorkflowRunRecord = {
      runId: 'r-' + randomBytes(4).toString('hex'),
      workflow: workflow.name,
      trigger: 'resumed ' + run.id,
      ...(owner === undefined ? {} : { owner: String(owner) }),
      startedAt: this.now(),
      status: 'running',
      steps: [],
      durableId: run.id,
    };
    this.upsert(record);
    const results = (run.results as StepResult[]).filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.index === 'number').slice(0, plan.startAt);
    void this.drive(workflow, record, owner, { startAt: plan.startAt, results });
    return { status: 'tool_result', tool: 'workflow', description: 'Workflow ' + workflow.name + ' resumed', text: 'Run ' + run.id + ': ' + plan.summary, isError: false };
  }

  private drive(workflow: Workflow, record: WorkflowRunRecord, owner: ApprovalOwner | undefined, runOptions: WorkflowRunOptions): Promise<WorkflowRunRecord> {
    const run = (): Promise<WorkflowRunRecord> => this.driveSteps(workflow, record, owner, runOptions);
    return this.options.runTask === undefined ? run() : this.options.runTask('workflow ' + workflow.name, run);
  }

  private async driveSteps(workflow: Workflow, record: WorkflowRunRecord, owner: ApprovalOwner | undefined, runOptions: WorkflowRunOptions): Promise<WorkflowRunRecord> {
    try {
      const context = this.riskContext();
      const journal = this.options.runStore === undefined || record.durableId === undefined ? undefined : journalFor(this.options.runStore, record.durableId);
      const deps: WorkflowRunDeps = {
        ...context,
        ...(journal === undefined ? {} : { journal }),
        runShell: (command) => this.options.runShell(command),
        callTool: (call) => this.options.callTool(call),
        runRequest: (text) => this.request(text, workflow, owner),
        notifySlack: (text) => this.options.notifySlack(text),
        notifyApp: (title, text, level) => this.options.notifyApp(title, text, level),
        requestApproval: async (request) => {
          const reasons = ['workflow step ' + request.step.index + ' (' + request.step.run + ') is a write: only read steps run without a person', ...request.plan.reasons];
          const approval = this.approvals.create(
            { runId: record.runId, workflow, index: request.step.index, results: [...request.results], ...(owner === undefined ? {} : { owner }) },
            reasons,
            owner,
            this.options.approvers(),
          );
          record.approvalId = approval.id;
          record.expiresAt = approval.expiresAt;
          this.options.notify({
            ...(owner === undefined ? {} : { owner }),
            title: 'Workflow ' + workflow.name + ' needs approval',
            text: 'Step ' + request.step.index + ' (' + request.step.run + ') is a write.',
            level: 'warning',
            approval: {
              status: 'approval_required',
              approvalId: approval.id,
              command: 'workflow ' + workflow.name + ' step ' + request.step.index + ': ' + request.step.run,
              description: 'Workflow ' + workflow.name + ', step ' + request.step.index + ' of ' + workflow.steps.length + ': ' + request.step.run,
              isDestructive: false,
              expiresAt: approval.expiresAt,
              reasons,
            },
          });
          return 'pending';
        },
        audit: (input) => this.options.audit(input),
        actor: owner === undefined ? 'workflow:' + workflow.name : String(owner),
        runId: record.runId,
        sleep: this.options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      };
      const result = await runWorkflow(workflow, deps, runOptions);
      record.steps = result.results;
      if (result.status === 'waiting') {
        record.status = 'waiting';
        if (result.external !== undefined) {
          record.approvalId = result.external.approvalId;
          record.expiresAt = result.external.expiresAt;
          this.external.set(result.external.approvalId, { runId: record.runId, workflow, index: result.index ?? 0, results: result.results, ...(owner === undefined ? {} : { owner }) });
        }
      } else {
        record.status = result.status;
        record.finishedAt = this.now();
        delete record.approvalId;
        delete record.expiresAt;
        this.report(workflow, record, owner);
      }
      this.durableEnd(record, result.status === 'waiting' ? 'waiting' : result.status === 'ok' ? 'done' : result.status === 'failed' ? 'failed' : 'stopped');
    } catch (err) {
      logger.warn('Workflow run failed', { workflow: workflow.name, reason: err instanceof Error ? err.message : String(err) });
      record.status = 'failed';
      record.finishedAt = this.now();
      this.durableEnd(record, 'failed');
    }
    this.upsert(record);
    return record;
  }

  /** A request step: handleCommand unattended, as the run's owner (or the workflow, with the approver chats as delegates). */
  private async request(text: string, workflow: Workflow, owner: ApprovalOwner | undefined): Promise<RequestOutcome> {
    const runAs = owner ?? 'workflow:' + workflow.name;
    const result = await this.options.runRequest(text, runAs, this.options.approvers());
    if (result.status === 'approval_required') {
      if (result.isDestructive) {
        this.options.deny(result.approvalId, runAs);
        return { status: 'refused', output: 'workflows never run destructive actions: ' + result.command };
      }
      this.options.notify({
        ...(owner === undefined ? {} : { owner }),
        title: 'Workflow ' + workflow.name + ' needs approval',
        text: 'A request step needs a yes: ' + result.command,
        level: 'warning',
        approval: result,
      });
      return { status: 'pending', approvalId: result.approvalId, expiresAt: result.expiresAt, description: result.command };
    }
    const described = describeResult(result);
    return { status: described.status === 'ok' ? 'ok' : described.status === 'refused' ? 'refused' : 'failed', output: described.text };
  }

  private report(workflow: Workflow, record: WorkflowRunRecord, owner: ApprovalOwner | undefined): void {
    try {
      this.options.notify({
        ...(owner === undefined ? {} : { owner }),
        title: 'Workflow ' + workflow.name + ': ' + record.status,
        text: formatRun(record),
        level: record.status === 'ok' ? 'info' : 'error',
      });
      this.options.audit({
        type: 'workflow_run',
        actor: owner === undefined ? 'system' : String(owner),
        target: workflow.name,
        outcome: record.status === 'ok' ? 'success' : record.status === 'failed' ? 'failure' : 'denied',
        detail: { run: record.runId, status: record.status },
      });
    } catch (err) {
      logger.warn('Workflow report failed', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  /** A claimed approval from our store: run that step and carry on. */
  resume(approval: PendingApproval<WorkflowApprovalSubject>): CommandResult {
    const subject = approval.subject;
    const record = this.runs().find((entry) => entry.runId === subject.runId);
    if (record === undefined || record.status !== 'waiting') return { status: 'rejected', reason: 'That workflow run is no longer waiting.' };
    if (record.durableId !== undefined && this.options.runStore?.get(record.durableId)?.status === 'cancelled') {
      return { status: 'rejected', reason: 'That workflow run was cancelled (/runs cancel), so the step does not run.' };
    }
    record.status = 'running';
    delete record.approvalId;
    delete record.expiresAt;
    this.upsert(record);
    void this.drive(subject.workflow, record, subject.owner, { startAt: subject.index, approvedIndex: subject.index, results: subject.results.filter((entry) => entry.index < subject.index) });
    return { status: 'tool_result', tool: 'workflow', description: 'Workflow ' + subject.workflow.name + ' continues', text: 'Approved. Run ' + subject.runId + ' continues from step ' + subject.index + '.', isError: false };
  }

  deny(id: string, owner: ApprovalOwner | undefined): boolean {
    const subject = this.approvals.peek(id)?.subject;
    if (!this.approvals.deny(id, owner)) return false;
    if (subject !== undefined) this.finishStopped(subject.runId, subject.index, 'denied', 'denied by a person');
    return true;
  }

  /** A request step's approval (the daemon's stores) was answered. True when it was one of ours. */
  settled(approvalId: string, outcome: 'approved' | 'denied', result?: CommandResult): boolean {
    const wait = this.external.get(approvalId);
    if (wait === undefined) return false;
    this.external.delete(approvalId);
    if (outcome === 'denied') {
      this.finishStopped(wait.runId, wait.index, 'denied', 'denied by a person');
      return true;
    }
    const record = this.runs().find((entry) => entry.runId === wait.runId);
    if (record === undefined || record.status !== 'waiting') return true;
    const described = result === undefined ? { status: 'ok' as const, text: 'approved' } : describeResult(result);
    const step = wait.workflow.steps[wait.index];
    const done: StepResult[] = [
      ...wait.results.filter((entry) => entry.index < wait.index),
      { index: wait.index, run: step?.run ?? 'request', risk: 'write', status: described.status === 'ok' ? 'ok' : 'failed', output: cut(described.text) },
    ];
    record.status = 'running';
    delete record.approvalId;
    delete record.expiresAt;
    this.upsert(record);
    void this.drive(wait.workflow, record, wait.owner, { startAt: wait.index + 1, results: done });
    return true;
  }

  private finishStopped(runId: string, index: number, status: 'denied' | 'expired', why: string): void {
    const record = this.runs().find((entry) => entry.runId === runId);
    if (record === undefined || record.status !== 'waiting') return;
    record.status = status;
    record.finishedAt = this.now();
    record.steps = record.steps.map((entry) => (entry.index === index && entry.status === 'waiting' ? { ...entry, status, output: why } : entry));
    delete record.approvalId;
    delete record.expiresAt;
    this.upsert(record);
    try {
      this.options.audit({ type: 'workflow_step', actor: 'system', target: record.workflow + '#' + index, outcome: 'denied', detail: { workflow: record.workflow, run: runId, step: index, status } });
    } catch {
      // ignore
    }
    try {
      this.options.notify({ title: 'Workflow ' + record.workflow + ': ' + status, text: formatRun(record), level: 'warning' });
    } catch {
      // ignore
    }
  }

  /** Waiting runs past their approval's expiry: expired, the step never ran. */
  sweep(now: number = this.now()): number {
    let count = 0;
    for (const run of this.runs()) {
      if (run.status !== 'waiting' || run.expiresAt === undefined || run.expiresAt > now) continue;
      const index = run.steps.find((entry) => entry.status === 'waiting')?.index ?? 0;
      if (run.approvalId !== undefined) this.external.delete(run.approvalId);
      this.finishStopped(run.runId, index, 'expired', 'nobody approved it in time; it did not run');
      count += 1;
    }
    return count;
  }

  /** Cron triggers, with the same catch-up rule as schedules. */
  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let started = 0;
    try {
      const now = this.now();
      this.sweep(now);
      const file = readRuns(this.options.stateDir);
      let changed = false;
      for (const entry of this.load().files) {
        if (!entry.validation.ok) continue;
        const trigger = entry.validation.workflow.trigger;
        if (trigger.kind !== 'cron') continue;
        const cron = parseCron(trigger.cron);
        if (!cron.ok) continue;
        const tz = trigger.tz ?? this.options.defaultTz;
        const last = file.cron[entry.name];
        if (last === undefined) {
          // First sight of this workflow: start counting from now, never run a backlog.
          file.cron[entry.name] = now;
          changed = true;
          continue;
        }
        const due = decideDue(cron.cron, tz, last, now, this.options.graceMs);
        if (!due.run && due.skippedAt === undefined) continue;
        file.cron[entry.name] = now;
        changed = true;
        if (due.skippedAt !== undefined) logger.info('Workflow cron time missed while the daemon was down; skipped', { workflow: entry.name, missed: new Date(due.skippedAt).toISOString() });
        if (due.run) {
          started += 1;
          this.start(entry.validation.workflow, 'cron ' + trigger.cron);
        }
      }
      if (changed) {
        const fresh = readRuns(this.options.stateDir);
        this.save({ ...fresh, cron: { ...fresh.cron, ...file.cron } });
      }
    } finally {
      this.ticking = false;
    }
    return started;
  }

  /** An alert was published. A workflow's own notices never trigger a workflow. */
  onAlert(alert: { source: string; title: string; text: string }): number {
    if (alert.title.startsWith('Workflow ') || alert.title.startsWith('Scheduled ')) return 0;
    const now = this.now();
    let started = 0;
    for (const entry of this.load().files) {
      if (!entry.validation.ok) continue;
      const trigger = entry.validation.workflow.trigger;
      if (trigger.kind !== 'alert') continue;
      if (trigger.source !== undefined && trigger.source !== alert.source) continue;
      if (!(alert.title + NL + alert.text).toLowerCase().includes(trigger.pattern.toLowerCase())) continue;
      const last = this.lastAlertRun.get(entry.name);
      if (last !== undefined && now - last < this.options.alertCooldownMs) continue;
      this.lastAlertRun.set(entry.name, now);
      started += 1;
      this.start(entry.validation.workflow, 'alert "' + trigger.pattern + '"');
    }
    return started;
  }

  private upsert(record: WorkflowRunRecord): void {
    try {
      const file = readRuns(this.options.stateDir);
      const index = file.runs.findIndex((entry) => entry.runId === record.runId);
      if (index === -1) file.runs.push({ ...record });
      else file.runs[index] = { ...record };
      this.save(file);
    } catch (err) {
      logger.warn('Could not write workflow-runs.json', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  private save(file: RunsFile): void {
    try {
      writeRuns(this.options.stateDir, file);
    } catch (err) {
      logger.warn('Could not write workflow-runs.json', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  clear(): number {
    this.external.clear();
    return this.approvals.clear();
  }
}
