import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEGRADED_WINDOW_MS, STATUS_CHANNEL_ID, STATUS_NOTIFICATION_ID, WIDGET_KEY,
  createStatusNotifier, createWidgetPublisher, deriveStatus, isDeployRequest, parseSnapshot, readWidgetSnapshot,
  serializeSnapshot, statusLine, type StatusInputs, type StatusNotificationApi, type StatusSnapshot,
} from './deviceStatus';
import { IDLE_AGENTS } from '../stores/connectionStore';

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);

function inputs(overrides: Partial<StatusInputs> = {}): StatusInputs {
  return {
    workspaceName: 'Office server',
    status: 'connected',
    agentState: { ...IDLE_AGENTS },
    commands: [],
    alerts: [],
    now: NOW,
    lastSeen: null,
    ...overrides,
  };
}

class MemoryStore {
  readonly values = new Map<string, string>();
  writes = 0;
  failWrite = false;
  async getItemAsync(key: string) { return this.values.get(key) ?? null; }
  async setItemAsync(key: string, value: string) {
    if (this.failWrite) throw new Error('native write failed');
    this.writes++;
    this.values.set(key, value);
  }
  async deleteItemAsync(key: string) { this.values.delete(key); }
}

test('up, degraded, unreachable and none', () => {
  assert.equal(deriveStatus(inputs()).health, 'up');
  assert.equal(deriveStatus(inputs({ status: 'reconnecting' })).health, 'unreachable');
  assert.equal(deriveStatus(inputs({ status: 'unauthorized' })).health, 'unreachable');
  assert.equal(deriveStatus(inputs({ workspaceName: null })).health, 'none');
  const recent = new Date(NOW - 60_000).toISOString();
  assert.equal(deriveStatus(inputs({ alerts: [{ source: 'health', level: 'critical', at: recent }] })).health, 'degraded');
  // Only health alerts count, and only recent errors or worse.
  assert.equal(deriveStatus(inputs({ alerts: [{ source: 'log', level: 'critical', at: recent }] })).health, 'up');
  assert.equal(deriveStatus(inputs({ alerts: [{ source: 'health', level: 'warning', at: recent }] })).health, 'up');
  const old = new Date(NOW - DEGRADED_WINDOW_MS - 1).toISOString();
  assert.equal(deriveStatus(inputs({ alerts: [{ source: 'health', level: 'error', at: old }] })).health, 'up');
  // The newest health alert wins: a later info means it recovered.
  assert.equal(deriveStatus(inputs({ alerts: [
    { source: 'health', level: 'critical', at: new Date(NOW - 120_000).toISOString() },
    { source: 'health', level: 'info', at: recent },
  ] })).health, 'up');
});

test('last check is now while connected and the last time seen while not', () => {
  assert.equal(deriveStatus(inputs()).lastCheck, NOW);
  assert.equal(deriveStatus(inputs({ status: 'reconnecting', lastSeen: NOW - 5000 })).lastCheck, NOW - 5000);
  assert.equal(deriveStatus(inputs({ workspaceName: null, lastSeen: NOW })).lastCheck, null);
});

test('a running deploy is recognised from the request, but only the fact is kept', () => {
  const started = new Date(NOW - 90_000);
  const secretish = 'deploy api --password hunter2';
  const snapshot = deriveStatus(inputs({
    agentState: { ...IDLE_AGENTS, machinePeer: 'executing' },
    commands: [
      { text: secretish, status: 'streaming', timestamp: started },
      { text: 'npm test', status: 'success', timestamp: new Date(NOW - 10_000) },
    ],
  }));
  assert.deepEqual(snapshot.deploy, { active: true, since: started.getTime() });
  assert.equal(snapshot.busy, true);
  const stored = serializeSnapshot(snapshot);
  assert.equal(stored.includes('hunter2'), false);
  assert.equal(stored.includes('deploy api'), false);
  assert.equal(statusLine(snapshot).startsWith('Deploy in progress since '), true);

  assert.equal(deriveStatus(inputs({ commands: [{ text: 'deploy', status: 'success', timestamp: started }] })).deploy.active, false);
  assert.equal(deriveStatus(inputs({ status: 'reconnecting', commands: [{ text: 'deploy', status: 'streaming', timestamp: started }] })).deploy.active, false);
  assert.equal(isDeployRequest('roll out the new build'), true);
  assert.equal(isDeployRequest('Release v2'), true);
  assert.equal(isDeployRequest('show redeployment notes'), false);
  assert.equal(isDeployRequest('list shipments'), false);
});

test('the widget record has exactly the known fields and no secrets', () => {
  const snapshot = deriveStatus(inputs({ workspaceName: 'Office' + String.fromCharCode(10) + 'server' }));
  const stored = JSON.parse(serializeSnapshot({ ...snapshot, ...({ deviceId: 'dev', secret: 's', host: 'h' } as object) }));
  assert.deepEqual(Object.keys(stored).sort(), ['busy', 'deploy', 'health', 'lastCheck', 'server', 'v']);
  assert.deepEqual(Object.keys(stored.deploy).sort(), ['active', 'since']);
  assert.equal(stored.server, 'Office server');
});

test('parseSnapshot accepts only a well-formed record', () => {
  const good = deriveStatus(inputs());
  assert.deepEqual(parseSnapshot(serializeSnapshot(good)), good);
  const bad = [
    null, '', 'not json', '[]',
    JSON.stringify({ ...good, extra: 1 }),
    JSON.stringify({ ...good, v: 2 }),
    JSON.stringify({ ...good, health: 'great' }),
    JSON.stringify({ ...good, server: 'x'.repeat(80) }),
    JSON.stringify({ ...good, lastCheck: -1 }),
    JSON.stringify({ ...good, deploy: { active: true } }),
    JSON.stringify({ ...good, deploy: { active: 'yes', since: null } }),
  ];
  for (const raw of bad) assert.equal(parseSnapshot(raw), null, String(raw).slice(0, 40));
});

test('the publisher writes the shared record and redraws, skipping repeats within the same minute', async () => {
  const storage = new MemoryStore();
  const drawn: (StatusSnapshot | null)[] = [];
  const publisher = createWidgetPublisher({ storage, render: async (s) => { drawn.push(s); } });
  const first = deriveStatus(inputs());
  await publisher.publish(first);
  await publisher.publish({ ...first, lastCheck: NOW + 10_000 });
  assert.equal(storage.writes, 1);
  assert.equal(drawn.length, 1);
  await publisher.publish({ ...first, lastCheck: NOW + 61_000 });
  await publisher.publish({ ...first, health: 'unreachable' });
  assert.equal(storage.writes, 3);
  assert.deepEqual(await readWidgetSnapshot(storage), { ...first, health: 'unreachable' });
});

test('turning widget data off deletes the record and draws the off state', async () => {
  const storage = new MemoryStore();
  const drawn: (StatusSnapshot | null)[] = [];
  const publisher = createWidgetPublisher({ storage, render: async (s) => { drawn.push(s); } });
  await publisher.publish(deriveStatus(inputs()));
  await publisher.disable();
  assert.equal(storage.values.has(WIDGET_KEY), false);
  assert.equal(drawn.at(-1), null);
  assert.equal(await readWidgetSnapshot(storage), null);
  // Back on: written again even though nothing changed.
  await publisher.publish(deriveStatus(inputs()));
  assert.equal(storage.values.has(WIDGET_KEY), true);
});

test('a failed write is retried on the next publish', async () => {
  const storage = new MemoryStore();
  storage.failWrite = true;
  const publisher = createWidgetPublisher({ storage, render: async () => undefined });
  await publisher.publish(deriveStatus(inputs()));
  assert.equal(publisher.lastPublished(), null);
  storage.failWrite = false;
  await publisher.publish(deriveStatus(inputs()));
  assert.equal(storage.writes, 1);
});

function fakeStatusApi() {
  const calls: string[] = [];
  const posted: Parameters<StatusNotificationApi['scheduleNotificationAsync']>[0][] = [];
  const api: StatusNotificationApi = {
    setNotificationChannelAsync: async (id, channel) => { calls.push('channel ' + id + ' ' + channel.importance); },
    scheduleNotificationAsync: async (request) => { calls.push('post'); posted.push(request); return request.identifier; },
    dismissNotificationAsync: async (id) => { calls.push('dismiss ' + id); },
  };
  return { api, calls, posted };
}

test('the status notification is ongoing, quiet, replaces itself and has the refresh category', async () => {
  const fake = fakeStatusApi();
  const notifier = createStatusNotifier(fake.api, { category: 'vigyl.status', data: { vigyl: 'status' } });
  await notifier.show(deriveStatus(inputs()));
  await notifier.show(deriveStatus(inputs({ now: NOW + 5000 })));
  assert.deepEqual(fake.calls, ['channel ' + STATUS_CHANNEL_ID + ' 4', 'post']);
  const request = fake.posted[0]!;
  assert.equal(request.identifier, STATUS_NOTIFICATION_ID);
  assert.equal(request.content.sticky, true);
  assert.equal(request.content.autoDismiss, false);
  assert.equal(request.content.sound, false);
  assert.equal(request.content.categoryIdentifier, 'vigyl.status');
  assert.deepEqual(request.content.data, { vigyl: 'status' });
  assert.deepEqual(request.trigger, { channelId: STATUS_CHANNEL_ID });
  assert.equal(request.content.title, 'Vigyl · Office server');
  assert.match(request.content.body, /^Up · checked [0-9]{2}:[0-9]{2}$/);

  await notifier.show(deriveStatus(inputs({ status: 'reconnecting', lastSeen: NOW })));
  assert.equal(fake.posted.length, 2);
  assert.match(fake.posted[1]!.content.body, /^Unreachable/);
  await notifier.hide();
  assert.equal(fake.calls.at(-1), 'dismiss ' + STATUS_NOTIFICATION_ID);
  // After hiding, the same content is posted again when shown.
  await notifier.show(deriveStatus(inputs({ status: 'reconnecting', lastSeen: NOW })));
  assert.equal(fake.posted.length, 3);
});
