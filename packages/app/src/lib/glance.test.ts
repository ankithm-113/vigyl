import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_GLANCE_REFRESH, GLANCE_ACTIONS, GLANCE_CATEGORY, MAX_GLANCE_CHARS, glanceIntent, glanceLine } from './glance';
import { ACTION_APPROVE, ACTION_DENY, ACTION_HEALTH, CATEGORIES, DEFAULT_ACTION, createActionRouter, parseResponse } from './notificationActions';
import { createStatusNotifier, type StatusNotificationApi, type StatusSnapshot } from './deviceStatus';

// Part 3 feature 166: a watch or a car gets one line and one read-only action.

const UP: StatusSnapshot = { v: 1, server: 'Prod', health: 'up', lastCheck: 1, busy: false, deploy: { active: false, since: null } };

function response(actionIdentifier: string, data: unknown = { vigyl: 'glance' }) {
  return { actionIdentifier, notification: { date: 1, request: { identifier: 'n1', content: { data } } } };
}

test('one short line: health and how many things wait on you', () => {
  assert.equal(glanceLine(UP, 2), 'Up · 2 need you');
  assert.equal(glanceLine(UP, 0), 'Up · all clear');
  assert.equal(glanceLine(UP, null), 'Up');
  assert.equal(glanceLine({ ...UP, health: 'unreachable' }, 5), 'Unreachable');
  assert.equal(glanceLine({ ...UP, deploy: { active: true, since: 1 } }, 1), 'Up · deploying · 1 need you');
  assert.ok(glanceLine(UP, 1e9).length <= MAX_GLANCE_CHARS);
});

test('the glance category carries exactly one action, Refresh, which never opens a decision', () => {
  assert.deepEqual(GLANCE_ACTIONS.map(a => a.identifier), [ACTION_GLANCE_REFRESH]);
  const category = CATEGORIES.find(c => c.identifier === GLANCE_CATEGORY);
  assert.ok(category);
  assert.deepEqual(category.actions.map(a => a.identifier), [ACTION_GLANCE_REFRESH]);
  for (const action of category.actions) assert.equal(new RegExp('approve|deny|run|send', 'i').test(action.buttonTitle + action.identifier), false);
});

test('any tap on a glance notification is a refresh or nothing, even with a forged action or an approval id', () => {
  assert.deepEqual(parseResponse(response(ACTION_GLANCE_REFRESH)), { kind: 'refresh' });
  assert.deepEqual(parseResponse(response(DEFAULT_ACTION)), { kind: 'open' });
  for (const forged of [ACTION_APPROVE, ACTION_DENY, ACTION_HEALTH, 'vigyl.run', '']) {
    assert.equal(parseResponse(response(forged)), null, forged);
    assert.equal(parseResponse(response(forged, { vigyl: 'glance', approvalId: 'tok-1' })), null, forged);
  }
  assert.equal(glanceIntent('vigyl.approve'), null);
});

test('the router does nothing but refresh for a glance tap', () => {
  const calls: string[] = [];
  const router = createActionRouter({
    findApproval: () => ({ entryId: 'e1' }),
    connected: () => true,
    deny: () => { calls.push('deny'); return true; },
    focusApproval: () => { calls.push('focus'); },
    refresh: () => { calls.push('refresh'); },
    runCheck: () => { calls.push('check'); },
  });
  router.handle(response(ACTION_GLANCE_REFRESH));
  router.handle({ ...response(ACTION_APPROVE, { vigyl: 'glance', approvalId: 'tok-1' }), notification: { date: 2, request: { identifier: 'n2', content: { data: { vigyl: 'glance', approvalId: 'tok-1' } } } } });
  assert.deepEqual(calls, ['refresh']);
});

test('in glance mode the status notification is one line in the glance category', async () => {
  const posted: Array<{ body: string; categoryIdentifier: string; data: Record<string, unknown> }> = [];
  const api: StatusNotificationApi = {
    setNotificationChannelAsync: async () => undefined,
    scheduleNotificationAsync: async (request) => {
      posted.push({ body: request.content.body, categoryIdentifier: request.content.categoryIdentifier, data: request.content.data });
      return 'id';
    },
    dismissNotificationAsync: async () => undefined,
  };
  let glance: { waiting: number | null } | null = { waiting: 3 };
  const notifier = createStatusNotifier(api, { category: 'vigyl.status', data: { vigyl: 'status' }, glance: () => glance });
  await notifier.show(UP);
  assert.deepEqual(posted[0], { body: 'Up · 3 need you', categoryIdentifier: GLANCE_CATEGORY, data: { vigyl: 'glance' } });
  glance = null;
  await notifier.show(UP);
  assert.equal(posted[1]?.categoryIdentifier, 'vigyl.status');
});
