import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMetricsReply, parseMetricsSnapshot } from './metricsProtocol';

const cpu = { name: 'CPU', value: 23.4, unit: '%', status: 'ok' };
const snapshot = {
  status: 'metrics', source: 'datadog', fetchedAt: '2026-12-24T00:01:02.345Z',
  windowMinutes: 15, cached: false, metrics: [cpu],
};

test('metrics accepts live and cached snapshots, offsets, all statuses and inclusive bounds', () => {
  const max = {
    ...snapshot, fetchedAt: '2024-02-29T01:02:03+05:30', cached: true,
    metrics: [
      { ...cpu, name: 'x'.repeat(32), unit: 'x'.repeat(8), value: 0 },
      { ...cpu, status: 'critical', value: -1.2 },
      { ...cpu, status: 'warn', unit: '' },
      { ...cpu, status: 'unknown', value: null },
      cpu, cpu, cpu, cpu,
    ],
  };
  for (const data of [snapshot, max]) {
    assert.deepEqual(parseMetricsReply({ type: 'success', payload: { data } }), data);
  }
});

test('metrics rejects wrong shapes, sizes, source, window and dates', () => {
  for (const data of [null, [], {}, 'metrics', { ...snapshot, extra: true }, { ...snapshot, status: 'ok' },
    { ...snapshot, source: 'other' }, { ...snapshot, cached: 0 }, { ...snapshot, windowMinutes: '15' },
    { ...snapshot, windowMinutes: 10 }, { ...snapshot, metrics: [] }, { ...snapshot, metrics: Array(1) },
    { ...snapshot, metrics: Array(9).fill(cpu) }, { ...snapshot, metrics: cpu }]) {
    assert.equal(parseMetricsSnapshot(data), null);
  }
  for (const fetchedAt of [null, 42, 'today', '2026-01-01', '2026-01-01T00:00:00', '2026-02-29T00:00:00Z',
    '2026-01-01T24:00:00Z', '2026-01-01T10:00:00+24:00', '2026-01-01T00:00:00Z trailing']) {
    assert.equal(parseMetricsSnapshot({ ...snapshot, fetchedAt }), null);
  }
});

test('one invalid metric rejects the entire snapshot, including inconsistent no-data states', () => {
  for (const bad of [null, [], {}, { ...cpu, extra: true }, { ...cpu, name: '' }, { ...cpu, name: 1 },
    { ...cpu, name: 'a'.repeat(33) }, { ...cpu, unit: 'b'.repeat(9) }, { ...cpu, unit: null },
    { ...cpu, status: 'warning' }, { ...cpu, status: 'unknown' }, { name: 'CPU', status: 'ok', value: 1 },
    ...[null, NaN, Infinity, -Infinity, '0', true, {}, undefined].map(value => ({ ...cpu, value }))]) {
    assert.equal(parseMetricsSnapshot({ ...snapshot, metrics: [cpu, bad] }), null);
  }
});

test('only a structured error can hide the widget, regardless of the message', () => {
  const message = 'not_configured';
  const refusal = { status: 'refused', reason: 'not_configured' };
  for (const reason of ['not_configured', 'unavailable']) {
    const payload = { message, data: { ...refusal, reason } };
    assert.equal(parseMetricsReply({ type: 'error', payload }), reason);
    assert.equal(parseMetricsReply({ type: 'success', payload }), null);
  }
  for (const data of [undefined, null, snapshot, { ...refusal, reason: 'busy' }, { ...refusal, status: 'metrics' },
    { ...refusal, extra: true }, { reason: 'not_configured' }]) {
    assert.equal(parseMetricsReply({ type: 'error', payload: { message, data } }), null);
  }
  assert.equal(parseMetricsReply({ type: 'error', payload: { data: refusal } }), null);
});
