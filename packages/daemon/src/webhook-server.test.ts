import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import type { CommandResult } from './daemon';
import { logger } from './logger';
import {
  WEBHOOK_APPROVAL_MESSAGE,
  WebhookServer,
  startWebhookServer,
  webhookBindingWarning,
  type WebhookCommands,
} from './webhook-server';
import { WebhookStore, signWebhookPayload, type WebhookRecord } from './webhooks';

// Built at run time: a literal would look like a real key to secret scanners.
const LEAKED_KEY = 'sk-proj-' + 'Q'.repeat(40);
const NOW_MS = 1_800_000_000_000;
const NOW_S = String(NOW_MS / 1000);

interface Calls {
  handle: Array<{ text: string; owner: string }>;
  approve: Array<{ id: string; owner: string }>;
  deny: Array<{ id: string; owner: string }>;
}

function completed(command: string, output: string): CommandResult {
  return { status: 'completed', command, description: 'ran it', attempts: 1, exitCode: 0, output, patches: [] };
}

function approvalRequired(): CommandResult {
  return {
    status: 'approval_required',
    approvalId: 'approval-1',
    command: 'rm -rf build',
    description: 'delete build',
    isDestructive: true,
    expiresAt: NOW_MS + 60_000,
    reasons: ['matches "delete"'],
  };
}

function fakeDaemon(first: (text: string) => Promise<CommandResult> | CommandResult): { daemon: WebhookCommands; calls: Calls } {
  const calls: Calls = { handle: [], approve: [], deny: [] };
  const daemon: WebhookCommands = {
    async handleCommand(text, _onProgress, options) {
      calls.handle.push({ text, owner: options.owner });
      return first(text);
    },
    async approve(id, _onProgress, options) {
      calls.approve.push({ id, owner: options.owner });
      return completed('rm -rf build', 'removed');
    },
    deny(id, options) {
      calls.deny.push({ id, owner: options.owner });
      return true;
    },
  };
  return { daemon, calls };
}

let workspace: string;
let store: WebhookStore;
let hook: WebhookRecord;
let server: WebhookServer | undefined;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-webhook-server-'));
  store = new WebhookStore(workspace);
  hook = store.create('test');
});
afterEach(async () => {
  await server?.stop();
  server = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function serve(
  daemon: WebhookCommands,
  extra: Partial<ConstructorParameters<typeof WebhookServer>[0]> = {},
): Promise<number> {
  server = new WebhookServer({ daemon, workspaceRoot: workspace, port: 0, now: () => NOW_MS, ...extra });
  return server.start();
}

interface SendOptions {
  body?: string;
  timestamp?: string;
  secret?: string;
  signature?: string | null;
  id?: string;
  contentType?: string;
  method?: string;
  pathname?: string;
}

async function send(port: number, options: SendOptions = {}): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const body = options.body ?? JSON.stringify({ command: 'show disk usage' });
  const timestamp = options.timestamp ?? NOW_S;
  const headers: Record<string, string> = {
    'content-type': options.contentType ?? 'application/json',
    'x-vigyl-timestamp': timestamp,
  };
  const signature = options.signature === undefined ? signWebhookPayload(options.secret ?? hook.secret, timestamp, body) : options.signature;
  if (signature !== null) headers['x-vigyl-signature'] = signature;
  const method = options.method ?? 'POST';
  const response = await fetch('http://127.0.0.1:' + port + (options.pathname ?? '/webhook/' + (options.id ?? hook.id)), {
    method,
    headers,
    ...(method === 'GET' || method === 'HEAD' ? {} : { body }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>), headers: response.headers };
}

describe('webhook server', () => {
  it('runs a signed request as webhook:<id> and returns the redacted result', async () => {
    const { daemon, calls } = fakeDaemon((text) =>
      completed('df -h', 'disk ok ' + LEAKED_KEY + String.fromCharCode(27) + '[31m red'),
    );
    const port = await serve(daemon);
    const response = await send(port);
    assert.equal(response.status, 200);
    assert.deepEqual(calls.handle, [{ text: 'show disk usage', owner: 'webhook:' + hook.id }]);
    assert.equal(response.body['success'], true);
    assert.equal(response.body['status'], 'completed');
    assert.equal(response.body['command'], 'df -h');
    assert.equal(response.body['exitCode'], 0);
    assert.equal(response.body['attempts'], 1);
    const output = String(response.body['output']);
    assert.ok(!output.includes(LEAKED_KEY), 'secret redacted');
    assert.ok(output.includes('[REDACTED]'));
    assert.ok(!output.includes(String.fromCharCode(27)), 'escapes stripped');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  });

  it('answers every authentication failure with the same 401 body', async () => {
    const { daemon, calls } = fakeDaemon(() => completed('x', 'y'));
    const port = await serve(daemon);
    const other = store.create('other');
    store.setEnabled(other.id, false);
    const failures: SendOptions[] = [
      { signature: null },
      { signature: 'sha256=' + '0'.repeat(64) },
      { signature: 'garbage' },
      { secret: 'whsec_' + 'f'.repeat(48) },
      { id: 'A'.repeat(22) },
      { id: other.id, secret: other.secret },
      { timestamp: 'yesterday' },
    ];
    const bodies = new Set<string>();
    for (const failure of failures) {
      const response = await send(port, failure);
      assert.equal(response.status, 401, JSON.stringify(failure));
      bodies.add(JSON.stringify(response.body));
    }
    assert.equal(bodies.size, 1);
    assert.equal(calls.handle.length, 0);
  });

  it('refuses a timestamp more than 300 s old or ahead, and accepts one at the edge', async () => {
    const { daemon, calls } = fakeDaemon(() => completed('x', 'y'));
    const port = await serve(daemon);
    assert.equal((await send(port, { timestamp: String(NOW_MS / 1000 - 301) })).status, 401);
    assert.equal((await send(port, { timestamp: String(NOW_MS / 1000 + 301) })).status, 401);
    assert.equal(calls.handle.length, 0);
    assert.equal((await send(port, { timestamp: String(NOW_MS / 1000 - 300) })).status, 200);
  });

  it('refuses a replayed signature', async () => {
    const { daemon, calls } = fakeDaemon(() => completed('x', 'y'));
    const port = await serve(daemon);
    assert.equal((await send(port)).status, 200);
    assert.equal((await send(port)).status, 401);
    assert.equal(calls.handle.length, 1);
  });

  it('lets a request refused for its body be fixed and sent, without spending the signature on the refusal', async () => {
    const { daemon } = fakeDaemon(() => completed('x', 'y'));
    const port = await serve(daemon, { requestsPerMinute: 1 });
    assert.equal((await send(port)).status, 200);
    const second = { body: JSON.stringify({ command: 'uptime' }) };
    assert.equal((await send(port, second)).status, 429);
    // Not marked as used: a 429 is meant to be retried.
    server!['attempts'].clear();
    assert.equal((await send(port, second)).status, 200);
  });

  it('checks content type (415), size (413) and the body (400)', async () => {
    const { daemon, calls } = fakeDaemon(() => completed('x', 'y'));
    const port = await serve(daemon);
    assert.equal((await send(port, { contentType: 'text/plain' })).status, 415);
    assert.equal((await send(port, { body: JSON.stringify({ command: 'a'.repeat(9000) }) })).status, 413);
    for (const body of [
      'not json',
      '[]',
      JSON.stringify({}),
      JSON.stringify({ command: '' }),
      JSON.stringify({ command: 'a'.repeat(2001) }),
      JSON.stringify({ command: 'one' + String.fromCharCode(10) + 'two' }),
      JSON.stringify({ command: 42 }),
      JSON.stringify({ command: 'uptime', approved: 'yes' }),
      JSON.stringify({ command: 'uptime', extra: 1 }),
    ]) {
      assert.equal((await send(port, { body })).status, 400, body);
    }
    assert.equal(calls.handle.length, 0);
  });

  it('only routes POST /webhook/<id>: other methods 405, other paths 404, no listing endpoint', async () => {
    const { daemon } = fakeDaemon(() => completed('x', 'y'));
    const port = await serve(daemon);
    const get = await send(port, { method: 'GET', pathname: '/webhook/x' });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST');
    assert.equal((await send(port, { method: 'OPTIONS' })).status, 405);
    assert.equal((await send(port, { method: 'GET', pathname: '/api/webhooks' })).status, 404);
    assert.equal((await send(port, { pathname: '/api/webhooks' })).status, 404);
    assert.equal((await send(port, { method: 'GET', pathname: '/' })).status, 404);
    const listing = await send(port, { method: 'GET', pathname: '/api/webhooks' });
    assert.ok(!JSON.stringify(listing.body).includes(hook.id));
  });

  describe('approval', () => {
    it('denies, answers 403 and never approves when allowDestructive is off, even with approved: true', async () => {
      const { daemon, calls } = fakeDaemon(() => approvalRequired());
      const port = await serve(daemon);
      const response = await send(port, { body: JSON.stringify({ command: 'delete the build', approved: true }) });
      assert.equal(response.status, 403);
      assert.deepEqual(response.body, { success: false, error: 'approval_required', message: WEBHOOK_APPROVAL_MESSAGE });
      assert.deepEqual(calls.deny, [{ id: 'approval-1', owner: 'webhook:' + hook.id }]);
      assert.equal(calls.approve.length, 0);
    });

    it('denies with allowDestructive on when the request does not say approved: true', async () => {
      store.setAllowDestructive(hook.id, true);
      const { daemon, calls } = fakeDaemon(() => approvalRequired());
      const port = await serve(daemon);
      for (const body of [{ command: 'delete the build', approved: false }, { command: 'delete the build' }]) {
        const response = await send(port, { body: JSON.stringify(body) });
        assert.equal(response.status, 403);
      }
      assert.equal(calls.deny.length, 2);
      assert.equal(calls.approve.length, 0);
    });

    it('approves as the webhook owner when allowDestructive is on and approved is true', async () => {
      store.setAllowDestructive(hook.id, true);
      const { daemon, calls } = fakeDaemon(() => approvalRequired());
      const port = await serve(daemon);
      const response = await send(port, { body: JSON.stringify({ command: 'delete the build', approved: true }) });
      assert.equal(response.status, 200);
      assert.equal(response.body['output'], 'removed');
      assert.deepEqual(calls.approve, [{ id: 'approval-1', owner: 'webhook:' + hook.id }]);
      assert.equal(calls.deny.length, 0);
    });
  });

  it('rate-limits each webhook with 429 and Retry-After', async () => {
    const { daemon } = fakeDaemon(() => completed('x', 'y'));
    const port = await serve(daemon, { requestsPerMinute: 2 });
    for (let i = 0; i < 2; i++) {
      assert.equal((await send(port, { body: JSON.stringify({ command: 'uptime ' + i }) })).status, 200);
    }
    const limited = await send(port, { body: JSON.stringify({ command: 'uptime 3' }) });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    // Another webhook has its own budget.
    const other = store.create('other');
    assert.equal((await send(port, { id: other.id, secret: other.secret })).status, 200);
  });

  it('answers 202 when the command is still running, and lets it finish', async () => {
    let finish: (result: CommandResult) => void = () => undefined;
    const slow = new Promise<CommandResult>((resolve) => {
      finish = resolve;
    });
    const { daemon } = fakeDaemon(() => slow);
    const port = await serve(daemon, { responseTimeoutMs: 50 });
    const response = await send(port);
    assert.equal(response.status, 202);
    assert.equal(response.body['status'], 'running');
    assert.equal(server!.busy, true);
    // A second request while it runs is told the server is busy.
    const busy = await send(port, { body: JSON.stringify({ command: 'uptime' }) });
    assert.equal(busy.status, 409);
    finish(completed('x', 'y'));
    await slow;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(server!.busy, false);
  });

  it('surfaces the daemon being busy as 409 and a limit as 402', async () => {
    const results: CommandResult[] = [
      { status: 'busy', reason: 'A command is already running.' },
      { status: 'limit_reached', message: 'Free tier used up.' },
    ];
    const { daemon } = fakeDaemon(() => results.shift()!);
    const port = await serve(daemon);
    assert.equal((await send(port)).status, 409);
    assert.equal((await send(port, { body: JSON.stringify({ command: 'uptime' }) })).status, 402);
  });

  it('answers 500 without detail when the daemon throws', async () => {
    const { daemon } = fakeDaemon(() => {
      throw new Error('internal ' + LEAKED_KEY);
    });
    const port = await serve(daemon);
    const response = await send(port);
    assert.equal(response.status, 500);
    assert.ok(!JSON.stringify(response.body).includes(LEAKED_KEY));
  });
});

describe('webhook server binding', () => {
  it('warns for a non-loopback host and not for loopback', () => {
    assert.equal(webhookBindingWarning('127.0.0.1'), null);
    assert.equal(webhookBindingWarning('localhost'), null);
    for (const host of ['0.0.0.0', '::', '192.168.1.20']) {
      const warning = webhookBindingWarning(host);
      assert.ok(warning !== null && warning.includes('plain HTTP') && warning.includes('TLS'), host);
    }
    assert.ok(webhookBindingWarning('0.0.0.0')!.includes('every network interface'));
  });

  it('logs no network warning when bound to loopback', async (t: TestContext) => {
    const warn = t.mock.method(logger, 'warn', () => logger);
    const { daemon } = fakeDaemon(() => completed('x', 'y'));
    await serve(daemon);
    assert.equal(warn.mock.calls.length, 0);
  });

  it('logs and returns undefined when the port is taken, instead of throwing', async (t: TestContext) => {
    const warn = t.mock.method(logger, 'warn', () => logger);
    const { daemon } = fakeDaemon(() => completed('x', 'y'));
    const port = await serve(daemon);
    const second = await startWebhookServer({ daemon, workspaceRoot: workspace, port });
    assert.equal(second, undefined);
    assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes('did not start')));
  });
});
