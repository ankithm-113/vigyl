import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ApprovalStore, type StepUpRequirement, type TwoPersonRequirement } from './hitl';
import { StepUpConfigSchema, matchStepUp } from './step-up';
import type { ParsedCommand } from './supervisor';
import { parseClientMessage } from './ws-server';

const PARSED: ParsedCommand = { action: 'exec', target: 'db', command: 'rm -rf /srv/data', isDestructive: true, description: 'Delete the data.', requiresApproval: true };

/** A fake second factor: one good code per claimer, usable once. */
function codes(good: Record<string, string>): { verifyTotp: (claimer: string | number, code: string) => boolean; used: string[] } {
  const used: string[] = [];
  return {
    used,
    verifyTotp: (claimer, code) => {
      const ok = good[String(claimer)] === code && !used.includes(String(claimer) + code);
      if (ok) used.push(String(claimer) + code);
      return ok;
    },
  };
}

function stepUp(factor: StepUpRequirement['factor'], good: Record<string, string> = {}): StepUpRequirement {
  return { ruleId: 'destructive', factor, verifyTotp: codes(good).verifyTotp };
}

const STEP_UP_PAIR: TwoPersonRequirement = { ruleId: 'step-up:destructive', timeoutMs: 60_000, source: 'step_up' };

describe('matchStepUp', () => {
  it('matches by risk, command glob or tool glob, and not when disabled', () => {
    const config = StepUpConfigSchema.parse({
      rules: [
        { id: 'destructive', min_risk: 'destructive', factor: 'totp' },
        { id: 'prod-deploys', commands: ['kubectl * --context prod*'], factor: 'either' },
        { id: 'db-writes', tools: ['db_*'], factor: 'second_approver' },
      ],
    });
    assert.equal(matchStepUp(config, { kind: 'command', subject: 'rm -rf x', risk: 'destructive' })?.ruleId, 'destructive');
    assert.equal(matchStepUp(config, { kind: 'command', subject: 'kubectl apply -f a.yaml --context prod-eu', risk: 'write' })?.factor, 'either');
    assert.equal(matchStepUp(config, { kind: 'tool', subject: 'db_execute', risk: 'write' })?.factor, 'second_approver');
    assert.equal(matchStepUp(config, { kind: 'command', subject: 'npm install', risk: 'write' }), undefined);
    assert.equal(matchStepUp({ ...config, enabled: false }, { kind: 'command', subject: 'rm -rf x', risk: 'destructive' }), undefined);
    assert.equal(matchStepUp(undefined, { kind: 'command', subject: 'rm -rf x', risk: 'destructive' }), undefined);
  });

  it('refuses a rule that matches nothing', () => {
    assert.equal(StepUpConfigSchema.safeParse({ rules: [{ factor: 'totp' }] }).success, false);
  });
});

describe('a TOTP step-up approval', () => {
  it('cannot be claimed without the code, and stays pending', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(PARSED, ['destructive'], 'phone-a', [], undefined, undefined, stepUp('totp', { 'phone-a': '123456' }));
    assert.deepEqual(store.claim(approval.id, 'phone-a'), { ok: false, failure: 'step_up' });
    assert.deepEqual(store.claim(approval.id, 'phone-a', { totp: '000000' }), { ok: false, failure: 'step_up' });
    assert.ok(store.peek(approval.id), 'still pending after refusals');
    const claimed = store.claim(approval.id, 'phone-a', { totp: '123456' });
    assert.ok(claimed.ok);
    assert.equal(claimed.ok && claimed.stepUp, 'totp');
    assert.equal(store.peek(approval.id), undefined);
  });

  it('does not let someone else spend or use a code', () => {
    const factor = codes({ 'phone-a': '123456', 'phone-b': '654321' });
    const store = new ApprovalStore(300);
    const approval = store.create(PARSED, ['destructive'], 'phone-a', [], undefined, undefined, { ruleId: 'r', factor: 'totp', verifyTotp: factor.verifyTotp });
    // phone-b is not the requester or a delegate: refused before its code is looked at.
    assert.deepEqual(store.claim(approval.id, 'phone-b', { totp: '654321' }), { ok: false, failure: 'wrong_owner' });
    assert.deepEqual(factor.used, []);
    // phone-a with phone-b's code: wrong.
    assert.deepEqual(store.claim(approval.id, 'phone-a', { totp: '654321' }), { ok: false, failure: 'step_up' });
    assert.ok(store.claim(approval.id, 'phone-a', { totp: '123456' }).ok);
  });

  it('an API key can never claim, code or not', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(PARSED, ['destructive'], 'api:key_x', [], undefined, undefined, stepUp('totp', { 'api:key_x': '123456' }));
    assert.equal(store.claim(approval.id, 'api:key_x', { totp: '123456' }).ok, false);
  });

  it('refuses when no verifier was attached, whatever the code', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(PARSED, ['destructive'], 'phone-a', [], undefined, undefined, { ruleId: 'r', factor: 'totp' });
    assert.deepEqual(store.claim(approval.id, 'phone-a', { totp: '123456' }), { ok: false, failure: 'step_up' });
  });
});

describe('a second_approver or either step-up approval', () => {
  const delegates = [{ owner: 'phone-b' }, { owner: 'phone-c' }];

  it('second_approver needs two people other than the requester; a code does not help', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(PARSED, ['destructive'], 'phone-a', delegates, undefined, STEP_UP_PAIR, stepUp('second_approver', { 'phone-b': '123456' }));
    assert.equal(store.claim(approval.id, 'phone-b', { totp: '123456' }).ok, false);
    const second = store.claim(approval.id, 'phone-c');
    assert.ok(second.ok, 'the code was ignored; phone-b gave the first yes, phone-c the second');
  });

  it('either: a valid code from someone allowed finishes it in one step', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(PARSED, ['destructive'], 'phone-a', delegates, undefined, STEP_UP_PAIR, stepUp('either', { 'phone-a': '123456' }));
    const claimed = store.claim(approval.id, 'phone-a', { totp: '123456' });
    assert.ok(claimed.ok);
  });

  it('either: without a code it takes two people', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(PARSED, ['destructive'], 'phone-a', delegates, undefined, STEP_UP_PAIR, stepUp('either'));
    assert.deepEqual(store.claim(approval.id, 'phone-a'), { ok: false, failure: 'requester' });
    const first = store.claim(approval.id, 'phone-b');
    assert.equal(first.ok === false && first.failure, 'partial');
    assert.ok(store.claim(approval.id, 'phone-c').ok);
  });

  it('either: a wrong code is refused and leaves it pending', () => {
    const store = new ApprovalStore(300);
    const approval = store.create(PARSED, ['destructive'], 'phone-a', delegates, undefined, STEP_UP_PAIR, stepUp('either', { 'phone-a': '123456' }));
    assert.deepEqual(store.claim(approval.id, 'phone-a', { totp: '111111' }), { ok: false, failure: 'step_up' });
    assert.ok(store.peek(approval.id));
  });

  it("either never lets a code replace the operator's own two-person rule", () => {
    const store = new ApprovalStore(300);
    const operatorRule: TwoPersonRequirement = { ruleId: 'prod-two', timeoutMs: 60_000 };
    const approval = store.create(PARSED, ['destructive'], 'phone-a', delegates, undefined, operatorRule, stepUp('either', { 'phone-a': '123456' }));
    assert.deepEqual(store.claim(approval.id, 'phone-a', { totp: '123456' }), { ok: false, failure: 'requester' });
  });

  it('totp on top of the operator two-person rule: each approver needs a code', () => {
    const store = new ApprovalStore(300);
    const operatorRule: TwoPersonRequirement = { ruleId: 'prod-two', timeoutMs: 60_000 };
    const approval = store.create(PARSED, ['destructive'], 'phone-a', delegates, undefined, operatorRule, stepUp('totp', { 'phone-b': '222222', 'phone-c': '333333' }));
    assert.deepEqual(store.claim(approval.id, 'phone-b'), { ok: false, failure: 'step_up' });
    const first = store.claim(approval.id, 'phone-b', { totp: '222222' });
    assert.equal(first.ok === false && first.failure, 'partial');
    const noCode = store.claim(approval.id, 'phone-c');
    assert.equal(noCode.ok === false && noCode.failure, 'step_up');
    assert.ok(store.claim(approval.id, 'phone-c', { totp: '333333' }).ok);
  });
});

describe('the approve frame carries the code', () => {
  it('accepts exactly six digits and nothing else', () => {
    const frame = (payload: Record<string, unknown>): string => JSON.stringify({ id: 'm1', type: 'approve', payload: { approvalId: 'a1', ...payload } });
    assert.deepEqual(parseClientMessage(frame({ totp: '123456' })).message?.payload, { approvalId: 'a1', totp: '123456' });
    assert.deepEqual(parseClientMessage(frame({})).message?.payload, { approvalId: 'a1' });
    for (const bad of ['12345', '1234567', 'abcdef', 123456, ' 123456']) {
      assert.ok(parseClientMessage(frame({ totp: bad })).reason, String(bad));
    }
    // A deny frame never carries one.
    assert.deepEqual(parseClientMessage(JSON.stringify({ id: 'm2', type: 'deny', payload: { approvalId: 'a1', totp: '123456' } })).message?.payload, { approvalId: 'a1' });
  });
});
