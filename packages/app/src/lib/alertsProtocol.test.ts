import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_ALERT_TEXT, MAX_ALERT_TITLE, parseAlertFrame, parseAlertsReply } from './alertsProtocol';
import { parseServerEvent } from './wsClient';

const payload = { source: 'log', level: 'error', title: 'Log errors: api', text: 'ERROR one' + String.fromCharCode(10) + 'ERROR two', at: '2026-12-24T10:11:12.345Z' };
const frame = { id: 'alert-1-abcd', type: 'alert', payload };

test('an alert frame with exactly the known fields is accepted, through the client parser too', () => {
  assert.deepEqual(parseAlertFrame(frame), frame);
  assert.deepEqual(parseServerEvent(JSON.stringify(frame)), frame);
  for (const source of ['log', 'health', 'escalation']) {
    for (const level of ['info', 'warning', 'error', 'critical']) {
      assert.ok(parseAlertFrame({ ...frame, payload: { ...payload, source, level } }));
    }
  }
  const max = { ...payload, title: 'T'.repeat(MAX_ALERT_TITLE), text: 'x'.repeat(MAX_ALERT_TEXT), at: '2026-12-24T10:11:12+05:30' };
  assert.ok(parseAlertFrame({ ...frame, payload: max }));
  assert.ok(parseAlertFrame({ ...frame, payload: { ...payload, text: '' } }));
});

test('bad sources, levels, sizes, fields and control bytes are refused', () => {
  const bad = [
    { ...payload, source: 'slack' },
    { ...payload, source: 'LOG' },
    { ...payload, level: 'fatal' },
    { ...payload, level: 'Error' },
    { ...payload, title: '' },
    { ...payload, title: 'T'.repeat(MAX_ALERT_TITLE + 1) },
    { ...payload, title: 'one' + String.fromCharCode(10) + 'two' },
    { ...payload, text: 'x'.repeat(MAX_ALERT_TEXT + 1) },
    { ...payload, text: 'red' + String.fromCharCode(27) + '[31m' },
    { ...payload, text: 7 },
    { ...payload, at: 'yesterday' },
    { ...payload, at: '2026-02-30T10:00:00Z' },
    { ...payload, extra: true },
    { source: 'log', level: 'error', title: 't', text: 't' },
  ];
  for (const p of bad) {
    assert.equal(parseAlertFrame({ ...frame, payload: p }), null, JSON.stringify(p));
    assert.equal(parseServerEvent(JSON.stringify({ ...frame, payload: p })), null);
  }
  assert.equal(parseServerEvent(JSON.stringify({ ...frame, extra: 1 })), null);
  assert.equal(parseServerEvent(JSON.stringify({ ...frame, id: 'has space' })), null);
});

test('the /alerts reply is parsed newest first and refused whole on any bad item', () => {
  const items = [{ id: 'alert-2-x', ...payload }, { id: 'alert-1-x', ...payload, level: 'info' }];
  assert.deepEqual(parseAlertsReply({ status: 'alerts', alerts: items }), items);
  assert.deepEqual(parseAlertsReply({ status: 'alerts', alerts: [] }), []);
  const fifty = Array.from({ length: 50 }, (_, i) => ({ id: 'a' + i, ...payload }));
  assert.equal(parseAlertsReply({ status: 'alerts', alerts: fifty })?.length, 50);
  for (const data of [
    null, {}, { status: 'alerts' }, { status: 'other', alerts: [] }, { status: 'alerts', alerts: [], extra: 1 },
    { status: 'alerts', alerts: [...fifty, { id: 'a50', ...payload }] },
    { status: 'alerts', alerts: [{ ...payload }] },
    { status: 'alerts', alerts: [{ id: 'a', ...payload, level: 'loud' }] },
    { status: 'alerts', alerts: [{ id: 'a', ...payload, more: 1 }] },
  ]) assert.equal(parseAlertsReply(data), null, JSON.stringify(data)?.slice(0, 80));
});

test('hello may list features, as short strings only', () => {
  const hello = { id: 'system', type: 'hello', payload: { message: 'hi', serverTime: 1, features: ['alerts'] } };
  assert.ok(parseServerEvent(JSON.stringify(hello)));
  for (const features of ['alerts', [1], [''], ['x'.repeat(33)], Array(17).fill('a')]) {
    assert.equal(parseServerEvent(JSON.stringify({ ...hello, payload: { ...hello.payload, features } })), null);
  }
});
