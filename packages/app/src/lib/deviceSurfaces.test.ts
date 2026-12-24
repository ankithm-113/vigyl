import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDeviceSurfaces } from './deviceSurfaces';
import { IDLE_AGENTS } from '../stores/connectionStore';
import type { StatusSnapshot } from './deviceStatus';

function harness(settings: { statusNotification: boolean; widgetData: boolean } | null) {
  const calls: string[] = [];
  let current = settings;
  let status: 'connected' | 'reconnecting' = 'connected';
  const surfaces = createDeviceSurfaces({
    read: () => ({ workspaceName: 'Office', status, agentState: { ...IDLE_AGENTS }, commands: [], alerts: [] }),
    settings: () => current,
    widget: {
      publish: async (s: StatusSnapshot) => { calls.push('widget ' + s.health); },
      disable: async () => { calls.push('widget off'); },
    },
    status: {
      show: async (s: StatusSnapshot) => { calls.push('status ' + s.health); },
      hide: async () => { calls.push('status off'); },
    },
    now: () => 1_000_000,
  });
  return {
    surfaces, calls,
    set: (next: typeof settings) => { current = next; },
    drop: () => { status = 'reconnecting'; },
  };
}

test('nothing is shown or removed before the saved settings are read', () => {
  const h = harness(null);
  assert.equal(h.surfaces.update(), null);
  assert.deepEqual(h.calls, []);
});

test('with the defaults (both off) each surface is cleared once, then left alone', () => {
  const h = harness({ statusNotification: false, widgetData: false });
  h.surfaces.update();
  h.surfaces.update();
  assert.deepEqual(h.calls, ['widget off', 'status off']);
});

test('turned on, both follow the server; turned off, each is cleared once', () => {
  const h = harness({ statusNotification: true, widgetData: true });
  h.surfaces.update();
  h.drop();
  const snapshot = h.surfaces.update();
  assert.equal(snapshot?.lastCheck, 1_000_000, 'last seen is kept while unreachable');
  assert.deepEqual(h.calls, ['widget up', 'status up', 'widget unreachable', 'status unreachable']);
  h.set({ statusNotification: false, widgetData: true });
  h.surfaces.update();
  h.surfaces.update();
  assert.deepEqual(h.calls.slice(4), ['widget unreachable', 'status off', 'widget unreachable']);
});

test('after dispose nothing more happens', () => {
  const h = harness({ statusNotification: true, widgetData: true });
  h.surfaces.dispose();
  assert.equal(h.surfaces.update(), null);
  assert.deepEqual(h.calls, []);
});
