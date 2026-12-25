import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPurchaseApproval, parsePurchase, purchaseIdOf } from './purchaseCard';
import { ACTION_APPROVE, ACTION_DENY, APPROVAL_CATEGORY, CATEGORIES, PURCHASE_CATEGORY, approvalData, createActionRouter, parseResponse } from './notificationActions';
import { createNotifier, type NotificationApi } from './notifications';

// Part 3 feature 179: purchase cards, exactly as packages/daemon purchases.ts words them.

const ID = 'pur_' + 'Ab3_x-'.repeat(3).slice(0, 16);
const COMMAND = 'purchase ' + ID;
const card = (message: string, reasons = ['it spends money: 49.00 USD to cloud-host', 'a purchase is approved only in the Vigyl app']) =>
  ({ command: COMMAND, message, reasons });

test('a purchase is recognised by its command alone', () => {
  assert.equal(purchaseIdOf(COMMAND), ID);
  assert.equal(isPurchaseApproval({ command: COMMAND }), true);
  for (const other of ['purchase', 'purchase pur_short', 'rm -rf build', 'purchase ' + ID + ' now', ' purchase ' + ID, undefined]) {
    assert.equal(isPurchaseApproval(other === undefined ? {} : { command: other }), false, String(other));
  }
});

test('item, amount with currency, payee, reason and incident', () => {
  const details = parsePurchase(card('Pay 49.00 USD to cloud-host for 2 extra build runners. Reason: queue is 40 min long (incident INC-42).'));
  assert.deepEqual(details, {
    purchaseId: ID, amount: '49.00 USD', currency: 'USD', payee: 'cloud-host',
    item: '2 extra build runners', reason: 'queue is 40 min long', incident: 'INC-42',
  });
  const none = parsePurchase(card('Pay 49.00 USD to cloud-host for a runner. Reason: faster builds.'));
  assert.equal(none?.incident, undefined);
  assert.equal(none?.reason, 'faster builds');
  const yen = parsePurchase({ command: COMMAND, message: 'Pay 500 JPY to tokyo-dc for a rack hour. Reason: test.', reasons: [] });
  assert.equal(yen?.amount, '500 JPY');
});

test('ambiguous or contradicting text is not read: the card falls back to the raw text', () => {
  // The marker twice: the split could go either way.
  assert.equal(parsePurchase(card('Pay 49.00 USD to cloud-host for a. Reason: b. Reason: c.')), null);
  // The reason line names another amount or payee.
  assert.equal(parsePurchase(card('Pay 49.00 USD to cloud-host for x. Reason: y.', ['it spends money: 4900.00 USD to cloud-host'])), null);
  assert.equal(parsePurchase(card('Pay 49.00 USD to cloud-host for x. Reason: y.', ['it spends money: 49.00 USD to other-host'])), null);
  for (const bad of ['Pay 49 dollars to cloud-host for x. Reason: y.', 'Pay 49.00 USD to Cloud Host for x. Reason: y.', 'Pay 49.00 USD to cloud-host for x. Reason: y', 'Delete the build folder.']) {
    assert.equal(parsePurchase(card(bad)), null, bad);
  }
  assert.equal(parsePurchase({ command: 'rm -rf build', message: 'Pay 49.00 USD to cloud-host for x. Reason: y.' }), null);
});

test('a purchase notification has Deny only, and its data marks it a purchase', async () => {
  const category = CATEGORIES.find(c => c.identifier === PURCHASE_CATEGORY)!;
  assert.deepEqual(category.actions.map(a => a.identifier), [ACTION_DENY]);
  assert.deepEqual(approvalData('ap-1', true), { vigyl: 'approval', approvalId: 'ap-1', purchase: true });
  assert.deepEqual(approvalData('ap-1'), { vigyl: 'approval', approvalId: 'ap-1' });

  const requests: Parameters<NotificationApi['scheduleNotificationAsync']>[0][] = [];
  const api: NotificationApi = {
    setNotificationHandler() {},
    async getPermissionsAsync() { return { granted: true, canAskAgain: true }; },
    async requestPermissionsAsync() { return { granted: true, canAskAgain: true }; },
    async scheduleNotificationAsync(request) { requests.push(request); return 'n'; },
    async setNotificationChannelAsync() { return null; },
  };
  const notifier = createNotifier(api, { approvalActions: true });
  await notifier.init();
  await notifier.handle({ kind: 'approval', key: 'approval:ap-1', command: COMMAND, message: 'Pay', purchase: true });
  await notifier.handle({ kind: 'approval', key: 'approval:ap-2', command: 'rm -rf build', message: 'Delete' });
  const [purchase, plain] = requests.map(r => r.content as { categoryIdentifier?: string; data?: unknown });
  assert.equal(purchase?.categoryIdentifier, PURCHASE_CATEGORY);
  assert.deepEqual(purchase?.data, { vigyl: 'approval', approvalId: 'ap-1', purchase: true });
  assert.equal(plain?.categoryIdentifier, APPROVAL_CATEGORY);
});

function response(actionIdentifier: string, data: unknown, identifier = 'n-1') {
  return { actionIdentifier, notification: { date: 1, request: { identifier, content: { data } } } };
}

test('Approve on a purchase notification only opens it, even when forged or not yet loaded', () => {
  // The data says purchase: whatever the action, never a confirmation.
  assert.deepEqual(parseResponse(response(ACTION_APPROVE, approvalData('ap-1', true))), { kind: 'open_approval', approvalId: 'ap-1' });
  assert.deepEqual(parseResponse(response(ACTION_APPROVE, approvalData('ap-1'))), { kind: 'approve', approvalId: 'ap-1' });

  const calls: string[] = [];
  const router = createActionRouter({
    // The phone holds this approval and knows it is a purchase.
    findApproval: (id) => (id === 'ap-1' ? { entryId: 'e-1', purchase: true } : id === 'ap-2' ? { entryId: 'e-2' } : null),
    connected: () => true,
    deny: (entryId, approvalId) => { calls.push('deny ' + entryId + ' ' + approvalId); return true; },
    focusApproval: (approvalId, confirm) => { calls.push('focus ' + approvalId + (confirm ? ' confirm' : '')); },
    refresh: () => {},
  });
  // Old-style data without the mark (a notification posted before the mark existed).
  assert.equal(router.handle(response(ACTION_APPROVE, approvalData('ap-1'), 'n-a')), 'opened');
  assert.equal(router.handle(response(ACTION_APPROVE, approvalData('ap-1', true), 'n-b')), 'opened');
  assert.equal(router.handle(response(ACTION_APPROVE, approvalData('ap-2'), 'n-c')), 'opened_for_confirmation');
  // Deny a purchase from the shade: spends nothing, allowed.
  assert.equal(router.handle(response(ACTION_DENY, approvalData('ap-1', true), 'n-d')), 'denied');
  assert.deepEqual(calls, ['focus ap-1', 'focus ap-1', 'focus ap-2 confirm', 'deny e-1 ap-1']);
});
