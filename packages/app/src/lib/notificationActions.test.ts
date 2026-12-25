import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_APPROVE, ACTION_DENY, ACTION_HEALTH, ACTION_OPEN, ACTION_REFRESH, APPROVAL_CATEGORY, CATEGORIES, DEFAULT_ACTION, PENDING_DENY_MS,
  STATUS_CATEGORY, approvalData, createActionRouter, parseResponse, registerCategories, STATUS_DATA,
  type ActionRouterDeps,
} from './notificationActions';

function response(actionIdentifier: string, data: unknown, identifier = 'n-1', date = 1) {
  return { actionIdentifier, notification: { date, request: { identifier, content: { data } } } };
}

function deps(overrides: Partial<ActionRouterDeps> & { approvals?: Map<string, string> } = {}) {
  const calls: string[] = [];
  const approvals = overrides.approvals ?? new Map([['ap-1', 'entry-1']]);
  let connected = true;
  let clock = 1_000;
  const value: ActionRouterDeps = {
    findApproval: (id) => (approvals.has(id) ? { entryId: approvals.get(id)! } : null),
    connected: () => connected,
    deny: (entryId, approvalId) => { calls.push('deny ' + entryId + ' ' + approvalId); return true; },
    focusApproval: (approvalId, confirm) => { calls.push('focus ' + approvalId + (confirm ? ' confirm' : '')); },
    refresh: () => { calls.push('refresh'); },
    now: () => clock,
    ...overrides,
  };
  return {
    value, calls, approvals,
    setConnected: (v: boolean) => { connected = v; },
    advance: (ms: number) => { clock += ms; },
  };
}

test('categories: Deny and Approve on phone both open the app; status has three read-only actions', async () => {
  const approval = CATEGORIES.find(c => c.identifier === APPROVAL_CATEGORY)!;
  assert.deepEqual(approval.actions.map(a => a.identifier), [ACTION_DENY, ACTION_APPROVE]);
  assert.ok(approval.actions.every(a => a.options?.opensAppToForeground === true));
  assert.equal(approval.actions.find(a => a.identifier === ACTION_APPROVE)?.buttonTitle, 'Approve on phone');
  const status = CATEGORIES.find(c => c.identifier === STATUS_CATEGORY)!;
  // Part 2 (feature 69): refresh, open and the allow-listed health check, no more than three.
  assert.deepEqual(status.actions.map(a => a.identifier), [ACTION_REFRESH, ACTION_OPEN, ACTION_HEALTH]);
  assert.ok(CATEGORIES.every(c => c.actions.every(a => !('textInput' in a))));

  const registered: string[] = [];
  assert.equal(await registerCategories({ setNotificationCategoryAsync: async (id) => { registered.push(id); } }), true);
  // Part 3 (166): the glance category, one read-only action (glance.test.ts).
  // Part 3 (179): the purchase category, Deny only (purchaseCard.test.ts).
  assert.deepEqual(registered, [APPROVAL_CATEGORY, 'vigyl.approval.purchase', STATUS_CATEGORY, 'vigyl.glance']);
  assert.equal(await registerCategories({ setNotificationCategoryAsync: async () => { throw new Error('no native'); } }), false);
});

test('a notification carries only the approval id', () => {
  assert.deepEqual(approvalData('ap-1'), { vigyl: 'approval', approvalId: 'ap-1' });
  assert.deepEqual({ ...STATUS_DATA }, { vigyl: 'status' });
});

test('parseResponse reads only our own, well-formed data', () => {
  assert.deepEqual(parseResponse(response(ACTION_APPROVE, approvalData('ap-1'))), { kind: 'approve', approvalId: 'ap-1' });
  assert.deepEqual(parseResponse(response(ACTION_DENY, approvalData('ap-1'))), { kind: 'deny', approvalId: 'ap-1' });
  assert.deepEqual(parseResponse(response(DEFAULT_ACTION, approvalData('ap-1'))), { kind: 'open_approval', approvalId: 'ap-1' });
  assert.deepEqual(parseResponse(response(ACTION_REFRESH, STATUS_DATA)), { kind: 'refresh' });
  assert.deepEqual(parseResponse(response(DEFAULT_ACTION, STATUS_DATA)), { kind: 'open' });
  assert.deepEqual(parseResponse(response(ACTION_OPEN, STATUS_DATA)), { kind: 'open' });
  assert.deepEqual(parseResponse(response(ACTION_HEALTH, STATUS_DATA)), { kind: 'check', check: 'health' });
  // The health action on an approval notification is not ours.
  assert.equal(parseResponse(response(ACTION_HEALTH, approvalData('ap-1'))), null);
  for (const bad of [
    response(ACTION_APPROVE, { vigyl: 'approval', approvalId: 'a b' }),
    response(ACTION_APPROVE, { vigyl: 'approval', approvalId: 'x'.repeat(200) }),
    response(ACTION_APPROVE, { vigyl: 'approval' }),
    response(ACTION_REFRESH, approvalData('ap-1')),
    response(ACTION_DENY, STATUS_DATA),
    response('some.other.action', approvalData('ap-1')),
    response(ACTION_DENY, null),
    null, 'text', { actionIdentifier: 3 },
  ]) assert.equal(parseResponse(bad), null);
});

test('Approve never decides: it brings the approval up and asks for the biometric prompt', () => {
  const d = deps();
  const router = createActionRouter(d.value);
  assert.equal(router.handle(response(ACTION_APPROVE, approvalData('ap-1'))), 'opened_for_confirmation');
  assert.deepEqual(d.calls, ['focus ap-1 confirm']);
  // Even with no connection it only asks; the modal waits for the connection.
  d.setConnected(false);
  router.handle(response(ACTION_APPROVE, approvalData('ap-1'), 'n-2'));
  assert.deepEqual(d.calls, ['focus ap-1 confirm', 'focus ap-1 confirm']);
  assert.ok(!d.calls.some(call => call.startsWith('deny')));
});

test('Deny goes through the deny path for the right entry while the device is connected', () => {
  const d = deps();
  const router = createActionRouter(d.value);
  assert.equal(router.handle(response(ACTION_DENY, approvalData('ap-1'))), 'denied');
  assert.deepEqual(d.calls, ['deny entry-1 ap-1']);
  assert.deepEqual(router.pending(), []);
});

test('Deny without the authenticated connection sends nothing; it is sent once connected, within the window', () => {
  const d = deps();
  d.setConnected(false);
  const router = createActionRouter(d.value);
  assert.equal(router.handle(response(ACTION_DENY, approvalData('ap-1'))), 'deny_queued');
  assert.deepEqual(d.calls, ['focus ap-1']);
  assert.equal(router.retry(), 0);
  assert.deepEqual(router.pending(), ['ap-1']);
  d.setConnected(true);
  assert.equal(router.retry(), 1);
  assert.deepEqual(d.calls, ['focus ap-1', 'deny entry-1 ap-1']);
  assert.equal(router.retry(), 0);
});

test('a queued Deny is dropped after the window, and an approval this phone does not hold is never denied', () => {
  const d = deps({ approvals: new Map() });
  const router = createActionRouter(d.value);
  assert.equal(router.handle(response(ACTION_DENY, approvalData('ap-9'))), 'deny_queued');
  d.advance(PENDING_DENY_MS + 1);
  d.approvals.set('ap-9', 'entry-9');
  assert.equal(router.retry(), 0);
  assert.deepEqual(router.pending(), []);
  assert.ok(!d.calls.some(call => call.startsWith('deny')));
});

test('a refused deny (nothing sent) stays queued', () => {
  const d = deps({ deny: () => false });
  const router = createActionRouter(d.value);
  assert.equal(router.handle(response(ACTION_DENY, approvalData('ap-1'))), 'deny_queued');
  assert.deepEqual(router.pending(), ['ap-1']);
});

test('the same tap reported twice (cold start and listener) is handled once', () => {
  const d = deps();
  const router = createActionRouter(d.value);
  const tap = response(ACTION_DENY, approvalData('ap-1'), 'n-1', 5);
  assert.equal(router.handle(tap), 'denied');
  assert.equal(router.handle(tap), 'duplicate');
  assert.deepEqual(d.calls, ['deny entry-1 ap-1']);
});

test('refresh is read-only; unknown responses do nothing', () => {
  const d = deps();
  const router = createActionRouter(d.value);
  assert.equal(router.handle(response(ACTION_REFRESH, STATUS_DATA)), 'refreshed');
  assert.equal(router.handle(response(DEFAULT_ACTION, STATUS_DATA, 'n-2')), 'opened');
  assert.equal(router.handle(response('x', { vigyl: 'other' }, 'n-3')), 'ignored');
  assert.deepEqual(d.calls, ['refresh']);
});

test('the status notification health action runs only the allow-listed health check', () => {
  const d = deps();
  const checks: string[] = [];
  const router = createActionRouter({ ...d.value, runCheck: (check) => { checks.push(check); } });
  assert.equal(router.handle(response(ACTION_HEALTH, STATUS_DATA, 'n-4')), 'checked');
  assert.equal(router.handle(response(ACTION_OPEN, STATUS_DATA, 'n-5')), 'opened');
  assert.deepEqual(checks, ['health']);
  assert.deepEqual(d.calls, []);
});
