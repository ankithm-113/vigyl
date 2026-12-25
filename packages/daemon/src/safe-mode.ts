/**
 * Safe mode for juniors and contractors (part 2, feature 101).
 *
 * Not a new gate: two policy rules (policy.ts), added in front of whatever
 * .vigyl/policy.json says, one for each of the roles `junior` and
 * `contractor`. A requester gets those roles from policy.json's `roles` map
 * (by owner key: a device id, a chat id, slack:<team>:<user>).
 *
 * Each rule is an allow_only that allows read-only actions (unless
 * safe_mode.allow_read is false) and whatever safe_mode.allow lists: a
 * regular expression over the command, or "tool:<name>". Anything else is
 * not refused: the rule ESCALATES it, as a require_approval whose approvers
 * are safe_mode.escalate_to (role:admin by default), so the request waits for
 * an admin and the junior cannot approve it themselves (an ApproverCheck on
 * the approval). An allowed action still goes through every other check: the
 * blocklist, the HITL classification, the tool gate and policy.json's own
 * rules, so "allowed" never means "runs without the approval it needed".
 */
import { compilePattern, type CompiledRule, type Policy, type PolicyRole, type Risk } from './policy';
import { SafeModeConfigSchema, type SafeModeConfig } from './security-trust-config';

export const SAFE_MODE_ROLES = ['junior', 'contractor'] as const satisfies readonly PolicyRole[];
export type SafeModeRole = (typeof SAFE_MODE_ROLES)[number];

const APPROVER = new RegExp('^(?:role:(?:owner|admin|member)|user:[^ ]{1,256})$');
const TOOL_NAME = new RegExp('^[A-Za-z0-9_.-]{1,128}$');

export interface SafeModeRules {
  rules: CompiledRule[];
  /** Entries that were ignored, with why. */
  errors: string[];
}

/** The two rules for a config. Bad entries are reported and left out: safe mode only gets stricter. */
export function safeModeRules(raw: SafeModeConfig | undefined): SafeModeRules {
  const config = raw ?? SafeModeConfigSchema.parse({});
  const errors: string[] = [];
  const commands: RegExp[] = [];
  const tools: string[] = [];
  for (const entry of config.allow) {
    if (entry.startsWith('tool:')) {
      const name = entry.slice('tool:'.length);
      if (TOOL_NAME.test(name)) tools.push(name);
      else errors.push('safe_mode.allow "' + entry.slice(0, 80) + '": not a tool name');
      continue;
    }
    const compiled = compilePattern(entry);
    if (compiled.ok) commands.push(compiled.regex);
    else errors.push('safe_mode.allow "' + entry.slice(0, 80) + '": ' + compiled.reason);
  }
  // An approver a junior could meet would let them approve their own work.
  let approvers = config.escalate_to.filter((entry) => APPROVER.test(entry));
  for (const entry of config.escalate_to) if (!APPROVER.test(entry)) errors.push('safe_mode.escalate_to "' + entry.slice(0, 80) + '": must be role:owner, role:admin, role:member or user:<owner key>');
  if (approvers.length === 0) approvers = ['role:admin'];
  const risk = new Set<Risk>(config.allow_read ? ['read'] : []);
  const rules = SAFE_MODE_ROLES.map(
    (role): CompiledRule => ({
      id: 'safe-mode-' + role,
      action: 'allow_only',
      match: { role },
      risk,
      allow: { commands, tools },
      escalate: true,
      approvers,
      message: 'safe mode: the ' + role + ' role may run only ' + (config.allow_read ? 'read-only and ' : '') + 'allow-listed actions, so an admin must approve this',
    }),
  );
  return { rules, errors };
}

/** The policy with the safe-mode rules in front. The rules match only those two roles. */
export function withSafeMode(policy: Policy, rules: SafeModeRules): Policy {
  return { ...policy, rules: [...rules.rules, ...policy.rules] };
}
