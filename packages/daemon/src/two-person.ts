/**
 * Two-person approvals (part 2, feature 93): which approvals need two
 * different people, read from `two_person` in vigyl.config.json.
 *
 * This file only decides. The enforcement is in hitl.ts: an approval created
 * with a TwoPersonRequirement can be finished only by ApprovalStore's
 * claimTwoPerson (two distinct named approvers, never the requester, each
 * passing the role and approver checks), and its own timeout expires it.
 * Everything a rule does not match keeps the single-approver rule unchanged.
 *
 * A rule matches a request when one of its command or tool globs matches, or
 * when it says min_risk: destructive and the request's risk (the same reading
 * the chat channels use, channels/policy.ts) is destructive. With
 * `environments`, the rule also needs the machine's environment, or the
 * environment named in the request itself, to be one of them.
 */
import { z } from 'zod';

export const DEFAULT_TWO_PERSON_TIMEOUT_MINUTES = 15;

const TwoPersonRuleSchema = z
  .object({
    id: z.string().min(1).max(64).optional(),
    /** Globs over the whole shell command ("*" is any text, "?" one character), case-insensitive. */
    commands: z.array(z.string().min(1).max(200)).max(50).optional(),
    /** Globs over the MCP tool name, e.g. "k8s_*". */
    tools: z.array(z.string().min(1).max(100)).max(50).optional(),
    /** destructive: every destructive request. */
    min_risk: z.enum(['destructive']).optional(),
    environments: z.array(z.string().min(1).max(64)).max(20).optional(),
    /** Each of the two approvers must have at least this role. */
    approver_role: z.enum(['owner', 'admin', 'member']).optional(),
  })
  .strict()
  .refine((rule) => (rule.commands?.length ?? 0) + (rule.tools?.length ?? 0) > 0 || rule.min_risk !== undefined, {
    message: 'a two-person rule needs commands, tools or min_risk',
  });

export const TwoPersonConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    timeout_minutes: z.number().int().min(1).max(240).default(DEFAULT_TWO_PERSON_TIMEOUT_MINUTES),
    /** This machine's environment, for rules with `environments`. */
    environment: z.string().min(1).max(64).optional(),
    rules: z.array(TwoPersonRuleSchema).max(100).default([]),
  })
  .strict();

export type TwoPersonConfig = z.infer<typeof TwoPersonConfigSchema>;
export type TwoPersonRule = z.infer<typeof TwoPersonRuleSchema>;

export interface TwoPersonRequest {
  kind: 'command' | 'tool';
  /** The shell command, or the tool name. */
  subject: string;
  /** The tool's arguments as text, for the environment check. */
  detail?: string;
  risk: 'write' | 'destructive';
}

export interface TwoPersonMatch {
  ruleId: string;
  rule: TwoPersonRule;
  timeoutMs: number;
}

const BACKSLASH = String.fromCharCode(92);

function isPlain(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === ' ' || ch === '_' || ch === '-';
}

/** A glob as an anchored, case-insensitive pattern. Built from pieces: escapes do not survive saving here. */
export function globPattern(glob: string): RegExp {
  let source = '';
  for (const ch of glob) {
    if (ch === '*') source += '.*';
    else if (ch === '?') source += '.';
    else if (isPlain(ch)) source += ch;
    else source += BACKSLASH + ch;
  }
  return new RegExp('^' + source + '$', 'is');
}

/** Runs of spaces, tabs and line breaks as one space, trimmed. */
export function normalizeSpace(text: string): string {
  let out = '';
  let gap = false;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code === 32 || code === 9 || code === 10 || code === 13) gap = true;
    else {
      if (gap && out !== '') out += ' ';
      gap = false;
      out += ch;
    }
  }
  return out;
}

function wordsOf(text: string): Set<string> {
  const out = new Set<string>();
  let current = '';
  for (const ch of text.toLowerCase()) {
    const code = ch.charCodeAt(0);
    if ((code >= 48 && code <= 57) || (code >= 97 && code <= 122) || ch === '-' || ch === '_') current += ch;
    else {
      if (current !== '') out.add(current);
      current = '';
    }
  }
  if (current !== '') out.add(current);
  return out;
}

function environmentMatches(rule: TwoPersonRule, machine: string | undefined, request: TwoPersonRequest): boolean {
  if (rule.environments === undefined || rule.environments.length === 0) return true;
  const wanted = rule.environments.map((env) => env.toLowerCase());
  if (machine !== undefined && wanted.includes(machine.toLowerCase())) return true;
  const words = wordsOf(request.subject + ' ' + (request.detail ?? ''));
  return wanted.some((env) => words.has(env));
}

function ruleMatches(rule: TwoPersonRule, request: TwoPersonRequest): boolean {
  const globs = request.kind === 'command' ? rule.commands ?? [] : rule.tools ?? [];
  const subject = request.kind === 'command' ? normalizeSpace(request.subject) : request.subject.trim();
  if (globs.some((glob) => globPattern(normalizeSpace(glob)).test(subject))) return true;
  return rule.min_risk === 'destructive' && request.risk === 'destructive';
}

/** The first rule that matches, or undefined: undefined keeps the single-approver rule. */
export function matchTwoPerson(config: TwoPersonConfig | undefined, request: TwoPersonRequest): TwoPersonMatch | undefined {
  // Read defensively: a config built in code (tests, embedders) may skip the schema's defaults.
  if (config === undefined || config.enabled === false) return undefined;
  const rules = Array.isArray(config.rules) ? config.rules : [];
  const minutes = typeof config.timeout_minutes === 'number' && config.timeout_minutes > 0 ? config.timeout_minutes : DEFAULT_TWO_PERSON_TIMEOUT_MINUTES;
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index]!;
    if (!ruleMatches(rule, request)) continue;
    if (!environmentMatches(rule, config.environment, request)) continue;
    return { ruleId: rule.id ?? 'rule-' + (index + 1), rule, timeoutMs: minutes * 60_000 };
  }
  return undefined;
}

/** The line shown with the approval request. */
export function twoPersonReason(match: TwoPersonMatch): string {
  const minutes = Math.round(match.timeoutMs / 60_000);
  return (
    'two different approvers are needed (two-person rule "' + match.ruleId + '"' +
    (match.rule.approver_role === undefined ? '' : ', each at least ' + match.rule.approver_role) +
    '); the requester cannot be one of them, and it expires in ' + minutes + ' min'
  );
}
