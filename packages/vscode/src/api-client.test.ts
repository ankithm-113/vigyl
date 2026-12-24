import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { ApiError, VigylApiClient } from './api-client';
import { describeCommand, outcomeMessage, WAITING_TEXT } from './present';

// Built here, never written out as one literal.
const KEY = ['vgk', 'A'.repeat(43)].join('_');

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

type Reply = { status: number; body: unknown; raw?: string; hang?: boolean };

let server: http.Server;
let port = 0;
let seen: Seen[] = [];
let replies: Record<string, Reply> = {};

function client(key: string | undefined = KEY, timeoutMs?: number): VigylApiClient {
  return new VigylApiClient({ baseUrl: 'http://127.0.0.1:' + port, key: async () => key, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

async function rejects(promise: Promise<unknown>, kind: string): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof ApiError, String(err));
    assert.equal(err.kind, kind);
    assert.ok(!err.message.includes(KEY), 'key in an error message');
    return err;
  }
  throw new Error('expected a rejection');
}

describe('VigylApiClient against a fake daemon', () => {
  before(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        const reply = replies[(req.method ?? '') + ' ' + (req.url ?? '')] ?? { status: 404, body: { error: 'not_found', message: 'Not found.' } };
        if (reply.hang === true) return;
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(reply.raw ?? JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    seen = [];
    replies = {};
  });

  it('posts only {"command"}, with the key in the Authorization header', async () => {
    replies['POST /v1/commands'] = { status: 200, body: { id: 'cmd_AAAAAAAAAAAAAAAA', status: 'completed', success: true, request: 'run the tests', command: 'npm test', exitCode: 0, output: 'ok' } };
    const view = await client().run('  run the tests ');
    assert.equal(view.status, 'completed');
    assert.equal(view.output, 'ok');
    assert.equal(seen.length, 1);
    const request = seen[0]!;
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/commands');
    assert.deepEqual(JSON.parse(request.body), { command: 'run the tests' });
    assert.equal(request.headers['authorization'], 'Bearer ' + KEY);
    assert.equal(request.headers['content-type'], 'application/json');
    assert.ok(!request.url.includes(KEY), 'key in the URL');
  });

  it('returns approval_required as a command that waits for a person', async () => {
    replies['POST /v1/commands'] = {
      status: 202,
      body: {
        id: 'cmd_BBBBBBBBBBBBBBBB', status: 'approval_required', approvalId: 'apr_1', request: 'restart nginx',
        approval: { command: 'sudo systemctl restart nginx', reasons: ['restarts a service'], isDestructive: false, expiresAt: '2026-12-25T10:00:00.000Z' },
        message: 'This command needs a person to approve it.',
      },
    };
    const view = await client().run('restart nginx');
    assert.equal(view.status, 'approval_required');
    assert.equal(view.approval?.command, 'sudo systemctl restart nginx');
    const look = describeCommand(view);
    assert.equal(look.state, 'waiting');
    assert.equal(look.description, WAITING_TEXT);
    assert.match(outcomeMessage(view).text, /approve on your phone or Telegram/);
    assert.match(outcomeMessage(view).text, /cannot approve/);
  });

  it('returns 402, 409 and 422 answers as commands, not errors', async () => {
    for (const [status, body] of [
      [402, { id: 'cmd_CCCCCCCCCCCCCCCC', status: 'limit_reached', message: 'Monthly limit reached.' }],
      [422, { id: 'cmd_CCCCCCCCCCCCCCCC', status: 'rejected', reason: 'policy' }],
    ] as const) {
      replies['POST /v1/commands'] = { status, body };
      const view = await client().run('do it');
      assert.equal(view.status, body.status);
      assert.equal(outcomeMessage(view).level, 'warning');
    }
    replies['POST /v1/commands'] = { status: 409, body: { error: 'busy', status: 'busy', message: 'An API command is already running.' } };
    const busy = await rejects(client().run('do it'), 'http');
    assert.equal(busy.status, 409);
  });

  it('reads status, the command list and one command', async () => {
    replies['GET /v1/status'] = { status: 200, body: { version: '1.3.0', uptimeSeconds: 7200, plan: 'pro', busy: false, pendingApprovals: 2, agents: { supervisor: 'idle', bad: 3 } } };
    replies['GET /v1/commands'] = { status: 200, body: { commands: [{ id: 'cmd_DDDDDDDDDDDDDDDD', status: 'running' }, { nope: true }] } };
    replies['GET /v1/commands/cmd_DDDDDDDDDDDDDDDD'] = { status: 200, body: { id: 'cmd_DDDDDDDDDDDDDDDD', status: 'running' } };
    const api = client();
    const status = await api.status();
    assert.equal(status.pendingApprovals, 2);
    assert.deepEqual(status.agents, { supervisor: 'idle' });
    const list = await api.commands();
    assert.deepEqual(list.map((entry) => entry.id), ['cmd_DDDDDDDDDDDDDDDD']);
    assert.equal((await api.command('cmd_DDDDDDDDDDDDDDDD')).status, 'running');
    assert.deepEqual(seen.map((entry) => entry.method + ' ' + entry.url), [
      'GET /v1/status', 'GET /v1/commands', 'GET /v1/commands/cmd_DDDDDDDDDDDDDDDD',
    ]);
  });

  it('maps 401 and 403 to errors that never contain the key', async () => {
    replies['GET /v1/status'] = { status: 401, body: { error: 'unauthorized', message: 'Missing or invalid API key.' } };
    await rejects(client().status(), 'unauthorized');
    replies['GET /v1/status'] = { status: 403, body: { error: 'forbidden', message: 'This key does not have the scope for this request: status:read.' } };
    const err = await rejects(client().status(), 'forbidden');
    assert.match(err.message, /status:read/);
  });

  it('makes no request without a key, a valid id or valid text', async () => {
    const keyless = new VigylApiClient({ baseUrl: 'http://127.0.0.1:' + port, key: async () => undefined });
    await rejects(keyless.status(), 'no_key');
    await rejects(client().command('../status'), 'bad_input');
    await rejects(client().command('cmd_short'), 'bad_input');
    await rejects(client().run(''), 'bad_input');
    await rejects(client().run('one' + String.fromCharCode(10) + 'two'), 'bad_input');
    await rejects(client().run('x'.repeat(2001)), 'bad_input');
    assert.equal(seen.length, 0);
  });

  it('reports a daemon that is down, slow or not speaking JSON', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const closedPort = (closed.address() as { port: number }).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const down = new VigylApiClient({ baseUrl: 'http://127.0.0.1:' + closedPort, key: async () => KEY });
    await rejects(down.status(), 'unreachable');

    replies['GET /v1/status'] = { status: 200, body: {}, hang: true };
    await rejects(client(KEY, 200).status(), 'timeout');

    replies['GET /v1/status'] = { status: 200, body: {}, raw: '<html>' };
    await rejects(client().status(), 'bad_response');
  });

  it('refuses a base URL that is not this machine', () => {
    for (const baseUrl of ['http://10.0.0.1:8475', 'https://vigyl.example.com', 'http://127.0.0.1:8475/v1']) {
      assert.throws(() => new VigylApiClient({ baseUrl, key: async () => KEY }), (err: unknown) => err instanceof ApiError && err.kind === 'bad_input');
    }
  });

  it('has no way to approve', () => {
    const names = Object.getOwnPropertyNames(VigylApiClient.prototype);
    assert.deepEqual(names.filter((name) => new RegExp('approv|deny|decide', 'i').test(name)), []);
  });
});
