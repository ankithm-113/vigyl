import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAlertStore } from './alertStore';
import type { AlertItem } from '../lib/alertsProtocol';

const alert = (id: string, level: AlertItem['level'], at = '2026-12-24T10:00:00.000Z'): AlertItem =>
  ({ id, source: 'health', level, title: 'T ' + id, text: '', at });

test('a live error or critical raises the banner; info and warning do not; dismiss clears it', () => {
  const store = createAlertStore();
  store.getState().setWorkspace('office');
  store.getState().add('office', alert('a', 'info'));
  store.getState().add('office', alert('b', 'warning'));
  assert.equal(store.getState().banner, null);
  store.getState().add('office', alert('c', 'error'));
  assert.equal(store.getState().banner?.id, 'c');
  store.getState().add('office', alert('d', 'critical'));
  assert.equal(store.getState().banner?.id, 'd');
  store.getState().dismissBanner();
  assert.equal(store.getState().banner, null);
  assert.equal(store.getState().alerts.length, 4);
});

test('fetched history merges by id, newest first, capped at 50, and never raises the banner', () => {
  const store = createAlertStore();
  store.getState().setWorkspace('office');
  store.getState().add('office', alert('live', 'info', '2026-12-24T12:00:00.000Z'));
  const history = Array.from({ length: 60 }, (_, i) => alert('h' + i, 'critical', new Date(Date.UTC(2026, 11, 24, 9, i)).toISOString()));
  store.getState().merge('office', [...history, alert('live', 'info', '2026-12-24T12:00:00.000Z')]);
  const { alerts, banner } = store.getState();
  assert.equal(banner, null);
  assert.equal(alerts.length, 50);
  assert.equal(alerts[0]?.id, 'live');
  assert.equal(alerts[1]?.id, 'h59');
  assert.equal(new Set(alerts.map(a => a.id)).size, 50);
});

test('alerts belong to one server: another workspace is ignored, a switch empties the list', () => {
  const store = createAlertStore();
  store.getState().setWorkspace('office');
  store.getState().add('home', alert('x', 'error'));
  assert.equal(store.getState().alerts.length, 0);
  store.getState().add('office', alert('y', 'error'));
  store.getState().setWorkspace('home');
  assert.deepEqual(store.getState().alerts, []);
  assert.equal(store.getState().banner, null);
});
