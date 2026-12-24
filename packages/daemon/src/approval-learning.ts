/**
 * Learning from approvals (part 2, feature 62).
 *
 * Vigyl watches what a person does with each approval: per (command shape or
 * tool, environment) it keeps the last decisions. After `threshold`
 * consistent ones (5 by default) it SUGGESTS one policy change, once, as a
 * message. Nothing here changes a rule:
 *
 *   - a suggestion is put to a person through the normal approval store
 *     (daemon.ts suggestionApprovals), and only an owner or admin may say yes;
 *   - applySuggestion() is the only writer, and the daemon calls it only with
 *     a suggestion it took out of that store with claim();
 *   - only two kinds exist. 'remove_rule': drop a require_approval rule from
 *     policy.json that every one of those approvals came from, offered only
 *     when none of them was destructive. 'add_deny': add a deny rule for a
 *     shape that was always denied. There is no kind that allows anything,
 *     and removing a policy rule never touches the built-in approvals
 *     (hitl.ts, the tool gate): a destructive command asks whatever the
 *     policy says.
 *
 * Shapes are the first plain words of a command (at most three, up to the
 * first flag), or a tool's name. A shape with characters outside a small safe
 * set gets no suggestion: the deny pattern is built from it, and building it
 * from anything else would mean escaping, which this repo cannot write safely.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './incidents';
import { parsePolicy, policyPath, type Risk } from './policy';

export const LEARNING_FILE = 'approval-learning.json';
export const DEFAULT_SUGGEST_AFTER = 5;
const KEEP_DECISIONS = 20;
const MAX_KEYS = 500;
const MAX_TRACKED = 500;
const SAFE_WORD = new RegExp('^[A-Za-z0-9_.:/@=-]{1,64}$');

export type Decision = 'approved' | 'denied';

/** What an approval was for, recorded when it is created. */
export interface DecisionSubject {
  kind: 'command' | 'tool';
  /** commandShape() of the command, or the tool name. */
  shape: string;
  /** Environments the policy saw on the request, joined; 'any' when none. */
  env: string;
  risk: Risk;
  /** require_approval policy rules that asked for this approval. */
  policyRuleIds: readonly string[];
}

export type PolicySuggestion =
  | { kind: 'remove_rule'; key: string; ruleId: string; decisions: number; summary: string }
  | { kind: 'add_deny'; key: string; rule: DenyRule; decisions: number; summary: string };

export interface DenyRule {
  id: string;
  match: { command?: string; tool?: string; env?: string };
  action: 'deny';
  message: string;
}

const EntrySchema = z.object({
  decisions: z.array(z.enum(['approved', 'denied'])).max(KEEP_DECISIONS),
  /** Highest risk seen for this key: once destructive, never a remove_rule. */
  maxRisk: z.enum(['read', 'write', 'destructive']),
  /** Policy rules behind each approval, oldest first, parallel to decisions. */
  rules: z.array(z.array(z.string().max(64)).max(20)).max(KEEP_DECISIONS),
  /** The decision a suggestion was last made for; another needs a fresh run of decisions. */
  suggested: z.enum(['approved', 'denied']).optional(),
}).strict();

const StateSchema = z.object({ version: z.literal(1), entries: z.record(z.string().max(300), EntrySchema) }).strict();

type Entry = z.infer<typeof EntrySchema>;

const RISK_RANK: Readonly<Record<Risk, number>> = { read: 0, write: 1, destructive: 2 };

/**
 * The first plain words of a command, at most three, stopping at the first
 * flag, operator or quoted word. Undefined when there is nothing usable.
 */
export function commandShape(command: string): string | undefined {
  const words = command.trim().split(' ').filter((word) => word !== '');
  const out: string[] = [];
  for (const word of words) {
    if (out.length >= 3 || word.startsWith('-') || !SAFE_WORD.test(word)) break;
    out.push(word);
  }
  return out.length === 0 ? undefined : out.join(' ');
}

function keyOf(subject: Pick<DecisionSubject, 'kind' | 'shape' | 'env'>): string {
  return subject.kind + '|' + subject.shape + '|' + subject.env;
}

/** A regex source for a shape, with no backslashes: '.' goes in a class, nothing else needs escaping. */
export function shapePattern(shape: string): string | undefined {
  const words = shape.split(' ');
  if (words.length === 0 || words.some((word) => !SAFE_WORD.test(word))) return undefined;
  return '^' + words.map((word) => word.split('.').join('[.]')).join('[ ]+') + '(?:[ ]|$)';
}

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

export interface ApprovalLearnerOptions {
  /** <workspace>/.vigyl */
  stateDir: string;
  /** Consistent decisions before a suggestion. */
  threshold?: number;
  /** Current require_approval rule ids in policy.json, to check a remove_rule is still possible. */
  policyRules?: () => ReadonlyArray<{ id: string; action: string }>;
}

export class ApprovalLearner {
  private readonly file: string;
  private readonly threshold: number;
  private readonly tracked = new Map<string, DecisionSubject>();
  private readonly policyRules: () => ReadonlyArray<{ id: string; action: string }>;

  constructor(private readonly options: ApprovalLearnerOptions) {
    this.file = path.join(options.stateDir, LEARNING_FILE);
    this.threshold = Math.max(2, Math.floor(options.threshold ?? DEFAULT_SUGGEST_AFTER));
    this.policyRules = options.policyRules ?? (() => []);
  }

  /** Remember what an approval is for, so its decision can be counted. In memory only. */
  track(approvalId: string, subject: DecisionSubject): void {
    if (this.tracked.size >= MAX_TRACKED) {
      const oldest = this.tracked.keys().next().value;
      if (oldest !== undefined) this.tracked.delete(oldest);
    }
    this.tracked.set(approvalId, { ...subject, policyRuleIds: [...subject.policyRuleIds] });
  }

  /**
   * A person decided. Returns a suggestion when this decision completes a
   * run of `threshold` consistent ones that has not been suggested yet.
   */
  decided(approvalId: string, decision: Decision): PolicySuggestion | undefined {
    const subject = this.tracked.get(approvalId);
    if (subject === undefined) return undefined;
    this.tracked.delete(approvalId);
    const state = this.read();
    const key = keyOf(subject);
    const entry: Entry = state.entries[key] ?? { decisions: [], maxRisk: subject.risk, rules: [] };
    entry.decisions.push(decision);
    entry.rules.push([...subject.policyRuleIds].slice(0, 20));
    if (RISK_RANK[subject.risk] > RISK_RANK[entry.maxRisk]) entry.maxRisk = subject.risk;
    while (entry.decisions.length > KEEP_DECISIONS) {
      entry.decisions.shift();
      entry.rules.shift();
    }
    // A different decision ends the run; the next run may be suggested again.
    if (entry.suggested !== undefined && decision !== entry.suggested) delete entry.suggested;

    let suggestion: PolicySuggestion | undefined;
    const recent = entry.decisions.slice(-this.threshold);
    const consistent = recent.length === this.threshold && recent.every((d) => d === decision);
    if (consistent && entry.suggested === undefined) {
      suggestion = this.suggest(subject, key, entry, decision);
      if (suggestion !== undefined) entry.suggested = decision;
    }
    state.entries[key] = entry;
    this.write(state);
    return suggestion;
  }

  private suggest(subject: DecisionSubject, key: string, entry: Entry, decision: Decision): PolicySuggestion | undefined {
    const n = this.threshold;
    const env = subject.env === 'any' || subject.env.includes(',') ? undefined : subject.env;
    const where = env === undefined ? '' : ' in ' + env;
    if (decision === 'denied') {
      const match: DenyRule['match'] = {};
      if (subject.kind === 'tool') {
        if (!SAFE_WORD.test(subject.shape)) return undefined;
        match.tool = subject.shape;
      } else {
        const pattern = shapePattern(subject.shape);
        if (pattern === undefined) return undefined;
        match.command = pattern;
      }
      if (env !== undefined) match.env = env;
      const rule: DenyRule = {
        id: 'learned-deny-' + shortHash(key),
        match,
        action: 'deny',
        message: 'Denied ' + n + ' times in a row, so a person added this rule from a suggestion.',
      };
      return {
        kind: 'add_deny',
        key,
        rule,
        decisions: n,
        summary: 'You denied "' + subject.shape + '"' + where + ' ' + n + ' times in a row. Add a policy rule that always refuses it? ' +
          'Rule: ' + JSON.stringify(rule.match) + ' -> deny.',
      };
    }
    // Approved every time. Never for anything destructive: those always ask.
    if (entry.maxRisk === 'destructive' || subject.risk === 'destructive') return undefined;
    const runs = entry.rules.slice(-n);
    const common = (runs[0] ?? []).filter((id) => runs.every((ids) => ids.includes(id)));
    const current = this.policyRules();
    const ruleId = common.find((id) => current.some((rule) => rule.id === id && rule.action === 'require_approval'));
    // No policy rule behind these approvals: the built-in checks asked, and
    // a policy cannot turn those off, so there is nothing to suggest.
    if (ruleId === undefined) return undefined;
    return {
      kind: 'remove_rule',
      key,
      ruleId,
      decisions: n,
      summary: 'You approved "' + subject.shape + '"' + where + ' ' + n + ' times in a row, each time because of policy rule "' + ruleId + '". ' +
        'Remove that rule from policy.json? It applies to everything it matches, not only this. The built-in checks still ask for anything destructive.',
    };
  }

  private read(): z.infer<typeof StateSchema> {
    try {
      const parsed = StateSchema.safeParse(JSON.parse(fs.readFileSync(this.file, 'utf-8')));
      if (parsed.success) return parsed.data;
    } catch {
      // Missing or unreadable: start again. It only ever feeds a suggestion.
    }
    return { version: 1, entries: {} };
  }

  private write(state: z.infer<typeof StateSchema>): void {
    const keys = Object.keys(state.entries);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_KEYS))) delete state.entries[key];
    try {
      writeFileAtomic(this.file, JSON.stringify(state, null, 2));
    } catch {
      // Learning is a convenience; failing to save it must not fail an approval.
    }
  }
}

export type ApplyResult = { ok: true; message: string } | { ok: false; reason: string };

/**
 * Write an accepted suggestion to policy.json. The daemon calls this only
 * after a person approved the suggestion through the approval store. The new
 * file is validated with parsePolicy before it is written; a policy.json
 * that is invalid now is left alone.
 */
export function applySuggestion(workspaceRoot: string, suggestion: PolicySuggestion): ApplyResult {
  const file = policyPath(workspaceRoot);
  let raw: { version: 1; rules: unknown[]; [key: string]: unknown };
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (!parsePolicy(value).ok) return { ok: false, reason: 'policy.json is invalid right now, so nothing was changed (vigyl policy validate)' };
    raw = value as typeof raw;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, reason: 'policy.json could not be read, so nothing was changed' };
    if (suggestion.kind === 'remove_rule') return { ok: false, reason: 'there is no policy.json, so rule "' + suggestion.ruleId + '" is already gone' };
    raw = { version: 1, rules: [] };
  }
  const rules = Array.isArray(raw.rules) ? [...raw.rules] : [];
  let message: string;
  if (suggestion.kind === 'remove_rule') {
    const index = rules.findIndex((rule) => (rule as { id?: unknown }).id === suggestion.ruleId);
    const rule = rules[index] as { action?: unknown } | undefined;
    if (rule === undefined) return { ok: false, reason: 'rule "' + suggestion.ruleId + '" is no longer in policy.json' };
    if (rule.action !== 'require_approval') return { ok: false, reason: 'rule "' + suggestion.ruleId + '" is no longer a require_approval rule, so it was left alone' };
    rules.splice(index, 1);
    message = 'Removed policy rule "' + suggestion.ruleId + '". Built-in approvals still apply.';
  } else {
    if (rules.some((rule) => (rule as { id?: unknown }).id === suggestion.rule.id)) return { ok: false, reason: 'rule "' + suggestion.rule.id + '" is already in policy.json' };
    rules.push({ ...suggestion.rule, match: { ...suggestion.rule.match } });
    message = 'Added deny rule "' + suggestion.rule.id + '" to policy.json.';
  }
  const next = { ...raw, rules };
  const check = parsePolicy(next);
  if (!check.ok) return { ok: false, reason: 'the change would make policy.json invalid (' + check.errors.slice(0, 2).join('; ') + '), so nothing was changed' };
  try {
    writeFileAtomic(file, JSON.stringify(next, null, 2) + String.fromCharCode(10));
  } catch (err) {
    return { ok: false, reason: 'policy.json could not be written: ' + (err instanceof Error ? err.message : String(err)) };
  }
  return { ok: true, message };
}
