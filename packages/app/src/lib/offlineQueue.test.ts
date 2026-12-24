import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_QUEUED, QUEUE_KEY, REFUSALS, STALE_MS, createOfflineQueue, formatAge, isApprovalText, parseQueue, serializeQueue,
  type DispatchOutcome, type FlushDeps, type QueuedCommand,
} from './offlineQueue';
import { waitForCommandEnd } from './queueDispatch';
import { createCommandStore } from '../stores/commandStore';

class MemoryStore {
  readonly values = new Map<string, string>();
  async getItemAsync(key: string) { return this.values.get(key) ?? null; }
  async setItemAsync(key: string, value: string) { this.values.set(key, value); }
}

function queue(options: { now?: () => number; storage?: MemoryStore } = {}) {
  let n = 0;
  return createOfflineQueue({ storage: options.storage ?? new MemoryStore(), now: options.now ?? (() => 1_000_000), makeId: () => 'q' + ++n });
}

function deps(overrides: Partial<FlushDeps> & { sent?: string[] } = {}): FlushDeps & { sent: string[] } {
  const sent = overrides.sent ?? [];
  return {
    sent,
    connected: () => true,
    dispatch: async (item) => { sent.push(item.text); return 'done'; },
    confirmStale: async () => true,
    ...overrides,
  };
}

test('commands are sent in the order they were typed, and leave the queue', async () => {
  const q = queue();
  for (const text of ['run the tests', 'show disk usage', 'what changed on main?']) assert.equal(q.enqueue('office', text).ok, true);
  const d = deps();
  assert.deepEqual(await q.flush('office', d), { sent: 3, stopped: 'empty' });
  assert.deepEqual(d.sent, ['run the tests', 'show disk usage', 'what changed on main?']);
  assert.deepEqual(q.items('office'), []);
});

test('each server has its own queue', async () => {
  const q = queue();
  q.enqueue('office', 'a');
  q.enqueue('home', 'b');
  const d = deps();
  await q.flush('office', d);
  assert.deepEqual(d.sent, ['a']);
  assert.deepEqual(q.items('home').map(i => i.text), ['b']);
});

test('at most 20 per server; a full queue refuses and keeps the oldest', () => {
  const q = queue();
  for (let i = 0; i < MAX_QUEUED; i++) assert.equal(q.enqueue('office', 'cmd ' + i).ok, true);
  const refused = q.enqueue('office', 'one too many');
  assert.deepEqual(refused, { ok: false, reason: 'full', message: REFUSALS.full });
  assert.equal(q.items('office').length, MAX_QUEUED);
  assert.equal(q.items('office')[0]?.text, 'cmd 0');
  assert.equal(q.enqueue('home', 'other server').ok, true);
});

test('the queue never holds an approval: decisions typed offline are refused', () => {
  const q = queue();
  for (const text of ['approve', 'Approve!', '/approve ap-1', 'deny', '/deny ap-1', 'yes', 'no', 'confirm',
    '/incident approve upd-123', '/incident deny upd-123', '/grant approve g-1', '/grant deny g-1']) {
    assert.equal(isApprovalText(text), true, text);
    const result = q.enqueue('office', text);
    assert.equal(result.ok, false, text);
    assert.equal(!result.ok && result.reason, 'approval');
  }
  for (const text of ['restart nginx', 'deploy the site', '/incident list', 'show approvals waiting']) {
    assert.equal(isApprovalText(text), false, text);
  }
  assert.deepEqual(q.items(), []);
});

test('empty, control characters and over-long text are refused', () => {
  const q = queue();
  assert.equal(q.enqueue('office', '   ').ok, false);
  assert.equal(q.enqueue('office', 'ls' + String.fromCharCode(7)).ok, false);
  const long = q.enqueue('office', 'x'.repeat(1001));
  assert.equal(!long.ok && long.reason, 'too_long');
});

test('a command older than 30 minutes asks "still send?": yes sends it, no drops it, and the order holds', async () => {
  let now = 0;
  const q = queue({ now: () => now });
  q.enqueue('office', 'old one');
  now = STALE_MS - 1000;
  q.enqueue('office', 'fresh one');
  q.enqueue('office', 'old two');
  now = STALE_MS + 60_000;
  // 'old one' is 31 min old, 'fresh one' 1 min, 'old two' is 1 min too (queued at the same time).
  const asked: Array<[string, number]> = [];
  const d = deps({ confirmStale: async (item, age) => { asked.push([item.text, age]); return false; } });
  await q.flush('office', d);
  assert.deepEqual(asked.map(([text]) => text), ['old one']);
  assert.ok((asked[0]?.[1] ?? 0) > STALE_MS);
  assert.deepEqual(d.sent, ['fresh one', 'old two']);

  now = 0;
  const q2 = queue({ now: () => now });
  q2.enqueue('office', 'stale but wanted');
  now = STALE_MS + 1;
  const d2 = deps({ confirmStale: async () => true });
  await q2.flush('office', d2);
  assert.deepEqual(d2.sent, ['stale but wanted']);
});

test('a dispatch that never reached the socket goes back to the front; offline stops before sending', async () => {
  const q = queue();
  q.enqueue('office', 'first');
  q.enqueue('office', 'second');
  let online = true;
  const d = deps({ dispatch: async () => { online = false; return 'not_sent'; }, connected: () => online });
  assert.deepEqual(await q.flush('office', d), { sent: 0, stopped: 'not_sent' });
  assert.deepEqual(q.items('office').map(i => i.text), ['first', 'second']);
  assert.deepEqual(await q.flush('office', d), { sent: 0, stopped: 'offline' });
});

test('a failure stops the queue until the user resumes; the rest stay pending', async () => {
  const q = queue();
  q.enqueue('office', 'build');
  q.enqueue('office', 'deploy');
  const outcomes: DispatchOutcome[] = ['failed', 'done'];
  const d = deps();
  d.dispatch = async (item) => { d.sent.push(item.text); return outcomes.shift() ?? 'done'; };
  assert.deepEqual(await q.flush('office', d), { sent: 1, stopped: 'failed' });
  assert.equal(q.isPaused('office'), true);
  assert.deepEqual(q.items('office').map(i => i.text), ['deploy']);
  assert.deepEqual(await q.flush('office', d), { sent: 0, stopped: 'paused' });
  q.resume('office');
  assert.deepEqual(await q.flush('office', d), { sent: 1, stopped: 'empty' });
  assert.deepEqual(d.sent, ['build', 'deploy']);
});

test('one flush at a time: a second call shares the first', async () => {
  const q = queue();
  q.enqueue('office', 'a');
  let release: (() => void) | undefined;
  const d = deps({ dispatch: () => new Promise<DispatchOutcome>(resolve => { release = () => resolve('done'); }) });
  const first = q.flush('office', d);
  const second = q.flush('office', d);
  assert.equal(first, second);
  await new Promise(resolve => setTimeout(resolve, 0));
  release?.();
  assert.deepEqual(await first, { sent: 1, stopped: 'empty' });
});

test('persisted: the queue survives a restart, and junk in storage is dropped item by item', async () => {
  const storage = new MemoryStore();
  const q = queue({ storage });
  q.enqueue('office', 'run the tests');
  q.enqueue('office', 'show disk usage');
  await q.settled();
  const reloaded = queue({ storage });
  await reloaded.load();
  assert.deepEqual(reloaded.items('office').map(i => i.text), ['run the tests', 'show disk usage']);

  const good: QueuedCommand = { id: 'q1', workspaceId: 'office', text: 'uptime', queuedAt: 5 };
  const raw = JSON.stringify({ v: 1, items: [good, { ...good, id: 'q2', text: 'approve' }, { ...good, id: 'q3', extra: 1 }, 'x', { ...good, id: '../q', text: 'y' }] });
  assert.deepEqual(parseQueue(raw), [good]);
  for (const junk of [null, '', 'nope', '[]', '{"v":2,"items":[]}']) assert.deepEqual(parseQueue(junk), []);
  assert.equal(storage.values.has(QUEUE_KEY), true);
  assert.deepEqual(parseQueue(serializeQueue([good])), [good]);
});

test('remove and clear', () => {
  const q = queue();
  const a = q.enqueue('office', 'a');
  q.enqueue('office', 'b');
  assert.ok(a.ok);
  q.remove(a.item.id);
  assert.deepEqual(q.items('office').map(i => i.text), ['b']);
  q.clear('office');
  assert.deepEqual(q.items('office'), []);
});

test('formatAge', () => {
  assert.equal(formatAge(10_000), 'just now');
  assert.equal(formatAge(12 * 60_000), '12 min ago');
  assert.equal(formatAge(61 * 60_000), '1 hour ago');
  assert.equal(formatAge(3 * 3_600_000), '3 hours ago');
});

// --- approval_required after send: waits for a FRESH approval ---------------

test('a queued command that needs approval waits for the decision; nothing approves it for the user', async () => {
  const commands = createCommandStore();
  commands.getState().setWorkspace('office');
  const q = queue();
  q.enqueue('office', 'clean up the build folder');
  q.enqueue('office', 'run the tests');
  const sent: string[] = [];
  let serverNow = 1000;
  const d: FlushDeps = {
    connected: () => true,
    confirmStale: async () => true,
    dispatch: (item) => {
      const id = 'req-' + sent.length;
      sent.push(item.text);
      commands.getState().addCommand(item.text, id);
      return waitForCommandEnd(commands, id, { serverNow: () => serverNow, checkMs: 20 });
    },
  };
  const flushing = q.flush('office', d);
  await new Promise(resolve => setTimeout(resolve, 10));
  // The daemon answers the first with approval_required: a new approval, asked for now.
  commands.getState().markAwaitingApproval('req-0', { approvalId: 'ap-1', message: 'Delete build/', reasons: ['matches rule: rm -rf'], command: 'rm -rf build', expiresAt: 60_000 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(sent, ['clean up the build folder'], 'the next command waits for the decision');
  assert.equal(commands.getState().commands.find(c => c.id === 'req-0')?.status, 'awaiting_approval');
  assert.equal(commands.getState().commands.find(c => c.id === 'req-0')?.approval?.decision, undefined);

  // The user approves through the normal path (biometric in the app), the command runs and finishes.
  commands.getState().linkRequest('approve-1', 'req-0');
  commands.getState().recordApprovalDecision('approve-1', 'approved');
  commands.getState().setStatus('approve-1', 'success', 'Build folder removed.');
  await new Promise(resolve => setTimeout(resolve, 10));
  commands.getState().setStatus('req-1', 'success', 'Tests passed');
  assert.deepEqual(await flushing, { sent: 2, stopped: 'empty' });
  assert.deepEqual(sent, ['clean up the build folder', 'run the tests']);
  serverNow = 0;
});

test('a denied or expired approval stops the queue', async () => {
  for (const ending of ['deny', 'expire'] as const) {
    const commands = createCommandStore();
    commands.getState().setWorkspace('office');
    const q = queue();
    q.enqueue('office', 'drop the table');
    q.enqueue('office', 'run the tests');
    let serverNow = 1000;
    const d: FlushDeps = {
      connected: () => true,
      confirmStale: async () => true,
      dispatch: (item) => {
        commands.getState().addCommand(item.text, 'req-x');
        commands.getState().markAwaitingApproval('req-x', { approvalId: 'ap-9', message: 'Drop it', reasons: ['destructive'], expiresAt: 5000 });
        return waitForCommandEnd(commands, 'req-x', { serverNow: () => serverNow, checkMs: 10 });
      },
    };
    const flushing = q.flush('office', d);
    await new Promise(resolve => setTimeout(resolve, 10));
    if (ending === 'deny') {
      commands.getState().linkRequest('deny-1', 'req-x');
      commands.getState().recordApprovalDecision('deny-1', 'denied');
    } else {
      serverNow = 6000;
    }
    assert.deepEqual(await flushing, { sent: 1, stopped: 'failed' }, ending);
    assert.deepEqual(q.items('office').map(i => i.text), ['run the tests']);
    assert.equal(q.isPaused('office'), true);
  }
});
