/**
 * policy.ts (Month 15, feature 47): validation, regex safety, time windows,
 * risk and precedence. The daemon wiring is in policy.wiring.test.ts.
 */
import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  approverCheck,
  commandRequest,
  commandRisk,
  compilePattern,
  evaluate,
  inWindow,
  isReadOnlyCommand,
  parsePolicy,
  parseWindow,
  patternProblem,
  resolveRole,
  toolRequest,
  type Policy,
  type RequesterRole,
} from './policy';
import type { McpTool } from './mcp-guy';

/** A backslash, built at run time: escapes do not survive saving in this repo. */
const BS = String.fromCharCode(92);

function policy(value: unknown): Policy {
  const parsed = parsePolicy(value);
  if (!parsed.ok) throw new Error('policy did not validate: ' + parsed.errors.join('; '));
  return parsed.policy;
}

function errorsOf(value: unknown): string[] {
  const parsed = parsePolicy(value);
  assert.equal(parsed.ok, false, 'expected the policy to be refused');
  return parsed.ok ? [] : parsed.errors;
}

function cmd(command: string, role: RequesterRole = 'owner', extra: { action?: string; at?: Date; owner?: string; environment?: string; hasGrant?: (scope: string) => string | undefined; isDestructive?: boolean } = {}) {
  return commandRequest(
    { command, action: (extra.action ?? 'exec') as never, isDestructive: extra.isDestructive ?? false },
    {
      role,
      at: extra.at ?? new Date('2026-12-24T06:00:00Z'),
      ...(extra.owner === undefined ? {} : { owner: extra.owner }),
      ...(extra.environment === undefined ? {} : { environment: extra.environment }),
      ...(extra.hasGrant === undefined ? {} : { hasGrant: extra.hasGrant }),
    },
  );
}

/** The guide's three example rules, in JSON. */
const GUIDE_RULES = [
  {
    id: 'no-prod-drops',
    match: { command: '(?i)drop' + BS + 's+(table|database)', env: 'production' },
    action: 'deny',
    message: 'DROP is blocked in production. Use a migration.',
  },
  {
    id: 'business-hours-deploys',
    match: { intent: 'deploy', env: 'production' },
    when: { outside: 'Mon-Fri 09:00-18:00 Asia/Kolkata' },
    action: 'require_approval',
    approvers: ['role:admin'],
  },
  { id: 'readonly-for-viewers', match: { role: 'viewer' }, action: 'allow_only', risk: ['read'] },
];

describe('the guide example', () => {
  const p = policy({ version: 1, rules: GUIDE_RULES });

  it('denies DROP in production, case-insensitively, with the backslash pattern from JSON', () => {
    const decision = evaluate(p, cmd('psql prod -c "Drop   TABLE users"'));
    assert.equal(decision.action, 'deny');
    assert.equal(decision.action === 'deny' && decision.ruleId, 'no-prod-drops');
    assert.equal(decision.action === 'deny' && decision.message, 'DROP is blocked in production. Use a migration.');
    // Not production: no match.
    assert.equal(evaluate(p, cmd('psql staging -c "drop table users"')).action, 'default');
  });

  it('asks an admin for a production deploy outside Indian business hours', () => {
    // 2026-12-24 is a Thursday. 20:00 UTC is 01:30 on Friday in Kolkata.
    const late = evaluate(p, cmd('./deploy.sh production', 'member', { action: 'deploy', at: new Date('2026-12-24T20:00:00Z') }));
    assert.equal(late.action, 'require_approval');
    assert.deepEqual(late.action === 'require_approval' && late.approvers, [['role:admin']]);
    // 06:00 UTC is 11:30 in Kolkata: inside the window, no rule.
    assert.equal(evaluate(p, cmd('./deploy.sh production', 'member', { action: 'deploy' })).action, 'default');
  });

  it('lets a viewer read and nothing else', () => {
    const read = evaluate(p, cmd('git status', 'viewer'));
    assert.equal(read.action, 'allow_only');
    const write = evaluate(p, cmd('npm run build', 'viewer'));
    assert.equal(write.action, 'deny');
    assert.equal(write.action === 'deny' && write.ruleId, 'readonly-for-viewers');
    assert.equal(evaluate(p, cmd('rm -rf dist', 'viewer')).action, 'deny');
    // The model calling it a "check" does not make it a read.
    assert.equal(evaluate(p, cmd('npm run build', 'viewer', { action: 'check' })).action, 'deny');
  });
});

describe('precedence: deny > require_approval > allow_only', () => {
  const p = policy({
    version: 1,
    rules: [
      { id: 'allow-reads', match: {}, action: 'allow_only', risk: ['read', 'write', 'destructive'] },
      { id: 'ask-deploy', match: { intent: 'deploy' }, action: 'require_approval' },
      { id: 'ask-admin-prod', match: { env: 'production' }, action: 'require_approval', approvers: ['role:admin'] },
      { id: 'no-force-push', match: { command: 'push.*--force' }, action: 'deny' },
    ],
  });

  it('a deny later in the file beats earlier rules', () => {
    const decision = evaluate(p, cmd('git push --force origin main', 'owner', { action: 'deploy' }));
    assert.equal(decision.action, 'deny');
    assert.equal(decision.action === 'deny' && decision.ruleId, 'no-force-push');
  });

  it('require_approval beats allow_only, and every matching approval rule applies', () => {
    const decision = evaluate(p, cmd('./deploy.sh prod', 'owner', { action: 'deploy' }));
    assert.equal(decision.action, 'require_approval');
    if (decision.action !== 'require_approval') return;
    assert.deepEqual(decision.ruleIds, ['ask-deploy', 'ask-admin-prod']);
    assert.deepEqual(decision.approvers, [[], ['role:admin']]);
  });

  it('allow_only alone is reported, and means carry on (not approved)', () => {
    assert.equal(evaluate(p, cmd('ls')).action, 'allow_only');
  });

  it('an allow_only violation is a deny wherever it is', () => {
    const q = policy({
      version: 1,
      rules: [
        { id: 'ask-all', match: {}, action: 'require_approval' },
        { id: 'members-read', match: { role: 'member' }, action: 'allow_only', risk: ['read'] },
      ],
    });
    assert.equal(evaluate(q, cmd('make', 'member')).action, 'deny');
    assert.equal(evaluate(q, cmd('ls', 'member')).action, 'require_approval');
  });
});

describe('validation', () => {
  it('has no allow action: a policy cannot say "allow"', () => {
    for (const action of ['allow', 'approve', 'skip_approval', 'bypass']) {
      errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action }] });
    }
  });

  it('refuses unless_grant on deny and allow_only, and bad scopes', () => {
    assert.match(errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'deny', unless_grant: 'prod:write' }] }).join(), new RegExp('only allowed on require_approval'));
    assert.match(errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'allow_only', risk: ['read'], unless_grant: 'prod:write' }] }).join(), new RegExp('only allowed on require_approval'));
    assert.match(errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'require_approval', unless_grant: 'root:all' }] }).join(), new RegExp('unless_grant must be'));
  });

  it('refuses unknown fields, duplicate ids, bad approvers, missing risk', () => {
    errorsOf({ version: 1, rules: [{ id: 'x', match: { cmd: 'a' }, action: 'deny' }] });
    errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'deny', skip: true }] });
    assert.match(errorsOf({ version: 1, rules: [{ id: 'a', match: {}, action: 'deny' }, { id: 'a', match: {}, action: 'deny' }] }).join(), new RegExp('used twice'));
    errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'require_approval', approvers: ['admin'] }] });
    errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'allow_only' }] });
    errorsOf({ version: 2, rules: [] });
  });

  it('refuses a when with both or neither of inside and outside, and bad windows', () => {
    errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'deny', when: {} }] });
    errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'deny', when: { inside: 'Mon-Fri 09:00-18:00 UTC', outside: 'Mon-Fri 09:00-18:00 UTC' } }] });
    errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'deny', when: { inside: 'Mon-Fri 09:00-18:00 Mars/Olympus' } }] });
    errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'deny', when: { inside: 'Funday 09:00-18:00 UTC' } }] });
    errorsOf({ version: 1, rules: [{ id: 'x', match: {}, action: 'deny', when: { inside: 'Mon 25:00-26:00 UTC' } }] });
  });
});

describe('regex safety', () => {
  it('refuses patterns over 500 characters', () => {
    assert.match(patternProblem('a'.repeat(501)) ?? '', new RegExp('longer than 500'));
    assert.equal(patternProblem('a'.repeat(500)), undefined);
  });

  it('refuses nested repeats and repeated alternations, the exponential shapes', () => {
    for (const source of ['(a+)+$', '(a*)*b', '(a|aa)+', '((ab)*)+', '(?:x+y?)*z', '(a+){2,}']) {
      assert.ok(patternProblem(source) !== undefined, source + ' should be refused');
    }
    assert.ok(patternProblem('(a)' + BS + '1') !== undefined, 'a backreference is refused');
  });

  it('accepts ordinary patterns, including escaped parentheses and classes', () => {
    for (const source of ['drop' + BS + 's+(table|database)', 'rm -rf [/]', BS + '(a+' + BS + ')+', '[(]+x', 'deploy.*prod']) {
      assert.equal(patternProblem(source), undefined, source);
    }
  });

  it('a refused pattern fails validation, so the file is invalid rather than ignored', () => {
    assert.match(errorsOf({ version: 1, rules: [{ id: 'x', match: { command: '(a+)+' }, action: 'deny' }] }).join(), new RegExp('exponential'));
    assert.match(errorsOf({ version: 1, rules: [{ id: 'x', match: { command: '(' }, action: 'deny' }] }).join(), new RegExp('unbalanced|not a valid'));
  });

  it('(?i) becomes the i flag and nothing stateful is set', () => {
    const compiled = compilePattern('(?i)DROP');
    assert.ok(compiled.ok);
    if (!compiled.ok) return;
    assert.equal(compiled.regex.flags, 'i');
    assert.equal(compiled.regex.test('drop'), true);
    assert.equal(compiled.regex.test('drop'), true);
  });

  it('a subject over the cap is denied, not matched past', () => {
    const p = policy({ version: 1, rules: [{ id: 'no-drop', match: { command: 'drop' }, action: 'deny' }] });
    const decision = evaluate(p, cmd('echo ' + 'x'.repeat(9000) + ' drop'));
    assert.equal(decision.action, 'deny');
    assert.equal(decision.action === 'deny' && decision.ruleId, 'policy-limit');
  });
});

describe('time windows', () => {
  const window = (spec: string) => {
    const parsed = parseWindow(spec);
    if (!parsed.ok) throw new Error(parsed.reason);
    return parsed.window;
  };

  it('reads days and hours in the named zone, not UTC', () => {
    const kolkata = window('Mon-Fri 09:00-18:00 Asia/Kolkata');
    assert.equal(inWindow(kolkata, new Date('2026-12-24T03:29:00Z')), false); // 08:59 Thu
    assert.equal(inWindow(kolkata, new Date('2026-12-24T03:30:00Z')), true); // 09:00 Thu
    assert.equal(inWindow(kolkata, new Date('2026-12-24T12:29:00Z')), true); // 17:59
    assert.equal(inWindow(kolkata, new Date('2026-12-24T12:30:00Z')), false); // 18:00, end is exclusive
  });

  it('crosses the day boundary in the zone: Friday night UTC is Saturday in Kolkata', () => {
    const kolkata = window('Mon-Fri 00:00-24:00 Asia/Kolkata');
    assert.equal(inWindow(kolkata, new Date('2026-12-25T18:29:00Z')), true); // Fri 23:59 IST
    assert.equal(inWindow(kolkata, new Date('2026-12-25T18:31:00Z')), false); // Sat 00:01 IST, still Friday UTC
    // And the other way: Sunday evening in New York is Monday in UTC.
    const newYork = window('Mon-Fri 00:00-24:00 America/New_York');
    assert.equal(inWindow(newYork, new Date('2026-12-28T02:00:00Z')), false); // Sun 21:00 EST
  });

  it('a window past midnight belongs to the day it starts on', () => {
    const night = window('Fri 22:00-06:00 UTC');
    assert.equal(inWindow(night, new Date('2026-12-25T23:00:00Z')), true); // Fri 23:00
    assert.equal(inWindow(night, new Date('2026-12-26T05:59:00Z')), true); // Sat 05:59
    assert.equal(inWindow(night, new Date('2026-12-26T06:00:00Z')), false);
    assert.equal(inWindow(night, new Date('2026-12-25T05:00:00Z')), false); // Fri 05:00: Thursday's night is not in it
  });

  it('wraps day ranges past Sunday', () => {
    const weekend = window('Fri-Mon 10:00-11:00 UTC');
    assert.equal(inWindow(weekend, new Date('2026-12-27T10:30:00Z')), true); // Sunday
    assert.equal(inWindow(weekend, new Date('2026-12-29T10:30:00Z')), false); // Tuesday
  });

  it('inside and outside choose when a rule applies', () => {
    const p = policy({ version: 1, rules: [{ id: 'freeze', match: {}, action: 'deny', when: { inside: 'Sat,Sun 00:00-24:00 UTC' } }] });
    assert.equal(evaluate(p, cmd('make', 'owner', { at: new Date('2026-12-26T12:00:00Z') })).action, 'deny');
    assert.equal(evaluate(p, cmd('make', 'owner', { at: new Date('2026-12-24T12:00:00Z') })).action, 'default');
  });
});

describe('risk and matching work on what will run', () => {
  it('classifies read only when it can see it changes nothing', () => {
    for (const read of ['ls -la', 'git status', 'kubectl get pods -o yaml', 'cat a.log | grep error | wc -l', 'find . -name x']) {
      assert.equal(commandRisk(read), 'read', read);
    }
    for (const write of ['ls > out', 'ls; make', 'echo $(make)', 'git commit -m x', 'find . -exec touch {} +', 'sort -o x y', 'FOO=1 ls', '/bin/ls', 'git diff --output=x', 'npm install', 'cat a && make']) {
      assert.equal(isReadOnlyCommand(write), false, write);
    }
    assert.equal(commandRisk('rm -rf build'), 'destructive');
    assert.equal(commandRisk('kubectl -n prod delete pod api'), 'destructive');
    assert.equal(commandRisk('psql -c "DROP TABLE x"'), 'destructive');
    assert.equal(commandRisk('ls', true), 'destructive');
  });

  it('a tool is read only when it may be called by an investigation', () => {
    const tool = (over: Partial<McpTool>): McpTool => ({ name: 'k8s_list_pods', description: '', serverId: 'k8s', inputSchema: {}, readOnly: true, destructive: false, ...over });
    assert.equal(toolRequest(tool({}), { tool: 'k8s_list_pods', args: {} }, { role: 'owner' }).risk, 'read');
    assert.equal(toolRequest(tool({ name: 'k8s_restart' }), { tool: 'k8s_restart', args: {} }, { role: 'owner' }).risk, 'write');
    assert.equal(toolRequest(tool({ readOnly: false }), { tool: 'x', args: {} }, { role: 'owner' }).risk, 'write');
    assert.equal(toolRequest(undefined, { tool: 'x', args: {} }, { role: 'owner' }).risk, 'write');
    assert.equal(toolRequest(tool({ destructive: true }), { tool: 'x', args: {} }, { role: 'owner' }).risk, 'destructive');
  });

  it('matches tool arguments, so a database tool cannot carry the DROP past a command rule', () => {
    const p = policy({ version: 1, rules: [{ id: 'no-drop', match: { command: '(?i)drop table' }, action: 'deny' }] });
    const request = toolRequest(undefined, { tool: 'db_query', args: { sql: 'DROP TABLE users' } }, { role: 'owner' });
    assert.equal(evaluate(p, request).action, 'deny');
  });

  it('env comes from the configured environment and the command, never the model description', () => {
    const p = policy({ version: 1, environment: 'prod', rules: [{ id: 'prod-ask', match: { env: 'production' }, action: 'require_approval' }] });
    assert.equal(evaluate(p, cmd('make', 'owner', { environment: 'production' })).action, 'require_approval');
    const q = policy({ version: 1, rules: [{ id: 'prod-ask', match: { env: 'production' }, action: 'require_approval' }] });
    assert.equal(evaluate(q, cmd('make')).action, 'default');
    assert.equal(evaluate(q, cmd('deploy --env=prod')).action, 'require_approval');
  });

  it('intent comes from the parsed action and the command words', () => {
    const p = policy({ version: 1, rules: [{ id: 'ask-deploy', match: { intent: 'deploy' }, action: 'require_approval' }] });
    assert.equal(evaluate(p, cmd('kubectl apply -f x.yaml', 'owner', { action: 'check' })).action, 'require_approval');
    assert.equal(evaluate(p, cmd('make', 'owner', { action: 'deploy' })).action, 'require_approval');
  });

  it('path and user match', () => {
    const p = policy({ version: 1, rules: [{ id: 'secrets', match: { path: '^[.]env', user: 'slack:T1:U2' }, action: 'deny' }] });
    assert.equal(evaluate(p, cmd('cat .env', 'member', { owner: 'slack:T1:U2' })).action, 'deny');
    assert.equal(evaluate(p, cmd('cat .env', 'member', { owner: 'slack:T1:U3' })).action, 'default');
    assert.equal(evaluate(p, cmd('cat README', 'member', { owner: 'slack:T1:U2' })).action, 'default');
  });
});

describe('grants only lift require_approval rules that name them', () => {
  const p = policy({
    version: 1,
    rules: [
      { id: 'prod-ask', match: { env: 'production' }, action: 'require_approval', unless_grant: 'prod:write' },
      { id: 'prod-admin', match: { env: 'production', intent: 'deploy' }, action: 'require_approval', approvers: ['role:admin'] },
      { id: 'no-drop', match: { command: '(?i)drop' }, action: 'deny' },
    ],
  });
  const holder = (scope: string) => (scope === 'prod:write' ? 'g_000000000001' : undefined);

  it('lifts the rule and reports the use', () => {
    const decision = evaluate(p, cmd('make prod', 'member', { hasGrant: holder }));
    assert.equal(decision.action, 'default');
    assert.deepEqual(decision.action === 'default' && decision.grantsUsed, [{ ruleId: 'prod-ask', scope: 'prod:write', grantId: 'g_000000000001' }]);
  });

  it('does not lift a rule that does not name it', () => {
    const decision = evaluate(p, cmd('./deploy.sh prod', 'member', { action: 'deploy', hasGrant: holder }));
    assert.equal(decision.action, 'require_approval');
    assert.deepEqual(decision.action === 'require_approval' && decision.ruleIds, ['prod-admin']);
  });

  it('never lifts a deny', () => {
    assert.equal(evaluate(p, cmd('psql prod -c "drop table x"', 'member', { hasGrant: holder })).action, 'deny');
  });

  it('a lookup that throws counts as no grant', () => {
    const decision = evaluate(p, cmd('make prod', 'member', { hasGrant: () => { throw new Error('disk'); } }));
    assert.equal(decision.action, 'require_approval');
  });
});

describe('roles and approvers', () => {
  const p = policy({ version: 1, roles: { 'slack:T1:U9': 'admin', 'api:key_x': 'owner', '77': 'viewer' }, rules: [] });
  const team = { roleOf: (id: string) => (id === 'dev-admin' ? ('admin' as const) : id === 'dev-member' ? ('member' as const) : undefined) };

  it('resolves each kind of owner', () => {
    assert.equal(resolveRole(42, p, team), 'owner');
    assert.equal(resolveRole(77, p, team), 'viewer');
    assert.equal(resolveRole('dashboard:local', p, team), 'owner');
    assert.equal(resolveRole('slack:T1:U2', p, team), 'member');
    assert.equal(resolveRole('slack:T1:U9', p, team), 'admin');
    assert.equal(resolveRole('dev-admin', p, team), 'admin');
    assert.equal(resolveRole('dev-member', p, team), 'member');
    assert.equal(resolveRole('webhook:abc', p, team), 'system');
  });

  it('an API key is never a person, whatever the roles map says', () => {
    assert.equal(resolveRole('api:key_x', p, team), 'api');
  });

  it('role:admin is met by an admin or the owner, every set must be met, and no claimer never passes', () => {
    const roleOf = (owner: string | number) => resolveRole(owner, p, team);
    const check = approverCheck([['role:admin'], []], roleOf);
    assert.ok(check);
    if (check === undefined) return;
    assert.equal(check('dev-admin'), true);
    assert.equal(check(42), true);
    assert.equal(check('dev-member'), false);
    assert.equal(check('api:key_x'), false);
    assert.equal(check(undefined), false);
    const both = approverCheck([['role:admin'], ['user:dev-admin']], roleOf);
    assert.equal(both?.('dev-admin'), true);
    assert.equal(both?.(42), false);
    assert.equal(approverCheck([[], []], roleOf), undefined);
  });
});
