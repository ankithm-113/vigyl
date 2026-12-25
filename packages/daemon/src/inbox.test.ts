/**
 * Part 3, feature 167: the agent inbox. Ranking by risk, age, expiry and
 * incident severity; who sees which item; and routing: the inbox frame only
 * reads, an Approve from the inbox is the ordinary approve frame with the
 * device as owner, and words in a command never approve anything.
 */
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { after, before, describe, it } from 'node:test';
import { INBOX_OPERATOR, buildInbox, inboxText, kindOf, renderInboxBody, urgencyOf, type InboxApprovalInput, type InboxRisk, type InboxSources } from './inbox';
import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  VigylWebSocketServer,
  sign,
  type AuthorizedDevice,
  type WsDaemonLike,
} from './ws-server';

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const MIN = 60_000;

function approval(id: string, over: Partial<InboxApprovalInput> = {}): InboxApprovalInput {
  return { id, store: 'commands', what: 'run ' + id, reasons: ['flagged'], requestedAt: NOW - MIN, expiresAt: NOW + 10 * MIN, owner: 'phone-1', ...over };
}

function sources(list: InboxApprovalInput[], risks: Record<string, InboxRisk>, extra: Partial<InboxSources> = {}): InboxSources {
  return { approvals: () => list, risk: (id) => risks[id], ...extra };
}

describe('ranking', () => {
  it('puts destructive before write before read, and an unknown risk with destructive', () => {
    const list = [approval('r'), approval('w'), approval('d'), approval('gone')];
    const items = buildInbox(sources(list, { r: 'read', w: 'write', d: 'destructive' }), 'phone-1', { now: NOW });
    assert.deepEqual(items.map((i) => i.approvalId), ['d', 'gone', 'w', 'r']);
    assert.equal(items[1]?.risk, 'destructive');
  });

  it('raises an approval about to expire and an old one, and everything during an incident', () => {
    const expiring = urgencyOf({ kind: 'approval', risk: 'write', createdAt: NOW, expiresAt: NOW + MIN }, NOW, 0);
    const fresh = urgencyOf({ kind: 'approval', risk: 'write', createdAt: NOW, expiresAt: NOW + 30 * MIN }, NOW, 0);
    assert.ok(expiring > fresh);
    const old = urgencyOf({ kind: 'approval', risk: 'write', createdAt: NOW - 40 * MIN, expiresAt: NOW + 30 * MIN }, NOW, 0);
    assert.ok(old > fresh);
    // Age is capped: a day-old write never outranks a fresh destructive.
    const ancient = urgencyOf({ kind: 'approval', risk: 'write', createdAt: NOW - 24 * 60 * MIN, expiresAt: NOW + 30 * MIN }, NOW, 0);
    const destructive = urgencyOf({ kind: 'approval', risk: 'destructive', createdAt: NOW, expiresAt: NOW + 30 * MIN }, NOW, 0);
    assert.ok(destructive > ancient);
    const list = [approval('a', { requestedAt: NOW })];
    const calm = buildInbox(sources(list, { a: 'write' }), 'phone-1', { now: NOW })[0]?.urgency ?? 0;
    const sev1 = buildInbox(sources(list, { a: 'write' }, { incidents: () => [{ id: 'i', severity: 'SEV1', status: 'investigating' }] }), 'phone-1', { now: NOW })[0]?.urgency ?? 0;
    const resolved = buildInbox(sources(list, { a: 'write' }, { incidents: () => [{ id: 'i', severity: 'SEV1', status: 'resolved' }] }), 'phone-1', { now: NOW })[0]?.urgency ?? 0;
    assert.equal(sev1 - calm, 40);
    assert.equal(resolved, calm);
  });

  it('sorts summaries below anything waiting, and drops old ones and expired approvals', () => {
    const list = [approval('a'), approval('expired', { expiresAt: NOW - 1 })];
    const items = buildInbox(
      sources(list, { a: 'read' }, {
        summaries: () => [
          { id: 'h1', kind: 'handover', title: 'Handover', at: NOW - 60 * MIN, readableBy: (v) => v === 'phone-1' },
          { id: 'p-old', kind: 'postmortem', title: 'Old postmortem', at: NOW - 30 * 24 * 60 * MIN },
        ],
      }),
      'phone-1',
      { now: NOW },
    );
    assert.deepEqual(items.map((i) => i.id), ['approval:a', 'handover:h1']);
    assert.deepEqual(items[1]?.actions, ['open']);
  });
});

describe('kinds', () => {
  it('names questions, decisions and approvals by where they came from', () => {
    assert.equal(kindOf(approval('x', { owner: 'api:key1' })), 'question');
    assert.equal(kindOf(approval('x', { store: 'workflows' })), 'question');
    assert.equal(kindOf(approval('x', { store: 'suggestions' })), 'decision');
    assert.equal(kindOf(approval('x', { store: 'runbooks', step: 0 })), 'decision');
    assert.equal(kindOf(approval('x', { store: 'runbooks', step: 2 })), 'approval');
    assert.equal(kindOf(approval('x', { store: 'tools' })), 'approval');
  });
});

describe('who sees what', () => {
  it('shows a device its own and delegated approvals, never another device', () => {
    let allowed = true;
    const list = [
      approval('mine'),
      approval('theirs', { owner: 'phone-2' }),
      approval('delegated', { owner: 12345, delegates: [{ owner: 'phone-1', stillAllowed: () => allowed }] }),
      approval('gated', { owner: 'phone-2', approvers: (c) => c === 'phone-1' }),
    ];
    const risks = { mine: 'write', theirs: 'write', delegated: 'destructive', gated: 'write' } as const;
    const ids = (viewer: string): string[] => buildInbox(sources(list, risks), viewer, { now: NOW }).map((i) => i.approvalId ?? '').sort();
    assert.deepEqual(ids('phone-1'), ['delegated', 'gated', 'mine']);
    assert.deepEqual(ids('phone-2'), ['theirs']);
    allowed = false;
    assert.deepEqual(ids('phone-1'), ['gated', 'mine']);
    assert.equal(ids(INBOX_OPERATOR).length, 4);
  });

  it('the dashboard copy is read-only: no form, no script, escaped text', () => {
    const items = buildInbox(sources([approval('x', { what: '<script>rm</script>' })], { x: 'destructive' }), INBOX_OPERATOR, { now: NOW });
    const html = renderInboxBody(items, NOW);
    assert.equal(html.includes('<form'), false);
    assert.equal(html.includes('<script'), false);
    assert.match(html, new RegExp('approve or deny in the Vigyl app'));
    assert.match(inboxText(items), new RegExp('1 waiting on you'));
  });
});

describe('routing over the WebSocket', () => {
  const DEVICE: AuthorizedDevice = { deviceId: 'phone-1', secret: 'b'.repeat(64) };
  const calls: Array<{ kind: string; id: string; owner?: string }> = [];
  const daemon: WsDaemonLike = {
    async handleCommand(text, _p, options) {
      calls.push({ kind: 'command', id: text, ...(options?.owner === undefined ? {} : { owner: options.owner }) });
      return { status: 'completed', description: 'Done', output: '', attempts: 1, patches: [] };
    },
    async approve(approvalId, _p, options) {
      calls.push({ kind: 'approve', id: approvalId, ...(options?.owner === undefined ? {} : { owner: options.owner }) });
      return { status: 'completed', description: 'approved', attempts: 1, patches: [] };
    },
    deny(approvalId, options) {
      calls.push({ kind: 'deny', id: approvalId, ...(options?.owner === undefined ? {} : { owner: options.owner }) });
      return true;
    },
  };
  let server: VigylWebSocketServer;
  let port = 0;
  let WebSocket: typeof import('ws').WebSocket;

  before(async () => {
    ({ WebSocket } = await import('ws'));
    server = new VigylWebSocketServer(daemon, {
      port: 0,
      host: '127.0.0.1',
      workspaceRoot: tmpdir(),
      devices: new Map([[DEVICE.deviceId, DEVICE]]),
      keepaliveMs: 60_000,
      inbox: {
        sources: sources([approval('a1', { requestedAt: Date.now() - MIN, expiresAt: Date.now() + 10 * MIN }), approval('b1', { owner: 'phone-2', expiresAt: Date.now() + 10 * MIN })], { a1: 'destructive', b1: 'write' }),
      },
    });
    port = await server.start();
  });
  after(async () => {
    await server.stop();
  });

  async function open(): Promise<{ socket: import('ws').WebSocket; next: () => Promise<Record<string, unknown>> }> {
    const t = String(Date.now());
    const nonce = randomBytes(12).toString('hex');
    const socket = new WebSocket('ws://127.0.0.1:' + port, {
      headers: { [HEADER_DEVICE]: DEVICE.deviceId, [HEADER_TIMESTAMP]: t, [HEADER_NONCE]: nonce, [HEADER_SIGNATURE]: sign(DEVICE.secret, DEVICE.deviceId, t, nonce) },
    });
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<(m: Record<string, unknown>) => void> = [];
    socket.on('message', (data) => {
      const m = JSON.parse(String(data)) as Record<string, unknown>;
      const w = waiters.shift();
      if (w) w(m);
      else queue.push(m);
    });
    const next = (): Promise<Record<string, unknown>> => new Promise((resolve) => {
      const m = queue.shift();
      if (m) resolve(m);
      else waiters.push(resolve);
    });
    const hello = await next();
    assert.equal(hello.type, 'hello');
    assert.ok(((hello.payload as { features: string[] }).features).includes('inbox'));
    return { socket, next };
  }

  it('answers an inbox frame with this device items only, and calls nothing on the daemon', async () => {
    const { socket, next } = await open();
    calls.length = 0;
    socket.send(JSON.stringify({ id: 'q1', type: 'inbox', payload: {} }));
    const reply = await next();
    assert.equal(reply.type, 'inbox');
    const items = ((reply.payload as { data: { items: Array<{ approvalId?: string; actions: string[] }> } }).data.items);
    assert.deepEqual(items.map((i) => i.approvalId), ['a1']);
    assert.deepEqual(items[0]?.actions, ['approve', 'deny']);
    assert.deepEqual(calls, []);
    socket.send(JSON.stringify({ id: 'q2', type: 'command', payload: { text: '/inbox' } }));
    const viaCommand = await next();
    assert.equal(viaCommand.type, 'success');
    assert.equal((viaCommand.payload as { data: { status: string } }).data.status, 'inbox');
    assert.deepEqual(calls, []);
    socket.close();
  });

  it('an Approve from the inbox is the ordinary approve frame, owned by the device; words never approve', async () => {
    const { socket, next } = await open();
    calls.length = 0;
    socket.send(JSON.stringify({ id: 'c1', type: 'command', payload: { text: 'approve a1' } }));
    await next();
    assert.deepEqual(calls, [{ kind: 'command', id: 'approve a1', owner: 'phone-1' }]);
    calls.length = 0;
    socket.send(JSON.stringify({ id: 'a', type: 'approve', payload: { approvalId: 'a1' } }));
    await next();
    socket.send(JSON.stringify({ id: 'd', type: 'deny', payload: { approvalId: 'b1' } }));
    await next();
    assert.deepEqual(calls, [
      { kind: 'approve', id: 'a1', owner: 'phone-1' },
      { kind: 'deny', id: 'b1', owner: 'phone-1' },
    ]);
    socket.close();
  });
});
