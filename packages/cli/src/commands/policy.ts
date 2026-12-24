/**
 * `vigyl policy validate` and `vigyl policy test "<command>"` (Month 15,
 * feature 47). Read-only: neither changes policy.json, grants or the log.
 *
 *   validate  parse <workspace>/.vigyl/policy.json; exit 1 with every problem
 *   test      show the decision a command would get, and the rule that made
 *             it: --role, --user, --intent and --at (an ISO time) set the
 *             request. The blocklist and the HITL rules still apply in the
 *             daemon whatever this says.
 */
import * as path from 'node:path';
import chalk from 'chalk';
import {
  ConfigError,
  GrantStore,
  commandRequest,
  evaluatePolicy,
  loadConfig,
  loadPolicy,
  policyPath,
  resolveRole,
  type RequesterRole,
  type VigylConfig,
} from '@vigylx/daemon';

export interface PolicyCommandOptions {
  loadConfig?: () => VigylConfig;
}

const ROLES: readonly RequesterRole[] = ['owner', 'admin', 'member', 'viewer', 'api', 'system'];

function workspace(options: PolicyCommandOptions): string | undefined {
  try {
    return (options.loadConfig ?? loadConfig)().workspace_root;
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

export function policyValidate(options: PolicyCommandOptions = {}): number {
  const root = workspace(options);
  if (root === undefined) return 1;
  const load = loadPolicy(root);
  if (load.status === 'none') {
    console.log(chalk.gray('No policy file (' + policyPath(root) + '). Nothing is restricted beyond the defaults.'));
    return 0;
  }
  if (load.status === 'invalid') {
    console.error(chalk.red('✗ ' + policyPath(root) + ' is invalid. While it is, the daemon refuses every command and tool call:'));
    for (const error of load.errors) console.error('  - ' + error);
    return 1;
  }
  console.log(chalk.green('✓ ' + policyPath(root) + ': ' + load.policy.rules.length + ' rule(s)'));
  for (const rule of load.policy.rules) console.log('  ' + rule.id + ' ' + rule.action + (rule.unlessGrant === undefined ? '' : ' (unless grant ' + rule.unlessGrant + ')'));
  return 0;
}

export interface PolicyTestFlags {
  role?: string;
  user?: string;
  intent?: string;
  at?: string;
}

export function policyTest(command: string, flags: PolicyTestFlags = {}, options: PolicyCommandOptions = {}): number {
  const root = workspace(options);
  if (root === undefined) return 1;
  const load = loadPolicy(root);
  if (load.status === 'invalid') {
    console.error(chalk.red('✗ policy.json is invalid, so the daemon would refuse this (vigyl policy validate shows why).'));
    return 1;
  }
  if (flags.role !== undefined && !ROLES.includes(flags.role as RequesterRole)) {
    console.error(chalk.red('✗ --role must be one of ' + ROLES.join(', ') + '.'));
    return 1;
  }
  let at = new Date();
  if (flags.at !== undefined) {
    at = new Date(flags.at);
    if (Number.isNaN(at.getTime())) {
      console.error(chalk.red('✗ --at must be an ISO time, for example 2026-12-24T20:00:00+05:30.'));
      return 1;
    }
  }
  const role = (flags.role as RequesterRole | undefined) ?? resolveRole(flags.user, load.policy);
  const grants = new GrantStore({ stateDir: path.join(root, '.vigyl') });
  const user = flags.user;
  const request = commandRequest(
    { command, action: (flags.intent ?? 'exec') as never, isDestructive: false },
    {
      role,
      at,
      ...(user === undefined ? {} : { owner: user, hasGrant: (scope: string) => grants.active(user, scope)?.id }),
      ...(load.policy.environment === undefined ? {} : { environment: load.policy.environment }),
    },
  );
  const decision = evaluatePolicy(load.policy, request);
  console.log('request:  role ' + role + ', risk ' + request.risk + ', intents ' + request.intents.join(',') + (request.envs.length === 0 ? '' : ', env ' + request.envs.join(',')) + ', at ' + at.toISOString());
  if (decision.action === 'deny') {
    console.log(chalk.red('decision: deny (rule ' + decision.ruleId + ')'));
    console.log('          ' + decision.message);
    return 0;
  }
  if (decision.action === 'require_approval') {
    console.log(chalk.yellow('decision: require_approval (rule ' + decision.ruleIds.join(', ') + ')'));
    for (const reason of decision.reasons) console.log('          ' + reason);
  } else if (decision.action === 'allow_only') {
    console.log(chalk.green('decision: allowed under allow_only (rule ' + decision.ruleId + ')'));
  } else {
    console.log(chalk.green('decision: default (no rule matched)'));
  }
  for (const use of decision.grantsUsed) console.log('          grant ' + use.grantId + ' (' + use.scope + ') lifts rule ' + use.ruleId);
  console.log(chalk.gray('The blocklist and the approval rules (hitl.require_for, destructive commands) still apply in the daemon.'));
  return 0;
}
