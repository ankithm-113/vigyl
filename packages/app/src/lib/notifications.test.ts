import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier, type NotificationApi } from './notifications';
import type { NotifyEvent } from './notifyEvents';

type Permission = Awaited<ReturnType<NotificationApi['getPermissionsAsync']>>;
const GRANTED: Permission = { granted: true, canAskAgain: true };
const DENIED: Permission = { granted: false, canAskAgain: false };
const ASKABLE: Permission = { granted: false, canAskAgain: true };

function fakeApi(options: {
  permission?: Permission;
  response?: Permission;
  failSchedule?: boolean;
  failInit?: boolean;
} = {}) {
  const calls: string[] = [];
  const requests: Parameters<NotificationApi['scheduleNotificationAsync']>[0][] = [];
  const channels: Parameters<NotificationApi['setNotificationChannelAsync']>[] = [];
  let handler: Parameters<NotificationApi['setNotificationHandler']>[0] | undefined;
  const methods: NotificationApi = {
    setNotificationHandler(value) {
      calls.push('handler');
      handler = value;
    },
    async getPermissionsAsync() {
      calls.push('get');
      if (options.failInit) throw new Error('native permissions unavailable');
      return options.permission ?? GRANTED;
    },
    async requestPermissionsAsync() {
      calls.push('request');
      return options.response ?? GRANTED;
    },
    async scheduleNotificationAsync(request) {
      calls.push('schedule');
      requests.push(request);
      if (options.failSchedule) throw new Error('native scheduling unavailable');
      return 'notification-id';
    },
    async setNotificationChannelAsync(id, channel) {
      calls.push('channel');
      channels.push([id, channel]);
      return null;
    },
  };
  const api = new Proxy(methods, {
    get(target, key, receiver) {
      if (!Object.hasOwn(target, key)) {
        calls.push('unexpected: ' + String(key));
        throw new Error('Unexpected notification API: ' + String(key));
      }
      return Reflect.get(target, key, receiver);
    },
  });
  return { api, calls, requests, channels, get handler() { return handler; } };
}

const approval: NotifyEvent = {
  kind: 'approval', key: 'approval:1', command: 'npm run build', message: 'Build requested',
};

describe('createNotifier initialization', () => {
  it('uses the SDK 58 foreground behavior without shouldShowAlert', async () => {
    const fake = fakeApi();
    assert.equal(await createNotifier(fake.api).init(), true);
    assert.ok(fake.handler);
    assert.deepEqual(await fake.handler.handleNotification(), {
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    });
    assert.deepEqual(fake.calls, ['handler', 'get']);
  });

  it('creates the Android channel before checking or requesting permission', async () => {
    const fake = fakeApi({ permission: ASKABLE });
    assert.equal(await createNotifier(fake.api, { platform: 'android' }).init(), true);
    assert.deepEqual(fake.calls, ['handler', 'channel', 'get', 'request']);
    assert.deepEqual(fake.channels, [[
      'expo_notifications_fallback_notification_channel',
      { name: 'Vigyl', importance: 6, sound: 'default', showBadge: false },
    ]]);
  });

  it('asks for local permission only when askable and not already granted, without a channel on iOS', async () => {
    const fake = fakeApi({ permission: ASKABLE });
    assert.equal(await createNotifier(fake.api, { platform: 'ios' }).init(), true);
    assert.deepEqual(fake.calls, ['handler', 'get', 'request']);
    assert.equal(fake.channels.length, 0);

    const granted = fakeApi({ permission: GRANTED });
    assert.equal(await createNotifier(granted.api, { platform: 'ios' }).init(), true);
    assert.deepEqual(granted.calls, ['handler', 'get']);
  });

  it('does not ask again when permission cannot be requested', async () => {
    const fake = fakeApi({ permission: DENIED });
    const notifier = createNotifier(fake.api);
    assert.equal(await notifier.init(), false);
    assert.equal(await notifier.handle(approval), false);
    assert.deepEqual(fake.calls, ['handler', 'get']);
  });

  it('does not schedule when a permission request is denied or before initialization', async () => {
    const fake = fakeApi({ permission: ASKABLE, response: DENIED });
    const notifier = createNotifier(fake.api);
    assert.equal(await notifier.handle(approval), false);
    assert.deepEqual(fake.calls, []);
    assert.equal(await notifier.init(), false);
    assert.equal(await notifier.handle(approval), false);
    assert.deepEqual(fake.calls, ['handler', 'get', 'request']);
  });

  it('initializes once across concurrent and repeated calls', async () => {
    const fake = fakeApi({ permission: ASKABLE });
    const notifier = createNotifier(fake.api, { platform: 'android' });
    assert.deepEqual(await Promise.all([notifier.init(), notifier.init()]), [true, true]);
    assert.equal(await notifier.init(), true);
    assert.deepEqual(fake.calls, ['handler', 'channel', 'get', 'request']);
  });

  it('handles an unavailable native API without throwing', async () => {
    const fake = fakeApi({ failInit: true });
    const notifier = createNotifier(fake.api);
    assert.equal(await notifier.init(), false);
    assert.equal(await notifier.init(), false);
    assert.equal(await notifier.handle(approval), false);
    assert.deepEqual(fake.calls, ['handler', 'get']);
  });
});

describe('createNotifier handling', () => {
  it('formats each event as an immediate local notification with no extra payload', async () => {
    const fake = fakeApi();
    const notifier = createNotifier(fake.api);
    await notifier.init();
    const events: NotifyEvent[] = [
      approval,
      { kind: 'approval', key: 'approval:2', message: 'Please review' },
      { kind: 'error', key: 'error:1', request: 'Build', message: 'Failed' },
      { kind: 'healed', key: 'healed:1', request: 'Build', patches: 1 },
      { kind: 'healed', key: 'healed:2', request: 'Tests', patches: 2 },
    ];
    for (const event of events) assert.equal(await notifier.handle(event), true);
    assert.deepEqual(fake.requests, [
      // Part 2 (feature 70): the command, then the risk (approvalText.ts).
      { title: 'Vigyl: approval needed', body: 'Run: npm run build' + String.fromCharCode(10) + 'Risk: needs your approval' },
      { title: 'Vigyl: approval needed', body: 'Request: Please review' + String.fromCharCode(10) + 'Risk: needs your approval' },
      { title: 'Vigyl: command failed', body: 'Build: Failed' },
      { title: 'Vigyl: self-heal succeeded', body: 'Build (fixed with 1 patch)' },
      { title: 'Vigyl: self-heal succeeded', body: 'Tests (fixed with 2 patches)' },
    ].map(content => ({ content: { ...content, sound: true }, trigger: null })));
    assert.deepEqual(fake.calls, ['handler', 'get', ...events.map(() => 'schedule')]);
  });

  it('cuts long text: approvals by approvalText.ts limits, the rest to 120 characters', async () => {
    const fake = fakeApi();
    const notifier = createNotifier(fake.api);
    await notifier.init();
    const long = 'x'.repeat(300);
    const events: NotifyEvent[] = [
      { ...approval, command: long },
      { kind: 'approval', key: 'approval:2', message: long },
      { kind: 'error', key: 'error:1', request: 'Build', message: long },
      { kind: 'healed', key: 'healed:1', request: long, patches: 2 },
    ];
    for (const event of events) assert.equal(await notifier.handle(event), true);
    const risk = String.fromCharCode(10) + 'Risk: needs your approval';
    assert.deepEqual(fake.requests.map(request => request.content.body), [
      'Run: ' + long.slice(0, 157) + '...' + risk,
      'Request: ' + long.slice(0, 157) + '...' + risk,
      'Build: ' + long.slice(0, 110) + '...',
      long.slice(0, 117) + '...',
    ]);
  });

  it('deduplicates even concurrent replays but shows different keys', async () => {
    const fake = fakeApi();
    const notifier = createNotifier(fake.api);
    await notifier.init();
    assert.deepEqual(await Promise.all([notifier.handle(approval), notifier.handle(approval)]), [true, false]);
    assert.equal(await notifier.handle(approval), false);
    assert.equal(await notifier.handle({ ...approval, key: 'approval:2' }), true);
    assert.equal(fake.requests.length, 2);
  });

  it('keeps at most 256 shown keys, evicting the oldest first', async () => {
    const fake = fakeApi();
    const notifier = createNotifier(fake.api);
    await notifier.init();
    const event = (id: number): NotifyEvent => ({ ...approval, key: 'approval:' + id });
    for (let id = 0; id < 256; id++) assert.equal(await notifier.handle(event(id)), true);
    assert.equal(await notifier.handle(event(0)), false);
    assert.equal(await notifier.handle(event(256)), true);
    assert.equal(await notifier.handle(event(1)), false);
    assert.equal(await notifier.handle(event(0)), true);
    assert.equal(await notifier.handle(event(256)), false);
    assert.equal(fake.requests.length, 258);
  });

  it('returns false instead of throwing on a scheduling error and allows a retry', async () => {
    const options = { failSchedule: true };
    const fake = fakeApi(options);
    const notifier = createNotifier(fake.api);
    await notifier.init();
    assert.equal(await notifier.handle(approval), false);
    options.failSchedule = false;
    assert.equal(await notifier.handle(approval), true);
    assert.equal(await notifier.handle(approval), false);
    assert.equal(fake.requests.length, 2);
  });
});

describe('createNotifier approval actions (Month 14, Wear OS)', () => {
  it('gives approvals the Deny / Approve on phone category and only the approval id as data', async () => {
    const fake = fakeApi();
    const notifier = createNotifier(fake.api, { approvalActions: true });
    await notifier.init();
    await notifier.handle({ kind: 'approval', key: 'approval:ap-7', command: 'rm -rf build', message: 'Delete' });
    await notifier.handle({ kind: 'error', key: 'error:1', request: 'Build', message: 'Failed' });
    assert.deepEqual(fake.requests[0], {
      content: {
        title: 'Vigyl: approval needed', body: 'Run: rm -rf build' + String.fromCharCode(10) + 'Risk: needs your approval', sound: true,
        categoryIdentifier: 'vigyl.approval', data: { vigyl: 'approval', approvalId: 'ap-7' },
      },
      trigger: null,
    });
    assert.deepEqual(fake.requests[1], { content: { title: 'Vigyl: command failed', body: 'Build: Failed', sound: true }, trigger: null });
  });

  it('a key that is not a well-formed approval id gets no actions', async () => {
    const fake = fakeApi();
    const notifier = createNotifier(fake.api, { approvalActions: true });
    await notifier.init();
    await notifier.handle({ kind: 'approval', key: 'approval:bad id', message: 'Review' });
    assert.deepEqual(fake.requests[0]?.content, {
      title: 'Vigyl: approval needed', body: 'Request: Review' + String.fromCharCode(10) + 'Risk: needs your approval', sound: true,
    });
  });
});
