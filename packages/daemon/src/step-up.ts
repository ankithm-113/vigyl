/**
 * Step-up authentication (part 3, feature 139): which approvals need more
 * than one tap, read from `step_up` in vigyl.config.json.
 *
 * A rule matches by risk (min_risk: destructive), by command globs or by
 * tool globs, the same way two-person rules do (two-person.ts). A matched
 * approval needs, on top of the app's biometric prompt:
 *
 *   totp             a code from the approving device's authenticator
 *                    (totp.ts), sent with the approval;
 *   second_approver  a second, different person (the two-person path in
 *                    hitl.ts, reused unchanged);
 *   either           a TOTP code from the approver, or else a second approver.
 *
 * This file only decides. The enforcement is ApprovalStore.claim in hitl.ts:
 * an approval created with a StepUpRequirement cannot be claimed without its
 * factor, by any channel, and a refused claim leaves it pending.
 *
 * Step-up only ever adds: it never removes a two-person rule that matched on
 * its own (a TOTP code does not stand in for a second person the operator
 * asked for), and with step_up absent or disabled nothing changes.
 */
import { z } from 'zod';
import { globPattern, normalizeSpace, type TwoPersonRequest } from './two-person';

export const DEFAULT_STEP_UP_TIMEOUT_MINUTES = 15;
export const STEP_UP_FACTORS = ['totp', 'second_approver', 'either'] as const;
export type StepUpFactor = (typeof STEP_UP_FACTORS)[number];

const StepUpRuleSchema = z
  .object({
    id: z.string().min(1).max(64).optional(),
    commands: z.array(z.string().min(1).max(200)).max(50).optional(),
    tools: z.array(z.string().min(1).max(100)).max(50).optional(),
    min_risk: z.enum(['destructive']).optional(),
    factor: z.enum(STEP_UP_FACTORS).default('either'),
  })
  .strict()
  .refine((rule) => (rule.commands?.length ?? 0) + (rule.tools?.length ?? 0) > 0 || rule.min_risk !== undefined, {
    message: 'a step-up rule needs commands, tools or min_risk',
  });

export const StepUpConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** How long a step-up approval waiting for a second approver stays open. */
    timeout_minutes: z.number().int().min(1).max(240).default(DEFAULT_STEP_UP_TIMEOUT_MINUTES),
    rules: z.array(StepUpRuleSchema).max(100).default([]),
  })
  .strict();

export type StepUpConfig = z.infer<typeof StepUpConfigSchema>;
export type StepUpRule = z.infer<typeof StepUpRuleSchema>;

export interface StepUpMatch {
  ruleId: string;
  factor: StepUpFactor;
  timeoutMs: number;
}

function ruleMatches(rule: StepUpRule, request: TwoPersonRequest): boolean {
  if (rule.min_risk === 'destructive' && request.risk === 'destructive') return true;
  const globs = request.kind === 'command' ? rule.commands ?? [] : rule.tools ?? [];
  const subject = request.kind === 'command' ? normalizeSpace(request.subject) : request.subject.trim();
  return globs.some((glob) => globPattern(normalizeSpace(glob)).test(subject));
}

/** The first matching rule, or undefined (no step-up). Read defensively: a config built in code may skip defaults. */
export function matchStepUp(config: StepUpConfig | undefined, request: TwoPersonRequest): StepUpMatch | undefined {
  if (config === undefined || config.enabled === false) return undefined;
  const rules = Array.isArray(config.rules) ? config.rules : [];
  const minutes = typeof config.timeout_minutes === 'number' && config.timeout_minutes > 0 ? config.timeout_minutes : DEFAULT_STEP_UP_TIMEOUT_MINUTES;
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index]!;
    if (!ruleMatches(rule, request)) continue;
    const factor: StepUpFactor = (STEP_UP_FACTORS as readonly string[]).includes(rule.factor) ? rule.factor : 'either';
    return { ruleId: rule.id ?? 'step-up-' + (index + 1), factor, timeoutMs: minutes * 60_000 };
  }
  return undefined;
}

/** The line shown with the approval request. */
export function stepUpReason(match: StepUpMatch): string {
  const what =
    match.factor === 'totp' ? 'a code from your authenticator app, entered in the Vigyl app'
      : match.factor === 'second_approver' ? 'a second, different approver'
        : 'a code from your authenticator app (in the Vigyl app) or a second, different approver';
  return 'step-up rule "' + match.ruleId + '": approving this needs ' + what;
}
