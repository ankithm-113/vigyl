import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseInboxReply, routeInboxAction, waitingCount } from './inboxProtocol';
import { createInboxStore } from '../stores/inboxStore';

// Part 3 feature 167: the app keeps only known fields, keeps the daemon's
// ranking, and routes Approve and Deny to the phone's existing paths only.

const ITEM = {
  id: 'approval:a1', kind: 'approval', title: 'rm -rf build', detail: 'destructive', risk: 'destructive', source: 'commands',
  createdAt: 1, expiresAt: 100, urgency: 90, approvalId: 'a1', actions: ['approve', 'deny'],
};

test('parses an inbox reply, drops junk, keeps the ranking', () => {
  const items = parseInboxReply({
    status: 'inbox',
    items: [
      { ...ITEM, id: 'approval:low', approvalId: 'low', urgency: 10 },
      ITEM,
      { id: 'x', kind: 'nonsense', createdAt: 1, urgency: 1 },
      { ...ITEM, id: 'summary:h1', kind: 'summary', approvalId: undefined, risk: undefined, actions: ['open', 'approve'], urgency: 0 },
      'not an item',
    ],
  });
  assert.ok(items);
  assert.deepEqual(items.map(i => i.id), ['approval:a1', 'approval:low', 'summary:h1']);
  assert.deepEqual(items[2]?.actions, ['open']);
  assert.equal(waitingCount(items), 2);
  assert.equal(parseInboxReply({ status: 'alerts', items: [] }), null);
});

test('approve and deny need an approval id; text is printable and capped', () => {
  const items = parseInboxReply({ status: 'inbox', items: [{ ...ITEM, approvalId: 'bad id with spaces', title: 'a' + String.fromCharCode(27) + '[31m' + 'x'.repeat(500) }] });
  assert.ok(items);
  assert.deepEqual(items[0]?.actions, []);
  assert.equal(items[0]?.title.includes(String.fromCharCode(27)), false);
  assert.ok((items[0]?.title.length ?? 0) <= 120);
});

test('approve only asks (focus with the biometric prompt); deny is the card deny; no card, no action', () => {
  const [item] = parseInboxReply({ status: 'inbox', items: [ITEM] }) ?? [];
  assert.ok(item);
  const found = () => ({ entryId: 'e1' });
  assert.deepEqual(routeInboxAction(item, 'approve', found), { kind: 'focus', approvalId: 'a1', confirm: true });
  assert.deepEqual(routeInboxAction(item, 'deny', found), { kind: 'deny', entryId: 'e1', approvalId: 'a1' });
  assert.equal(routeInboxAction(item, 'approve', () => null).kind, 'unavailable');
  const summary = parseInboxReply({ status: 'inbox', items: [{ ...ITEM, kind: 'summary', actions: ['approve', 'deny', 'open'] }] })?.[0];
  assert.ok(summary);
  assert.equal(routeInboxAction(summary, 'approve', found).kind, 'unavailable');
});

test('the store counts what waits on you for the glance line', () => {
  const store = createInboxStore();
  assert.equal(store.getState().waiting, null);
  store.getState().setItems('w1', parseInboxReply({ status: 'inbox', items: [ITEM] }) ?? []);
  assert.equal(store.getState().waiting, 1);
  store.getState().clear();
  assert.equal(store.getState().waiting, null);
});
