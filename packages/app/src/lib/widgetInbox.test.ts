import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_INBOX_COUNT, deriveStatus, inboxLine, parseSnapshot, serializeSnapshot, type StatusInputs } from './deviceStatus';
import { IDLE_AGENTS } from '../stores/connectionStore';

// Part 3 (167/38): the widget's optional inbox count.

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const base = (overrides: Partial<StatusInputs> = {}): StatusInputs => ({
  workspaceName: 'Office server', status: 'connected', agentState: { ...IDLE_AGENTS },
  commands: [], alerts: [], now: NOW, lastSeen: null, ...overrides,
});
const OLD = { v: 1, server: 'Office server', health: 'up', lastCheck: NOW, busy: false, deploy: { active: false, since: null } };

test('an old record without the count still reads, and has no inbox line', () => {
  const snapshot = parseSnapshot(JSON.stringify(OLD));
  assert.ok(snapshot);
  assert.equal('inbox' in snapshot, false);
  assert.equal(inboxLine(snapshot), null);
  // Written back, it stays the old shape.
  assert.equal(serializeSnapshot(snapshot), JSON.stringify(OLD));
});

test('a new record carries the count through write and read', () => {
  for (const count of [0, 1, 7, MAX_INBOX_COUNT, MAX_INBOX_COUNT + 1]) {
    const parsed = parseSnapshot(JSON.stringify({ ...OLD, inbox: count }));
    assert.equal(parsed?.inbox, count, String(count));
    assert.deepEqual(parseSnapshot(serializeSnapshot(parsed!)), parsed);
  }
  assert.equal(inboxLine({ ...parseSnapshot(JSON.stringify(OLD))!, inbox: 0 }), 'Inbox clear');
  assert.equal(inboxLine({ ...parseSnapshot(JSON.stringify(OLD))!, inbox: 3 }), '3 waiting in inbox');
  assert.equal(inboxLine({ ...parseSnapshot(JSON.stringify(OLD))!, inbox: MAX_INBOX_COUNT + 1 }), '999+ waiting in inbox');
});

test('the count is validated on its own; a bad one refuses the whole record', () => {
  for (const bad of [-1, 1.5, '3', null, true, MAX_INBOX_COUNT + 2, Number.MAX_SAFE_INTEGER]) {
    assert.equal(parseSnapshot(JSON.stringify({ ...OLD, inbox: bad })), null, String(bad));
  }
  // Still exact keys: nothing else rides along with it.
  assert.equal(parseSnapshot(JSON.stringify({ ...OLD, inbox: 2, items: ['x'] })), null);
  assert.equal(parseSnapshot(JSON.stringify({ ...OLD, waiting: 2 })), null);
  // serialize never writes an invalid count.
  assert.equal(serializeSnapshot({ ...parseSnapshot(JSON.stringify(OLD))!, inbox: -4 }).includes('inbox'), false);
});

test('derived only while connected to a selected server, capped', () => {
  assert.equal(deriveStatus(base({ inboxWaiting: 4 })).inbox, 4);
  assert.equal(deriveStatus(base({ inboxWaiting: 0 })).inbox, 0);
  assert.equal(deriveStatus(base({ inboxWaiting: 50_000 })).inbox, MAX_INBOX_COUNT + 1);
  assert.equal('inbox' in deriveStatus(base({ inboxWaiting: null })), false);
  assert.equal('inbox' in deriveStatus(base()), false);
  assert.equal('inbox' in deriveStatus(base({ inboxWaiting: 4, status: 'reconnecting' })), false);
  assert.equal('inbox' in deriveStatus(base({ inboxWaiting: 4, workspaceName: null })), false);
  assert.equal('inbox' in deriveStatus(base({ inboxWaiting: Number.NaN })), false);
});
