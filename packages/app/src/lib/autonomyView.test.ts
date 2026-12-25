import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'eventemitter3';
import { AUTONOMY_COMMAND, parseAutonomyReply, supportsAutonomy } from './autonomyView';
import { WorkspaceStorage, type KeyValueStore, type Workspace } from './storage';
import type { SentRequest, TerminalEvent } from './wsClient';
import { createConnectionController, type ClientLike } from './connectionController';
import { createWorkspaceStore } from '../stores/workspaceStore';
import { createCommandStore } from '../stores/commandStore';
import { createConnectionStore } from '../stores/connectionStore';

// Part 3 feature 168: the levels, read from /autonomy, exactly as packages/daemon formatAutonomy words them.

const NL = String.fromCharCode(10);
const HEAD = 'Autonomy: everything is L1 suggest unless listed. Destructive actions always ask a person.';
const reply = (text: string): TerminalEvent => ({ id: 'r', type: 'success', payload: { message: text, data: { status: 'tool_result', tool: 'autonomy', description: 'Autonomy levels', text, isError: false } } });

test('only 2.0.0 and later know /autonomy', () => {
  for (const v of ['2.0.0', '2.1.3', '10.0.0', '2.0.0-beta.1']) assert.equal(supportsAutonomy(v), true, v);
  for (const v of ['1.9.0', '0.6.0', '', 'v2.0.0', 'two']) assert.equal(supportsAutonomy(v), false, v);
});

test('the default level, each listed level and pending raises', () => {
  const text = [
    HEAD,
    '- api / restart_stateless: L2 act on safe things (manual by ankith, approved by admin-2)',
    '- web/frontend / ci_retry: L3 act and notify (earned_trust by earned-trust)',
    'Pending ch_1: api / deploy L1 to L3 (asked by dev). An admin approves with /autonomy approve ch_1.',
  ].join(NL);
  assert.deepEqual(parseAutonomyReply(reply(text)), {
    defaultLevel: 'L1 suggest',
    entries: [
      { service: 'api', action: 'restart_stateless', level: 'L2', name: 'act on safe things', via: 'manual' },
      { service: 'web/frontend', action: 'ci_retry', level: 'L3', name: 'act and notify', via: 'earned_trust' },
    ],
    pending: 1,
    invalid: false,
  });
  const empty = parseAutonomyReply(reply(HEAD + NL + 'No service has a level other than L1.'));
  assert.deepEqual(empty, { defaultLevel: 'L1 suggest', entries: [], pending: 0, invalid: false });
  assert.equal(parseAutonomyReply(reply(HEAD + NL + 'autonomy.json is invalid, so everything is L1: bad json'))?.invalid, true);
});

test('anything that is not the /autonomy tool_result is not read', () => {
  assert.equal(parseAutonomyReply({ type: 'error', payload: { message: HEAD, data: { status: 'tool_result', tool: 'autonomy', text: HEAD } } }), null);
  assert.equal(parseAutonomyReply({ type: 'success', payload: { message: HEAD, data: { status: 'tool_result', tool: 'other', text: HEAD } } }), null);
  assert.equal(parseAutonomyReply({ type: 'success', payload: { message: 'I can help with autonomy!', data: { status: 'completed' } } }), null);
  assert.equal(parseAutonomyReply(reply('Usage: /autonomy [service]')), null);
});

class MemoryStore implements KeyValueStore {
  readonly values = new Map<string, string>();
  async getItemAsync(key: string) { return this.values.get(key) ?? null; }
  async setItemAsync(key: string, value: string) { this.values.set(key, value); }
  async deleteItemAsync(key: string) { this.values.delete(key); }
}

class FakeClient extends EventEmitter {
  readonly sent: { id: string; text: string }[] = [];
  readonly replies = new Map<string, (event: TerminalEvent) => void>();
  private seq = 0;
  connect() { return Promise.resolve(); }
  disconnect() {}
  command(text: string, beforeSend?: (id: string) => void): SentRequest {
    const id = 'c-' + ++this.seq;
    beforeSend?.(id);
    this.sent.push({ id, text });
    return { id, result: new Promise<TerminalEvent>((resolve) => this.replies.set(id, resolve)) };
  }
  approve(): SentRequest { throw new Error('unused'); }
  deny(): SentRequest { throw new Error('unused'); }
}

const office: Workspace = { id: 'office', name: 'Office', host: 'office.local', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'office.local' };

async function setup() {
  const workspaces = createWorkspaceStore(new WorkspaceStorage(new MemoryStore()));
  const commands = createCommandStore();
  const events: unknown[] = [];
  const clients: FakeClient[] = [];
  const controller = createConnectionController({
    workspaces, commands, connection: createConnectionStore(),
    notify: (e) => { events.push(e); },
    createClient: () => { const c = new FakeClient(); clients.push(c); return c as unknown as ClientLike; },
  });
  await workspaces.getState().addWorkspace(office, 's1');
  clients[0]!.emit('connected');
  return { controller, client: clients[0]!, commands, events };
}

test('an older daemon is never sent /autonomy: it would reach the model and be counted', async () => {
  const f = await setup();
  assert.equal(await f.controller.autonomy('1.9.0'), null);
  assert.equal(await f.controller.autonomy('0.6.0'), null);
  assert.deepEqual(f.client.sent, []);
  f.controller.dispose();
});

test('a 2.x daemon is asked exactly /autonomy, outside history and notifications', async () => {
  const f = await setup();
  const pending = f.controller.autonomy('2.0.0');
  const { id, text } = f.client.sent[0]!;
  assert.equal(text, AUTONOMY_COMMAND);
  const event = { ...reply(HEAD), id };
  f.client.emit('success', event);
  f.client.replies.get(id)!(event);
  assert.deepEqual(await pending, { defaultLevel: 'L1 suggest', entries: [], pending: 0, invalid: false });
  assert.deepEqual(f.commands.getState().commands, []);
  assert.deepEqual(f.events, []);

  // A refusal or an unreadable reply rejects; the server screen shows "unavailable".
  const refused = f.controller.autonomy('2.0.0');
  const second = f.client.sent[1]!.id;
  f.client.replies.get(second)!({ id: second, type: 'error', payload: { message: 'A command is already running.', data: { status: 'busy' } } });
  await assert.rejects(refused, /already running/);
  const odd = f.controller.autonomy('2.0.0');
  const third = f.client.sent[2]!.id;
  f.client.replies.get(third)!({ id: third, type: 'success', payload: { message: 'Done.', data: { status: 'completed' } } });
  await assert.rejects(odd, /Unexpected reply/);
  f.controller.dispose();
  await assert.rejects(f.controller.autonomy('2.0.0'), /Not connected/);
});
