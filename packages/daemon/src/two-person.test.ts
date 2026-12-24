import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ApprovalStore, type ApprovalOwner, type TwoPersonRequirement } from './hitl';
import { TwoPersonConfigSchema, globPattern, matchTwoPerson, twoPersonReason, type TwoPersonConfig } from './two-person';
import type { ParsedCommand } from './supervisor';

function command(overrides: Partial<ParsedCommand> = {}): ParsedCommand {
  return {
    action: 'exec',
    target: 'api',
    command: 'kubectl delete pod api-1',
    isDestructive: true,
    description: 'Delete a pod.',
    requiresApproval: true,
    ...overrides,
  };
}

function config(raw: unknown): TwoPersonConfig {
  return TwoPersonConfigSchema.parse(raw);
}

const ADMINS = new Set(['dev-a', 'dev-b', 'dev-c']);
const adminOnly = (claimer: ApprovalOwner | undefined): boolean => claimer !== undefined && ADMINS.has(String(claimer));

function requirement(overrides: Partial<TwoPersonRequirement> = {}): TwoPersonRequirement {
  return { ruleId: 'prod-deletes', timeoutMs: 15 * 60_000, approverCheck: adminOnly, ...overrides };
}

describe('two_person config and matching', () => {
  it('defaults to 15 minutes and refuses a rule that matches nothing', () => {
    assert.equal(config({}).timeout_minutes, 15);
    assert.deepEqual(config({}).rules, []);
    assert.equal(TwoPersonConfigSchema.safeParse({ rules: [{ approver_role: 'admin' }] }).success, false);
    assert.equal(TwoPersonConfigSchema.safeParse({ rules: [{ commands: ['x'], extra: 1 }] }).success, false);
  });

  it('matches command globs over the whole command, case-insensitive, and leaves the rest alone', () => {
    const c = config({ rules: [{ id: 'deletes', commands: ['*kubectl delete*'] }] });
    assert.equal(matchTwoPerson(c, { kind: 'command', subject: 'KUBECTL   delete pod x', risk: 'write' })?.ruleId, 'deletes');
    assert.equal(matchTwoPerson(c, { kind: 'command', subject: 'sudo kubectl delete ns y', risk: 'write' })?.ruleId, 'deletes');
    assert.equal(matchTwoPerson(c, { kind: 'command', subject: 'kubectl get pods', risk: 'write' }), undefined);
    // A command glob never matches a tool, and the reverse.
    assert.equal(matchTwoPerson(c, { kind: 'tool', subject: 'kubectl delete', risk: 'write' }), undefined);
  });

  it('treats glob metacharacters other than * and ? literally', () => {
    assert.equal(globPattern('a.b').test('aXb'), false);
    assert.equal(globPattern('a.b').test('a.b'), true);
    assert.equal(globPattern('rm (x)|y').test('rm (x)|y'), true);
    assert.equal(globPattern('k8s_?cale').test('k8s_scale'), true);
  });

  it('matches tools by name and every destructive request with min_risk', () => {
    const c = config({ rules: [{ tools: ['k8s_*'] }, { id: 'all-destructive', min_risk: 'destructive' }] });
    assert.equal(matchTwoPerson(c, { kind: 'tool', subject: 'k8s_scale', risk: 'write' })?.ruleId, 'rule-1');
    assert.equal(matchTwoPerson(c, { kind: 'tool', subject: 'db_drop', risk: 'destructive' })?.ruleId, 'all-destructive');
    assert.equal(matchTwoPerson(c, { kind: 'command', subject: 'rm -rf build', risk: 'destructive' })?.ruleId, 'all-destructive');
    assert.equal(matchTwoPerson(c, { kind: 'command', subject: 'npm test', risk: 'write' }), undefined);
  });

  it('applies a rule with environments only there: the machine, or the request naming it', () => {
    const rules = [{ commands: ['*deploy*'], environments: ['production'] }];
    assert.equal(matchTwoPerson(config({ rules }), { kind: 'command', subject: 'deploy api', risk: 'write' }), undefined);
    assert.ok(matchTwoPerson(config({ rules, environment: 'Production' }), { kind: 'command', subject: 'deploy api', risk: 'write' }));
    assert.ok(matchTwoPerson(config({ rules }), { kind: 'command', subject: 'deploy api production', risk: 'write' }));
    assert.ok(matchTwoPerson(config({ rules }), { kind: 'command', subject: 'deploy', detail: '{"env":"production"}', risk: 'write' }));
    // A word, not a substring.
    assert.equal(matchTwoPerson(config({ rules }), { kind: 'command', subject: 'deploy preproductions', risk: 'write' }), undefined);
  });

  it('does nothing when disabled', () => {
    assert.equal(matchTwoPerson(config({ enabled: false, rules: [{ min_risk: 'destructive' }] }), { kind: 'command', subject: 'rm x', risk: 'destructive' }), undefined);
    assert.equal(matchTwoPerson(undefined, { kind: 'command', subject: 'rm x', risk: 'destructive' }), undefined);
  });

  it('says why in the request', () => {
    const match = matchTwoPerson(config({ rules: [{ id: 'r', min_risk: 'destructive', approver_role: 'admin' }] }), { kind: 'command', subject: 'rm x', risk: 'destructive' });
    assert.ok(match);
    const reason = twoPersonReason(match);
    assert.match(reason, /two different approvers/);
    assert.match(reason, /admin/);
    assert.match(reason, /15 min/);
  });
});

describe('ApprovalStore two-person claims', () => {
  it('never lets the requester approve, and leaves it pending', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(command(), ['r'], 'dev-a', [], undefined, requirement());
    const claim = store.claim(approval.id, 'dev-a');
    assert.equal(claim.ok, false);
    assert.equal(claim.ok ? '' : claim.failure, 'requester');
    assert.ok(store.peek(approval.id));
  });

  it('records the first yes and does not count the same person twice', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(command(), ['r'], 'telegram-chat', [], undefined, requirement());
    const first = store.claim(approval.id, 'dev-b');
    assert.equal(first.ok, false);
    assert.equal(first.ok ? '' : first.failure, 'partial');
    assert.equal(first.ok ? undefined : first.first?.by, 'dev-b');
    const again = store.claim(approval.id, 'dev-b');
    assert.equal(again.ok ? '' : again.failure, 'same_approver');
    assert.ok(store.peek(approval.id), 'still pending after the repeat');
  });

  it('succeeds with two distinct admins, single use, with both votes', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(command(), ['r'], 7, [], undefined, requirement());
    assert.equal(store.claim(approval.id, 'dev-b').ok, false);
    const second = store.claim(approval.id, 'dev-c');
    assert.equal(second.ok, true);
    assert.deepEqual(second.ok ? second.votes?.map((vote) => vote.by) : [], ['dev-b', 'dev-c']);
    assert.equal(store.claim(approval.id, 'dev-a').ok ? 'ok' : (store.claim(approval.id, 'dev-a') as { failure: string }).failure, 'unknown');
  });

  it('refuses a claimer who fails the role check, an API key and an unnamed caller', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(command(), ['r'], 'dev-a', [], undefined, requirement());
    for (const who of ['member-x', 'api:key1', undefined] as const) {
      const claim = store.claim(approval.id, who);
      assert.equal(claim.ok ? '' : claim.failure, 'wrong_owner', String(who));
    }
    assert.ok(store.peek(approval.id));
    assert.equal(store.peek(approval.id)?.twoPerson?.first, undefined, 'no refused claim counted as a yes');
  });

  it('without a role check, only delegates may approve, and the owner still may not', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(command(), ['r'], 'chat-1', [{ owner: 'app-1' }, { owner: 'app-2' }], undefined, requirement({ approverCheck: undefined }));
    assert.equal(store.claim(approval.id, 'stranger').ok ? '' : 'refused', 'refused');
    assert.equal(store.claim(approval.id, 'chat-1').ok ? '' : 'refused', 'refused');
    assert.equal(store.claim(approval.id, 'app-1').ok, false);
    assert.equal(store.claim(approval.id, 'app-2').ok, true);
  });

  it('still applies a policy approvers check on top', () => {
    const store = new ApprovalStore(300);
    const policyApprovers = (claimer: ApprovalOwner | undefined): boolean => claimer !== 'dev-c';
    const approval = store.create(command(), ['r'], 'chat-1', [], policyApprovers, requirement());
    assert.equal(store.claim(approval.id, 'dev-b').ok, false);
    const claim = store.claim(approval.id, 'dev-c');
    assert.equal(claim.ok ? '' : claim.failure, 'wrong_owner');
    assert.equal(store.claim(approval.id, 'dev-a').ok, true);
  });

  it('drops a first yes whose approver may no longer act', () => {
    const allowed = new Set(['dev-a', 'dev-b', 'dev-c']);
    const store = new ApprovalStore(300);
    const approval = store.create(command(), ['r'], 'chat-1', [], undefined, requirement({ approverCheck: (c) => c !== undefined && allowed.has(String(c)) }));
    assert.equal(store.claim(approval.id, 'dev-a').ok, false);
    allowed.delete('dev-a');
    const claim = store.claim(approval.id, 'dev-b');
    assert.equal(claim.ok ? '' : claim.failure, 'partial', 'dev-b is now the first');
    assert.equal(store.claim(approval.id, 'dev-c').ok, true);
  });

  it('expires fully at its own timeout, partial or not', async () => {
    const store = new ApprovalStore(300);
    const approval = store.create(command(), ['r'], 'chat-1', [], undefined, requirement({ timeoutMs: 30 }));
    assert.ok(approval.expiresAt - approval.requestedAt <= 30);
    assert.equal(store.claim(approval.id, 'dev-a').ok, false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const claim = store.claim(approval.id, 'dev-b');
    assert.equal(claim.ok ? '' : claim.failure, 'expired');
    assert.equal(store.peek(approval.id), undefined);
  });

  it('may be denied by an approver, and is gone after', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(command(), ['r'], 'chat-1', [], undefined, requirement());
    assert.equal(store.claim(approval.id, 'dev-a').ok, false);
    assert.equal(store.deny(approval.id, 'chat-1'), true);
    assert.equal(store.claim(approval.id, 'dev-b').ok ? '' : (store.claim(approval.id, 'dev-b') as { failure: string }).failure, 'unknown');
  });

  it('leaves an approval without a requirement exactly as before', () => {
    const store = new ApprovalStore(300);
    const plain = store.create(command(), ['r'], 'chat-1');
    assert.equal(plain.twoPerson, undefined);
    assert.equal(plain.expiresAt - plain.requestedAt, 300_000);
    assert.equal(store.claim(plain.id, 'someone-else').ok, false);
    const claim = store.claim(plain.id, 'chat-1');
    assert.equal(claim.ok, true);
    assert.equal(claim.ok ? claim.votes : 'x', undefined);
  });
});
