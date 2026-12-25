import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AlertPayload } from './alertsProtocol';
import { SUMMARY_MAX, TRIAGE_LABEL, triageAlert } from './onDeviceTriage';

const alert = (over: Partial<AlertPayload>): AlertPayload => ({ source: 'log', level: 'info', title: 'Note', text: '', at: '2026-12-25T10:00:00.000Z', ...over });

test('labels severity from the level, the source and the words', () => {
  assert.equal(triageAlert(alert({ level: 'info', title: 'Deploy finished' })).severity, 'low');
  assert.equal(triageAlert(alert({ level: 'warning', source: 'health', title: 'Memory high', text: 'Memory at 93%' })).severity, 'high');
  const down = triageAlert(alert({ level: 'error', source: 'health', title: 'api is down', text: 'connection refused on :8080' }));
  assert.equal(down.severity, 'critical');
  assert.ok(down.matched.includes('outage'));
  assert.equal(triageAlert(alert({ level: 'critical', source: 'escalation', title: 'Escalated to PagerDuty', text: 'gave up' })).severity, 'critical');
  assert.equal(triageAlert(alert({ level: 'error', title: 'api recovered', text: 'healthy again after the crash' })).severity, 'medium', 'a recovery is never above medium');
});

test('drafts a one-line summary, clipped and free of control characters', () => {
  const guess = triageAlert(alert({ level: 'error', title: 'Log errors: api', text: 'ERROR db timeout' + String.fromCharCode(10) + 'ERROR two' + String.fromCharCode(9) + 'tab' }));
  assert.equal(guess.summary, 'errors in the logs: Log errors: api - ERROR db timeout');
  const long = triageAlert(alert({ title: 'T'.repeat(80), text: 'x'.repeat(400) }));
  assert.ok(long.summary.length <= SUMMARY_MAX);
  for (const char of long.summary + guess.summary) assert.ok((char.codePointAt(0) ?? 0) >= 32);
});

test('works offline: no network call of any kind, and the same alert gives the same guess', () => {
  const saved = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    throw new Error('offline');
  }) as typeof fetch;
  try {
    const a = alert({ level: 'error', source: 'health', title: 'disk full on /var', text: 'No space left on device' });
    const first = triageAlert(a);
    assert.deepEqual(triageAlert(a), first);
    assert.equal(first.matched[0], 'disk');
  } finally {
    globalThis.fetch = saved;
  }
  assert.equal(calls, 0);
});

test('it is a guess and can never approve, deny or dismiss anything', () => {
  const guess = triageAlert(alert({ level: 'critical', title: 'Approve the deploy?', text: 'approve yes dismiss' }));
  assert.equal(guess.label, TRIAGE_LABEL);
  assert.equal(TRIAGE_LABEL, 'on-device guess');
  assert.deepEqual(Object.keys(guess).sort(), ['label', 'matched', 'score', 'severity', 'summary']);
  for (const value of Object.values(guess)) assert.notEqual(typeof value, 'function');
});
