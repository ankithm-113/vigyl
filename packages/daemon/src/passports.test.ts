import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AgentKeyStore } from './agent-identity';
import { PassportStore, combineWithPolicy, evaluatePassport, issuePassport, verifyPassport, type Passport, type PassportDecision } from './passports';
import { commandRequest, evaluate, parsePolicy, toolRequest, type PolicyDecision, type PolicyRequest } from './policy';
import type { McpTool } from './mcp-guy';

let workspace: string;
let keys: AgentKeyStore;
let now: Date;
let store: PassportStore;

const AGENT = 'agent:custom.deployer';

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-passport-'));
  keys = new AgentKeyStore(workspace);
  now = new Date('2026-12-25T10:00:00.000Z');
  store = new PassportStore(workspace, () => [keys.issuer().publicKey], { now: () => now });
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function cmd(command: string, isDestructive = false): PolicyRequest {
  return commandRequest({ command, action: 'exec', isDestructive }, { role: 'owner', at: now });
}

function tool(name: string, readOnly: boolean, destructive = false): PolicyRequest {
  const definition: McpTool = { name, description: '', serverId: 's', inputSchema: {}, readOnly, destructive };
  return toolRequest(definition, { tool: name, args: { repo: 'web' } }, { role: 'owner', at: now });
}

function issue(overrides: Partial<Parameters<typeof issuePassport>[0]> = {}): Passport {
  const passport = issuePassport({ agent: AGENT, risks: ['read', 'write'], maxAutonomy: 'standard', days: 30, ...overrides }, keys.issuer(), now);
  store.install(passport);
  return passport;
}

const STRICTNESS: Record<PolicyDecision['action'], number> = { default: 0, allow_only: 0, require_approval: 1, deny: 2 };

describe('issuing and verifying', () => {
  it('signs a passport that verifies, and refuses a tampered or foreign one', () => {
    const passport = issue();
    assert.ok(verifyPassport(passport, [keys.issuer().publicKey]).ok);
    // Widening the risks without re-signing breaks the signature.
    const widened = { ...passport, risks: ['read', 'write', 'destructive'] };
    assert.equal(verifyPassport(widened, [keys.issuer().publicKey]).ok, false);
    // Signed by a key this server does not trust.
    const stranger = new AgentKeyStore(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-passport-other-')));
    const foreign = issuePassport({ agent: AGENT, risks: ['read', 'write', 'destructive'], maxAutonomy: 'standard', days: 30 }, stranger.issuer(), now);
    assert.equal(verifyPassport(foreign, [keys.issuer().publicKey]).ok, false);
    assert.throws(() => store.install(foreign), /does not trust/);
    // Trusted once the operator lists that issuer.
    assert.ok(verifyPassport(foreign, [keys.issuer().publicKey, stranger.issuer().publicKey]).ok);
  });

  it('refuses a bad pattern, a bad agent and a bad lifetime at issue time', () => {
    assert.throws(() => issuePassport({ agent: AGENT, risks: ['read'], maxAutonomy: 'standard', days: 30, requests: ['(a+)+$'] }, keys.issuer(), now));
    assert.throws(() => issuePassport({ agent: 'root', risks: ['read'], maxAutonomy: 'standard', days: 30 }, keys.issuer(), now));
    assert.throws(() => issuePassport({ agent: AGENT, risks: ['read'], maxAutonomy: 'standard', days: 0 }, keys.issuer(), now));
    assert.throws(() => issuePassport({ agent: AGENT, risks: ['everything'], maxAutonomy: 'standard', days: 1 }, keys.issuer(), now));
  });
});

describe('a passport only restricts', () => {
  it('denies what it does not list', () => {
    issue({ risks: ['read', 'write'], tools: ['github_*'], requests: ['^kubectl get', '^github_'] });
    const state = store.state(AGENT);
    assert.equal(state.status, 'valid');
    assert.equal(evaluatePassport(AGENT, state, cmd('kubectl get pods')).action, 'default');
    assert.equal(evaluatePassport(AGENT, state, cmd('rm -rf /srv/app', true)).action, 'deny', 'destructive is not listed');
    assert.equal(evaluatePassport(AGENT, state, cmd('npm install')).action, 'deny', 'no request pattern matches');
    assert.equal(evaluatePassport(AGENT, state, tool('github_list_issues', true)).action, 'default');
    assert.equal(evaluatePassport(AGENT, state, tool('slack_post', false)).action, 'deny', 'tool not listed');
  });

  it('never lifts a policy deny or a policy approval, however wide the passport', () => {
    issue({ risks: ['read', 'write', 'destructive'], maxAutonomy: 'standard' });
    const state = store.state(AGENT);
    const parsed = parsePolicy({
      version: 1,
      rules: [
        { id: 'no-drop', match: { command: 'drop table' }, action: 'deny' },
        { id: 'ask-deploy', match: { intent: 'deploy' }, action: 'require_approval' },
      ],
    });
    assert.ok(parsed.ok);
    if (!parsed.ok) return;
    const drop = cmd('psql -c "drop table users"', true);
    const deploy = cmd('kubectl apply -f deploy.yaml');
    assert.equal(combineWithPolicy(evaluate(parsed.policy, drop), evaluatePassport(AGENT, state, drop)).action, 'deny');
    assert.equal(combineWithPolicy(evaluate(parsed.policy, deploy), evaluatePassport(AGENT, state, deploy)).action, 'require_approval');
  });

  it('is never weaker than the policy alone, for every combination', () => {
    const policies: PolicyDecision[] = [
      { action: 'default', grantsUsed: [] },
      { action: 'allow_only', ruleId: 'a', grantsUsed: [] },
      { action: 'require_approval', ruleId: 'r', ruleIds: ['r'], reasons: ['policy'], approvers: [['role:admin']], grantsUsed: [] },
      { action: 'deny', ruleId: 'd', message: 'no' },
    ];
    const passports: PassportDecision[] = [
      { action: 'default' },
      { action: 'require_approval', ruleId: 'passport:p', reason: 'passport' },
      { action: 'deny', ruleId: 'passport:p', message: 'no' },
    ];
    for (const policy of policies) {
      for (const passport of passports) {
        const combined = combineWithPolicy(policy, passport);
        assert.ok(STRICTNESS[combined.action] >= STRICTNESS[policy.action], policy.action + ' + ' + passport.action);
        assert.ok(STRICTNESS[combined.action] >= STRICTNESS[passport.action], policy.action + ' + ' + passport.action);
        if (policy.action === 'require_approval' && combined.action === 'require_approval') {
          // The policy's approver restriction survives.
          assert.deepEqual(combined.approvers[0], ['role:admin']);
          assert.ok(combined.reasons.includes('policy'));
        }
      }
    }
  });

  it('read_only and supervised autonomy restrict non-read work', () => {
    issue({ risks: ['read', 'write'], maxAutonomy: 'supervised' });
    assert.equal(evaluatePassport(AGENT, store.state(AGENT), cmd('npm install')).action, 'require_approval');
    assert.equal(evaluatePassport(AGENT, store.state(AGENT), cmd('ls -la')).action, 'default');
    issue({ risks: ['read', 'write'], maxAutonomy: 'read_only' });
    assert.equal(evaluatePassport(AGENT, store.state(AGENT), cmd('npm install')).action, 'deny');
  });

  it('an agent with no passport is unchanged', () => {
    assert.equal(store.state(AGENT).status, 'none');
    assert.equal(evaluatePassport(AGENT, store.state(AGENT), cmd('rm -rf build', true)).action, 'default');
  });
});

describe('revoked, expired or broken passports make the agent read-only', () => {
  it('after revocation', () => {
    const passport = issue({ risks: ['read', 'write', 'destructive'] });
    assert.equal(store.revoke(AGENT), passport.id);
    const state = store.state(AGENT);
    assert.equal(state.status, 'revoked');
    assert.equal(evaluatePassport(AGENT, state, cmd('npm install')).action, 'deny');
    assert.equal(evaluatePassport(AGENT, state, cmd('ls')).action, 'default');
  });

  it('after expiry', () => {
    issue({ days: 1 });
    now = new Date(now.getTime() + 86_400_000);
    const state = store.state(AGENT);
    assert.equal(state.status, 'expired');
    assert.equal(evaluatePassport(AGENT, state, tool('github_create_issue', false)).action, 'deny');
    assert.equal(evaluatePassport(AGENT, state, tool('github_list_issues', true)).action, 'default');
  });

  it('when the file is edited, unreadable or for another agent', () => {
    const passport = issue();
    const file = store.fileFor(AGENT);
    fs.writeFileSync(file, JSON.stringify({ ...passport, max_autonomy: 'standard', risks: ['read', 'write', 'destructive'] }));
    assert.equal(store.state(AGENT).status, 'invalid');
    assert.equal(evaluatePassport(AGENT, store.state(AGENT), cmd('npm install')).action, 'deny');
    fs.writeFileSync(file, 'not json');
    assert.equal(store.state(AGENT).status, 'invalid');
    // A genuine passport for another agent copied into this agent's file.
    const other = issuePassport({ agent: 'agent:executor', risks: ['read', 'write', 'destructive'], maxAutonomy: 'standard', days: 30 }, keys.issuer(), now);
    fs.writeFileSync(file, JSON.stringify(other));
    assert.equal(store.state(AGENT).status, 'invalid');
  });

  it('a new passport replaces a revoked one', () => {
    issue();
    store.revoke(AGENT);
    issue({ risks: ['read'] });
    assert.equal(store.state(AGENT).status, 'valid');
  });

  it('writes passport files owner-only', { skip: process.platform === 'win32' }, () => {
    issue();
    store.revoke(AGENT);
    for (const name of fs.readdirSync(store.dir)) assert.equal(fs.statSync(path.join(store.dir, name)).mode & 0o777, 0o600, name);
  });
});
