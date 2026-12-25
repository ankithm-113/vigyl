import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'eventemitter3';
import { WebSocket } from 'ws';
import { VigylWebSocketServer, addDevice } from '@vigylx/daemon';
import { CODE_MISSING, asksForCode, codeInput, codeRequired, isStepUpRefusal, isTotpCode, parseStepUp, stepUpHint } from './stepUp';
import { WorkspaceStorage, type KeyValueStore, type Workspace } from './storage';
import { VIGYLWSClient, type SentRequest, type TerminalEvent, type WebSocketConstructor } from './wsClient';
import { createConnectionController, type ClientLike } from './connectionController';
import { createWorkspaceStore } from '../stores/workspaceStore';
import { createCommandStore } from '../stores/commandStore';
import { createConnectionStore } from '../stores/connectionStore';

// Part 3 feature 139: the step-up code on the approve frame.

const REFUSAL = 'This approval needs step-up: approve it in the Vigyl app with the code from your authenticator (vigyl device totp enroll), or by a second approver where the rule allows it. It is still waiting.';

test('only the daemon shape is a step-up; the rule is printable and capped', () => {
  assert.deepEqual(parseStepUp({ factor: 'totp', rule: 'prod-deploys' }), { factor: 'totp', rule: 'prod-deploys' });
  assert.deepEqual(parseStepUp({ factor: 'either' }), { factor: 'either', rule: '' });
  assert.equal(parseStepUp({ factor: 'sms', rule: 'x' }), undefined);
  assert.equal(parseStepUp('totp'), undefined);
  assert.equal(parseStepUp(null), undefined);
  assert.equal(parseStepUp([{ factor: 'totp' }]), undefined);
  const rule = parseStepUp({ factor: 'totp', rule: 'a' + String.fromCharCode(10) + 'b' + 'c'.repeat(100) })!.rule;
  assert.equal(rule.length, 64);
  assert.equal([...rule].some(ch => ch.charCodeAt(0) < 32), false);
});

test('which factors ask for a code, and which require one', () => {
  assert.equal(asksForCode({ factor: 'totp', rule: '' }), true);
  assert.equal(asksForCode({ factor: 'either', rule: '' }), true);
  assert.equal(asksForCode({ factor: 'second_approver', rule: '' }), false);
  assert.equal(asksForCode(undefined), false);
  assert.equal(codeRequired({ factor: 'totp', rule: '' }), true);
  assert.equal(codeRequired({ factor: 'either', rule: '' }), false);
  assert.match(stepUpHint({ factor: 'second_approver', rule: 'r1' }), /second, different approver/);
  assert.match(stepUpHint({ factor: 'totp', rule: 'r1' }), /after your fingerprint/);
});

test('a code is exactly six digits; the field keeps digits only', () => {
  assert.equal(isTotpCode('123456'), true);
  for (const bad of ['12345', '1234567', '12345a', ' 123456', '', 123456, null, undefined]) assert.equal(isTotpCode(bad), false, String(bad));
  assert.equal(codeInput('12 34-56 78'), '123456');
  assert.equal(codeInput('abc'), '');
  assert.equal(codeInput('٣٤٥'), '');
});

test('only the daemon step-up refusal counts as one', () => {
  assert.equal(isStepUpRefusal({ type: 'error', payload: { message: REFUSAL, data: { status: 'rejected' } } }), true);
  assert.equal(isStepUpRefusal({ type: 'error', payload: { message: 'That approval expired.', data: { status: 'rejected' } } }), false);
  assert.equal(isStepUpRefusal({ type: 'error', payload: { message: REFUSAL, data: { status: 'busy' } } }), false);
  assert.equal(isStepUpRefusal({ type: 'success', payload: { message: REFUSAL, data: { status: 'rejected' } } }), false);
});

// ---------------------------------------------------------------------------
// The controller, with a fake client that records what each approve carried
// ---------------------------------------------------------------------------

class FakeClient extends EventEmitter {
  readonly sent: { type: string; id: string; arg: string; totp?: string }[] = [];
  readonly replies = new Map<string, (event: TerminalEvent) => void>();
  private seq = 0;
  constructor(readonly workspace: Workspace) { super(); }
  connect() { return Promise.resolve(); }
  disconnect() {}
  private request(type: string, arg: string, beforeSend?: (id: string) => void, totp?: string): SentRequest {
    const id = this.workspace.id + '-' + type + '-' + ++this.seq;
    beforeSend?.(id);
    this.sent.push({ type, id, arg, ...(totp === undefined ? {} : { totp }) });
    const result = new Promise<TerminalEvent>((resolve) => this.replies.set(id, resolve));
    return { id, result };
  }
  command(text: string, beforeSend?: (id: string) => void) { return this.request('command', text, beforeSend); }
  approve(approvalId: string, beforeSend?: (id: string) => void, options: { totp?: string } = {}) { return this.request('approve', approvalId, beforeSend, options.totp); }
  deny(approvalId: string, beforeSend?: (id: string) => void) { return this.request('deny', approvalId, beforeSend); }
  reply(id: string, event: TerminalEvent) {
    this.emit(event.type, event);
    this.replies.get(id)?.(event);
  }
}

class MemoryStore implements KeyValueStore {
  readonly values = new Map<string, string>();
  async getItemAsync(key: string) { return this.values.get(key) ?? null; }
  async setItemAsync(key: string, value: string) { this.values.set(key, value); }
  async deleteItemAsync(key: string) { this.values.delete(key); }
}

const office: Workspace = { id: 'office', name: 'Office', host: 'office.local', port: 8472, deviceId: 'device-1', plaintextConfirmedHost: 'office.local' };

async function fakeSetup() {
  const storage = new WorkspaceStorage(new MemoryStore());
  const workspaces = createWorkspaceStore(storage);
  const commands = createCommandStore();
  const connection = createConnectionStore();
  const clients: FakeClient[] = [];
  const events: unknown[] = [];
  const controller = createConnectionController({
    workspaces, commands, connection,
    notify: (event) => { events.push(event); },
    createClient: (workspace) => {
      const client = new FakeClient(workspace);
      clients.push(client);
      return client as unknown as ClientLike;
    },
  });
  await workspaces.getState().addWorkspace(office, 's1');
  const client = clients[0]!;
  client.emit('connected');
  return { workspaces, commands, connection, controller, client, events };
}

function stepUpApproval(f: Awaited<ReturnType<typeof fakeSetup>>, stepUp: unknown = { factor: 'totp', rule: 'prod' }) {
  const id = f.controller.send('deploy to prod');
  f.client.emit('hitl_request', {
    id, type: 'hitl_request',
    payload: { message: 'Deploy prod?', approvalId: 'a-1', reasons: ['step-up: rule prod'], command: 'deploy prod', stepUp },
  });
  return id;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('the hitl_request step-up reaches the approval; a malformed one is dropped', async () => {
  const f = await fakeSetup();
  const id = stepUpApproval(f);
  assert.deepEqual(f.commands.getState().commands.find(e => e.id === id)?.approval?.stepUp, { factor: 'totp', rule: 'prod' });
  const g = await fakeSetup();
  const other = stepUpApproval(g, { factor: 'telepathy' });
  assert.equal(g.commands.getState().commands.find(e => e.id === other)?.approval?.stepUp, undefined);
  f.controller.dispose();
  g.controller.dispose();
});

test('the code goes on the approve frame, once; without one nothing extra is sent', async () => {
  const f = await fakeSetup();
  const id = stepUpApproval(f);
  const approveId = f.controller.approve(id, 'a-1', { totp: '135790' });
  assert.deepEqual(f.client.sent.at(-1), { type: 'approve', id: approveId, arg: 'a-1', totp: '135790' });
  // Nothing in the store holds it.
  assert.equal(JSON.stringify(f.commands.getState().commands).includes('135790'), false);
  f.controller.dispose();

  const g = await fakeSetup();
  const plain = stepUpApproval(g);
  g.controller.approve(plain, 'a-1');
  assert.equal('totp' in g.client.sent.at(-1)!, false);
  g.controller.dispose();
});

test('a malformed code is refused before anything is sent or recorded', async () => {
  const f = await fakeSetup();
  const id = stepUpApproval(f);
  const before = f.client.sent.length;
  for (const bad of ['12345', '1234567', 'abcdef', ' 13579']) {
    assert.throws(() => f.controller.approve(id, 'a-1', { totp: bad }), /six digits/);
  }
  assert.equal(f.client.sent.length, before);
  const entry = f.commands.getState().commands.find(e => e.id === id)!;
  assert.equal(entry.status, 'awaiting_approval');
  assert.equal(entry.approval?.decision, undefined);
  f.controller.dispose();
});

test('a wrong or used code: the approval comes back with the daemon reason, and no error notification', async () => {
  const f = await fakeSetup();
  const id = stepUpApproval(f);
  const approveId = f.controller.approve(id, 'a-1', { totp: '000000' });
  assert.equal(f.commands.getState().commands.find(e => e.id === id)?.status, 'pending');
  f.client.reply(approveId, { id: approveId, type: 'error', payload: { message: REFUSAL, data: { status: 'rejected', reason: REFUSAL } } });
  await tick();
  const entry = f.commands.getState().commands.find(e => e.id === id)!;
  assert.equal(entry.status, 'awaiting_approval');
  assert.equal(entry.approval?.decision, undefined);
  assert.equal(entry.approval?.notice, REFUSAL);
  assert.deepEqual(entry.approval?.stepUp, { factor: 'totp', rule: 'prod' });
  assert.equal(JSON.stringify(f.commands.getState().commands).includes('000000'), false);
  assert.deepEqual(f.events.filter(e => (e as { kind: string }).kind === 'error'), []);

  // The next try, with the right code, goes through.
  const second = f.controller.approve(id, 'a-1', { totp: '135790' });
  f.client.reply(second, { id: second, type: 'success', payload: { message: 'Deployed.' } });
  await tick();
  assert.equal(f.commands.getState().commands.find(e => e.id === id)?.status, 'success');
  f.controller.dispose();
});

test('any other refusal of a step-up approval ends it as before', async () => {
  const f = await fakeSetup();
  const id = stepUpApproval(f);
  const approveId = f.controller.approve(id, 'a-1', { totp: '135790' });
  const expired = 'That approval expired. Send the command again if you still want it.';
  f.client.reply(approveId, { id: approveId, type: 'error', payload: { message: expired, data: { status: 'rejected', reason: expired } } });
  await tick();
  const entry = f.commands.getState().commands.find(e => e.id === id)!;
  assert.equal(entry.status, 'error');
  assert.equal(entry.message, expired);
  f.controller.dispose();
});

test('a step-up refusal on an approval without stepUp is not re-shown', async () => {
  const f = await fakeSetup();
  const id = f.controller.send('clean up');
  f.client.emit('hitl_request', { id, type: 'hitl_request', payload: { message: 'Delete?', approvalId: 'a-1', reasons: [], command: 'rm -rf build' } });
  const approveId = f.controller.approve(id, 'a-1');
  f.client.reply(approveId, { id: approveId, type: 'error', payload: { message: REFUSAL, data: { status: 'rejected' } } });
  await tick();
  assert.equal(f.commands.getState().commands.find(e => e.id === id)?.status, 'error');
  f.controller.dispose();
});

// ---------------------------------------------------------------------------
// Against the real daemon WebSocket server: the frame on the wire
// ---------------------------------------------------------------------------

async function realDaemon(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'vigyl-stepup-test-'));
  const device = await addDevice(root);
  const codes: (string | undefined)[] = [];
  const used = new Set<string>();
  const server = new VigylWebSocketServer(
    {
      async handleCommand() {
        return {
          status: 'approval_required',
          approvalId: 'approval-stepup-1',
          command: 'deploy prod',
          description: 'Deploy to production.',
          reasons: ['step-up: rule prod'],
          expiresAt: Date.now() + 5 * 60_000,
          stepUp: { factor: 'totp', rule: 'prod' },
        };
      },
      async approve(_id, progress, options) {
        const code = options?.stepUp?.totp;
        codes.push(code);
        // A fixed good code, usable once: what the real verifier does.
        if (code !== '246810' || used.has(code)) return { status: 'rejected', reason: REFUSAL };
        used.add(code);
        progress('Deploying');
        return { status: 'completed', description: 'Deployed.' };
      },
      deny() { return true; },
    },
    { workspaceRoot: root, port: 0 },
  );
  t.after(async () => {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  });
  const port = await server.start();
  return { device, port, codes };
}

async function waitFor(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('end to end: wrong code refused and kept pending, right code approves, the code reaches the daemon once', { timeout: 15_000 }, async (t) => {
  const daemon = await realDaemon(t);
  const storage = new WorkspaceStorage(new MemoryStore());
  const workspaces = createWorkspaceStore(storage);
  const commands = createCommandStore();
  const connection = createConnectionStore();
  const controller = createConnectionController({
    workspaces, commands, connection,
    createClient: (workspace, getCredentials) => new VIGYLWSClient(workspace, {
      getCredentials, randomBytes: (n: number) => new Uint8Array(randomBytes(n)), WebSocketImpl: WebSocket as unknown as WebSocketConstructor,
    }),
  });
  t.after(() => controller.dispose());
  await workspaces.getState().addWorkspace({ id: 'office', name: 'Office', host: '127.0.0.1', port: daemon.port, deviceId: daemon.device.deviceId }, daemon.device.secret);
  await waitFor(() => connection.getState().status === 'connected', 'connected');

  const id = controller.send('deploy to prod');
  const find = () => commands.getState().commands.find(e => e.id === id);
  await waitFor(() => find()?.status === 'awaiting_approval', 'approval');
  assert.deepEqual(find()?.approval?.stepUp, { factor: 'totp', rule: 'prod' });

  controller.approve(id, 'approval-stepup-1', { totp: '111111' });
  await waitFor(() => find()?.status === 'awaiting_approval' && find()?.approval?.notice !== undefined, 'refusal shown');
  assert.equal(find()?.approval?.notice, REFUSAL);

  controller.approve(id, 'approval-stepup-1', { totp: '246810' });
  await waitFor(() => find()?.status === 'success', 'approved');
  assert.equal(find()?.message, 'Deployed.');
  assert.deepEqual(daemon.codes, ['111111', '246810']);
  const stored = JSON.stringify(commands.getState().commands);
  assert.equal(stored.includes('111111') || stored.includes('246810'), false);
});
