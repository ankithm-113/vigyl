/**
 * The WebSocket interface, and mostly its authentication.
 *
 * The guide's version accepted any signature as long as the device id was in a
 * list, so these tests spend their effort on the thing that replaced it: a real
 * HMAC, a freshness window, and a nonce that cannot be reused.
 */
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  NonceCache,
  SIGNATURE_WINDOW_MS,
  VigylWebSocketServer,
  addDevice,
  authenticate,
  canonicalString,
  devicesPath,
  isValidDeviceId,
  parseClientMessage,
  parseDevices,
  sign,
  signaturesMatch,
  toEvent,
  type AuthHeaders,
  type AuthorizedDevice,
  type WsDaemonLike,
  REDEEM_PATH,
  listDevices,
} from './ws-server';
import { DAEMON_VERSION, VigylDaemon } from './daemon';
import { TeamManager } from './team';
import { cleanText, isServerId } from './server-identity';
import type { Supervisor } from './supervisor';
import type { VigylConfig } from './config';

const NL = String.fromCharCode(10);

const DEVICE: AuthorizedDevice = {
  deviceId: 'phone-abc123',
  secret: 'a'.repeat(64),
  label: "Ankith's phone",
};

const devices = new Map([[DEVICE.deviceId, DEVICE]]);

function headersFor(
  overrides: Partial<Record<string, string>> = {},
  at: number = Date.now(),
): AuthHeaders {
  const timestamp = String(at);
  const nonce = randomBytes(12).toString('hex');
  const base: Record<string, string> = {
    [HEADER_DEVICE]: DEVICE.deviceId,
    [HEADER_TIMESTAMP]: timestamp,
    [HEADER_NONCE]: nonce,
    [HEADER_SIGNATURE]: sign(DEVICE.secret, DEVICE.deviceId, timestamp, nonce),
  };
  return { ...base, ...overrides };
}

describe('signing', () => {
  it('binds the signature to device, time and nonce', () => {
    const base = sign(DEVICE.secret, 'd', '1000', 'n');
    assert.notEqual(base, sign(DEVICE.secret, 'other', '1000', 'n'));
    assert.notEqual(base, sign(DEVICE.secret, 'd', '1001', 'n'));
    assert.notEqual(base, sign(DEVICE.secret, 'd', '1000', 'other'));
    assert.notEqual(base, sign('other-secret', 'd', '1000', 'n'));
  });

  it('is a 64-character hex digest', () => {
    assert.match(sign(DEVICE.secret, 'd', '1', 'n'), /^[0-9a-f]{64}$/);
  });

  it('separates the fields so they cannot be shifted between each other', () => {
    // Without a separator, ("ab","c") and ("a","bc") would sign identically.
    assert.notEqual(canonicalString('ab', 'c', 'n'), canonicalString('a', 'bc', 'n'));
    assert.equal(canonicalString('a', 'b', 'c'), `a${NL}b${NL}c`);
  });

  it('refuses anything that is not a hex signature of the right length', () => {
    const expected = sign(DEVICE.secret, 'd', '1', 'n');
    assert.equal(signaturesMatch(expected, expected), true);
    assert.equal(signaturesMatch(expected, expected.toUpperCase()), true);
    assert.equal(signaturesMatch(expected, ''), false);
    assert.equal(signaturesMatch(expected, 'not-hex'), false);
    assert.equal(signaturesMatch(expected, expected.slice(0, 32)), false);
    assert.equal(signaturesMatch(expected, expected.replace(/.$/, '0')), false);
  });
});

describe('authentication', () => {
  it('accepts a correctly signed connection', () => {
    const result = authenticate(headersFor(), devices, new NonceCache());
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.device.deviceId, DEVICE.deviceId);
  });

  it('refuses a device id with no signature — the guide accepted this', () => {
    // The guide's check was `authorizedKeys.has(deviceId)`, so knowing an id
    // was enough. A device id is not a secret.
    const result = authenticate(
      { [HEADER_DEVICE]: DEVICE.deviceId },
      devices,
      new NonceCache(),
    );
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.failure, 'missing_headers');
  });

  it('refuses a signature made with the wrong secret', () => {
    const at = Date.now();
    const nonce = randomBytes(12).toString('hex');
    const headers = headersFor(
      {
        [HEADER_NONCE]: nonce,
        [HEADER_SIGNATURE]: sign('wrong-secret', DEVICE.deviceId, String(at), nonce),
      },
      at,
    );
    const result = authenticate(headers, devices, new NonceCache(), at);
    assert.equal(result.ok === false && result.failure, 'bad_signature');
  });

  it('refuses a signature for a different device', () => {
    const at = Date.now();
    const nonce = randomBytes(12).toString('hex');
    const headers = {
      [HEADER_DEVICE]: DEVICE.deviceId,
      [HEADER_TIMESTAMP]: String(at),
      [HEADER_NONCE]: nonce,
      // Correct secret, wrong device in the signed string.
      [HEADER_SIGNATURE]: sign(DEVICE.secret, 'someone-else', String(at), nonce),
    };
    assert.equal(authenticate(headers, devices, new NonceCache(), at).ok, false);
  });

  it('refuses an unknown device', () => {
    const result = authenticate(
      headersFor({ [HEADER_DEVICE]: 'unknown-device' }),
      devices,
      new NonceCache(),
    );
    assert.equal(result.ok === false && result.failure, 'unknown_device');
  });

  it('refuses a device id that could not be one', () => {
    for (const id of ['', 'ab', 'has space', 'a'.repeat(65), 'with/slash', `line${NL}break`]) {
      assert.equal(isValidDeviceId(id), false, id);
      assert.equal(authenticate(headersFor({ [HEADER_DEVICE]: id }), devices, new NonceCache()).ok, false);
    }
  });

  it('refuses a signature from outside the freshness window', () => {
    const now = Date.now();
    const old = now - SIGNATURE_WINDOW_MS - 1_000;
    const future = now + SIGNATURE_WINDOW_MS + 1_000;

    const stale = authenticate(headersFor({}, old), devices, new NonceCache(), now);
    assert.equal(stale.ok === false && stale.failure, 'stale_timestamp');

    const ahead = authenticate(headersFor({}, future), devices, new NonceCache(), now);
    assert.equal(ahead.ok === false && ahead.failure, 'stale_timestamp');
  });

  it('accepts a small clock difference, because real clocks drift', () => {
    const now = Date.now();
    const slightlyOff = now - 30_000;
    assert.equal(authenticate(headersFor({}, slightlyOff), devices, new NonceCache(), now).ok, true);
  });

  it('refuses a replay of a signature it has already seen', () => {
    // Everything about this connection is valid. It is simply the second time.
    const nonces = new NonceCache();
    const headers = headersFor();

    assert.equal(authenticate(headers, devices, nonces).ok, true);
    const replay = authenticate(headers, devices, nonces);
    assert.equal(replay.ok === false && replay.failure, 'replayed_nonce');
  });

  it('does not let an unsigned request burn a nonce for a real device', () => {
    // Otherwise anyone could lock a device out by replaying its nonces first.
    const nonces = new NonceCache();
    const at = Date.now();
    const nonce = randomBytes(12).toString('hex');

    const forged = {
      [HEADER_DEVICE]: DEVICE.deviceId,
      [HEADER_TIMESTAMP]: String(at),
      [HEADER_NONCE]: nonce,
      [HEADER_SIGNATURE]: 'f'.repeat(64),
    };
    assert.equal(authenticate(forged, devices, nonces, at).ok, false);

    const genuine = {
      ...forged,
      [HEADER_SIGNATURE]: sign(DEVICE.secret, DEVICE.deviceId, String(at), nonce),
    };
    assert.equal(authenticate(genuine, devices, nonces, at).ok, true, 'the real request still works');
  });

  it('refuses a nonce that is too short to be unpredictable', () => {
    assert.equal(authenticate(headersFor({ [HEADER_NONCE]: 'abc' }), devices, new NonceCache()).ok, false);
  });

  it('forgets old nonces so the cache cannot grow forever', () => {
    const cache = new NonceCache(1_000);
    assert.equal(cache.claim('a', 0), true);
    assert.equal(cache.claim('b', 0), true);
    assert.equal(cache.claim('a', 0), false);
    // Well past twice the window: the old entries are swept.
    assert.equal(cache.claim('c', 10_000), true);
    assert.equal(cache.size, 1);
  });
});

describe('the device file', () => {
  it('reads valid devices', () => {
    const parsed = parseDevices(
      JSON.stringify([{ deviceId: 'phone-abc123', secret: 'b'.repeat(64), label: 'phone' }]),
    );
    assert.equal(parsed.size, 1);
    assert.equal(parsed.get('phone-abc123')?.label, 'phone');
  });

  it('ignores a device with a short secret rather than trusting it', () => {
    // A short secret is worse than none: it looks like security.
    const parsed = parseDevices(JSON.stringify([{ deviceId: 'phone-abc123', secret: 'hunter2' }]));
    assert.equal(parsed.size, 0);
  });

  it('ignores malformed entries and malformed files without throwing', () => {
    assert.equal(parseDevices('not json').size, 0);
    assert.equal(parseDevices('{"not":"an array"}').size, 0);
    assert.equal(parseDevices(JSON.stringify([{ deviceId: 'bad id!' , secret: 'c'.repeat(64) }])).size, 0);
    assert.equal(parseDevices(JSON.stringify([{ secret: 'c'.repeat(64) }])).size, 0);
  });

  it('lives under the workspace, not wherever the daemon was started', () => {
    // The guide used process.cwd().
    const expected = path.join('/srv/app', '.vigyl', 'authorized_devices.json');
    assert.equal(devicesPath('/srv/app'), expected);
  });

  it('mints a device with a secret long enough to matter, owner-readable only', async () => {
    const root = path.join(tmpdir(), `vigyl-ws-${Date.now()}`);
    try {
      const device = await addDevice(root, 'test phone');
      assert.equal(device.secret.length, 64);
      assert.equal(isValidDeviceId(device.deviceId), true);

      const reloaded = parseDevices(await fsp.readFile(devicesPath(root), 'utf8'));
      assert.equal(reloaded.get(device.deviceId)?.secret, device.secret);

      const second = await addDevice(root, 'tablet');
      assert.notEqual(second.deviceId, device.deviceId);
      assert.notEqual(second.secret, device.secret);
      assert.equal(parseDevices(await fsp.readFile(devicesPath(root), 'utf8')).size, 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe('client messages', () => {
  it('reads a command', () => {
    const { message } = parseClientMessage(
      JSON.stringify({ id: 'a1', type: 'command', payload: { text: 'run the tests' } }),
    );
    assert.equal(message?.type, 'command');
    assert.equal(message?.payload.text, 'run the tests');
  });

  it('reads an approval', () => {
    const { message } = parseClientMessage(
      JSON.stringify({ id: 'a2', type: 'approve', payload: { approvalId: 'tok' } }),
    );
    assert.equal(message?.payload.approvalId, 'tok');
  });

  it('refuses what it cannot act on, with a reason', () => {
    const cases: Array<[string, RegExp]> = [
      ['not json', /not valid JSON/],
      ['[]', /not an object/],
      [JSON.stringify({ type: 'command' }), /missing id/],
      [JSON.stringify({ id: 'a', type: 'nonsense' }), /unknown type/],
      [JSON.stringify({ id: 'a', type: 'command', payload: {} }), /no text/],
      [JSON.stringify({ id: 'a', type: 'command', payload: { text: '   ' } }), /no text/],
      [JSON.stringify({ id: 'a', type: 'approve', payload: {} }), /no approvalId/],
    ];
    for (const [raw, pattern] of cases) {
      const { message, reason } = parseClientMessage(raw);
      assert.equal(message, undefined, raw);
      assert.match(reason ?? '', pattern);
    }
  });

  it('refuses an oversized frame without parsing it', () => {
    const { reason } = parseClientMessage(JSON.stringify({ id: 'a', type: 'command', payload: { text: 'x'.repeat(100_000) } }));
    assert.match(reason ?? '', /too large/);
  });
});

describe('daemon results become events', () => {
  it('turns an approval into a hitl_request with what the app needs', () => {
    const event = toEvent('m1', {
      status: 'approval_required',
      approvalId: 'tok-1',
      description: 'Deploy to production',
      reasons: ['the action is destructive'],
      expiresAt: 1234,
    });
    assert.equal(event.type, 'hitl_request');
    assert.equal(event.payload.approvalId, 'tok-1');
    assert.deepEqual(event.payload.reasons, ['the action is destructive']);
    assert.equal(event.payload.expiresAt, 1234);
  });

  it('includes the exact command that will run, not only the description', () => {
    // Found reviewing the app's approval modal: the daemon knew the command,
    // the Telegram bot showed it, but the socket dropped it, so the phone could
    // only show the user's natural-language request.
    const shell = toEvent('m1', {
      status: 'approval_required',
      approvalId: 'tok-1',
      command: 'rm -rf build',
      description: 'Clean the build folder',
      reasons: ['matches rule: rm -rf'],
      expiresAt: 1234,
    });
    assert.equal(shell.payload.command, 'rm -rf build');

    const tool = toEvent('m2', {
      status: 'approval_required',
      approvalId: 'tok-2',
      command: 'trigger_workflow {"workflow":"deploy.yml","ref":"main"}',
      description: 'Run the deploy workflow',
      reasons: ['the tool declares itself destructive'],
      expiresAt: 1234,
    });
    assert.equal(tool.payload.command, 'trigger_workflow {"workflow":"deploy.yml","ref":"main"}');
  });

  it('leaves command out when the result has none, rather than sending an empty string', () => {
    const event = toEvent('m1', { status: 'approval_required', approvalId: 'tok-1', reasons: [] });
    assert.equal('command' in event.payload, false);
  });

  it('maps the other statuses', () => {
    assert.equal(toEvent('m', { status: 'completed', description: 'Built' }).type, 'success');
    assert.equal(toEvent('m', { status: 'failed', reason: 'exit 1' }).type, 'error');
    assert.equal(toEvent('m', { status: 'busy', reason: 'busy' }).type, 'error');
    assert.equal(toEvent('m', { status: 'rejected', reason: 'no' }).type, 'error');
    assert.equal(toEvent('m', { status: 'tool_result', text: 'rows', isError: false }).type, 'success');
    assert.equal(toEvent('m', { status: 'tool_result', text: 'nope', isError: true }).type, 'error');
  });

  it('keeps the message id so the app can match request to reply', () => {
    assert.equal(toEvent('abc', { status: 'completed' }).id, 'abc');
  });
});

/** A daemon that records what it was asked and answers immediately. */
function fakeDaemon(): WsDaemonLike & { commands: string[]; owners: Array<string | undefined> } {
  const commands: string[] = [];
  const owners: Array<string | undefined> = [];
  return {
    commands,
    owners,
    async handleCommand(text, onProgress, options) {
      commands.push(text);
      owners.push(options?.owner);
      onProgress('working...');
      if (text.includes('production')) {
        return {
          status: 'approval_required',
          approvalId: 'tok-1',
          description: 'Deploy to production',
          reasons: ['the action is destructive'],
          expiresAt: Date.now() + 60_000,
        };
      }
      return { status: 'completed', description: 'Done', output: 'ok', attempts: 1, patches: [] };
    },
    async approve(approvalId, _onProgress, options) {
      owners.push(options?.owner);
      return { status: 'completed', description: `approved ${approvalId}`, attempts: 1, patches: [] };
    },
    deny: (approvalId) => approvalId === 'tok-1',
  };
}

describe('a live server', () => {
  let server: VigylWebSocketServer;
  let daemon: ReturnType<typeof fakeDaemon>;
  let port: number;
  let WebSocket: typeof import('ws').WebSocket;

  before(async () => {
    ({ WebSocket } = await import('ws'));
    daemon = fakeDaemon();
    server = new VigylWebSocketServer(daemon, {
      port: 0,
      host: '127.0.0.1',
      workspaceRoot: tmpdir(),
      devices,
      keepaliveMs: 60_000,
    });
    port = await server.start();
  });

  after(async () => {
    await server.stop();
  });

  const connect = (headers: AuthHeaders): import('ws').WebSocket =>
    new WebSocket(`ws://127.0.0.1:${port}`, { headers: headers as Record<string, string> });

  const nextMessage = (socket: import('ws').WebSocket): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      socket.once('message', (data) => resolve(JSON.parse(String(data))));
      socket.once('error', reject);
    });

  it('refuses a connection with no credentials', async () => {
    const socket = connect({});
    const code = await new Promise<number>((resolve) => socket.on('close', resolve));
    assert.equal(code, 4001);
  });

  it('refuses a connection with a device id but no signature', async () => {
    const socket = connect({ [HEADER_DEVICE]: DEVICE.deviceId });
    const code = await new Promise<number>((resolve) => socket.on('close', resolve));
    assert.equal(code, 4001);
  });

  it('accepts a signed connection and says hello', async () => {
    const socket = connect(headersFor());
    const hello = await nextMessage(socket);
    assert.equal(hello.type, 'hello');
    // The daemon's clock, so the app can show approval deadlines (set by this
    // clock) correctly even when the phone's clock is off.
    const serverTime = (hello.payload as { serverTime?: unknown }).serverTime;
    assert.equal(typeof serverTime, 'number');
    assert.ok(Math.abs((serverTime as number) - Date.now()) < 5_000);
    socket.close();
  });

  it('runs a command and streams progress before the result', async () => {
    const socket = connect(headersFor());
    await nextMessage(socket); // hello

    const events: Array<Record<string, unknown>> = [];
    const done = new Promise<void>((resolve) => {
      socket.on('message', (data) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        events.push(event);
        if (event.type === 'success' || event.type === 'error') resolve();
      });
    });

    socket.send(JSON.stringify({ id: 'm1', type: 'command', payload: { text: 'run the tests' } }));
    await done;

    assert.equal(events[0]?.type, 'progress');
    assert.equal(events.at(-1)?.type, 'success');
    assert.equal(events.at(-1)?.id, 'm1');
    assert.ok(daemon.commands.includes('run the tests'));
    socket.close();
  });

  it('sends a hitl_request instead of running something destructive', async () => {
    const socket = connect(headersFor());
    await nextMessage(socket);

    const events: Array<Record<string, unknown>> = [];
    const done = new Promise<void>((resolve) => {
      socket.on('message', (data) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        events.push(event);
        if (event.type === 'hitl_request') resolve();
      });
    });

    socket.send(JSON.stringify({ id: 'm2', type: 'command', payload: { text: 'deploy to production' } }));
    await done;

    const request = events.find((event) => event.type === 'hitl_request');
    assert.equal((request?.payload as Record<string, unknown>).approvalId, 'tok-1');
    socket.close();
  });

  it('scopes approvals to the device, so one cannot approve another"s', async () => {
    const socket = connect(headersFor());
    await nextMessage(socket);

    const reply = new Promise<Record<string, unknown>>((resolve) => {
      socket.on('message', (data) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        if (event.type === 'success') resolve(event);
      });
    });

    socket.send(JSON.stringify({ id: 'm3', type: 'approve', payload: { approvalId: 'tok-1' } }));
    await reply;

    assert.ok(daemon.owners.includes(DEVICE.deviceId), 'the device id is the approval owner');
    socket.close();
  });

  it('answers a malformed frame without dropping the connection', async () => {
    const socket = connect(headersFor());
    await nextMessage(socket);

    socket.send('this is not json');
    const event = await nextMessage(socket);

    assert.equal(event.type, 'error');
    assert.match(String((event.payload as Record<string, unknown>).message), /not valid JSON/);
    assert.equal(socket.readyState, WebSocket.OPEN, 'still connected');
    socket.close();
  });

  it('refuses the same signature twice, even though it worked once', async () => {
    const headers = headersFor();

    const first = connect(headers);
    await nextMessage(first);
    first.close();

    const second = connect(headers);
    const code = await new Promise<number>((resolve) => second.on('close', resolve));
    assert.equal(code, 4001, 'a replayed signature must not connect');
  });

  it('counts its connections', async () => {
    const socket = connect(headersFor());
    await nextMessage(socket);
    assert.equal(server.connectionCount, 1);

    await new Promise<void>((resolve) => {
      socket.on('close', () => resolve());
      socket.close();
    });
    // The close handler runs on the server side; give the loop a turn.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(server.connectionCount, 0);
  });
});

// ---------------------------------------------------------------------------
// LAN binding (Month 3 board task 12)
// ---------------------------------------------------------------------------

it('only addresses that never leave the machine count as loopback', async () => {
  const { isLoopbackHost } = await import('./ws-server');
  for (const host of ['127.0.0.1', '127.8.9.10', 'localhost', 'LOCALHOST', 'localhost.', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of ['0.0.0.0', '::', '192.168.1.20', '10.0.0.5', '128.0.0.1', '127.0.0.1.example.com', 'localhost.example.com', 'my-localhost', '127.0.0', '127.0.0.256', '1270.0.0.1', '']) {
    assert.equal(isLoopbackHost(host), false, host);
  }
});

it('a non-loopback ws.host gets a warning that names the exposure; loopback gets none', async () => {
  const { lanBindingWarning } = await import('./ws-server');
  assert.equal(lanBindingWarning('127.0.0.1'), null);
  assert.equal(lanBindingWarning('localhost'), null);
  const all = lanBindingWarning('0.0.0.0');
  assert.ok(all && all.includes('every network interface'));
  assert.ok(all && all.includes('no TLS'));
  assert.ok(all && all.includes('127.0.0.1'));
  assert.ok(lanBindingWarning('::')?.includes('every network interface'));
  assert.ok(lanBindingWarning('192.168.1.20')?.includes('192.168.1.20'));
});

describe('billing reply', () => {
  it('renders a billing refusal as an error with limit_reached status', () => {
    const message = 'Free tier limit reached. Upgrade at vigyl.dev/pricing';
    assert.deepEqual(toEvent('billing', { status: 'limit_reached', message }), {
      id: 'billing',
      type: 'error',
      payload: { message, data: { status: 'limit_reached' } },
    });
  });

});

// ---------------------------------------------------------------------------
// /server (Month 6 Day 3): live, with the real daemon behind the real server
// ---------------------------------------------------------------------------

describe('/server over a live connection', () => {
  type Frame = { id: string; type: string; payload: { message?: string; data?: Record<string, unknown> } };

  let workspace = '';
  let server: VigylWebSocketServer | undefined;
  let daemon: VigylDaemon | undefined;
  let WS: typeof import('ws').WebSocket;
  // Built at run time so no token-shaped literal sits in the source.
  const apiKey = 'k' + randomBytes(24).toString('hex');
  const slackToken = 'x' + randomBytes(24).toString('hex');

  const counts = { allowed: 0, recorded: 0, parses: 0, handled: 0 };
  const billing = {
    init: async () => undefined,
    checkCommandAllowed: () => {
      counts.allowed++;
      return { allowed: true as const };
    },
    recordCommand: () => {
      counts.recorded++;
    },
    getUsageSummary: () => ({ plan: 'free' as const, used: 3, limit: 100, month: '2026-12', resetsInDays: 9 }),
    seatLimit: () => 5,
  };
  const supervisor = {
    parseCommand: async () => {
      counts.parses++;
      throw new Error('the model must not be called for /server');
    },
    generatePatch: async () => undefined,
  };

  before(async () => {
    ({ WebSocket: WS } = await import('ws'));
  });

  async function start(options: { realDaemon?: boolean } = {}): Promise<{ port: number; owner: AuthorizedDevice; team: TeamManager }> {
    workspace = await fsp.mkdtemp(path.join(tmpdir(), 'vigyl-server-info-'));
    const stateDir = path.join(workspace, '.vigyl');
    const owner = await addDevice(workspace, 'owner phone');
    const team = new TeamManager({ stateDir, seatLimit: () => 5 });
    team.sync(listDevices(workspace).map((d) => d.deviceId));
    let target: WsDaemonLike;
    if (options.realDaemon === false) {
      target = fakeDaemon();
    } else {
      const config = {
        workspace_root: workspace,
        telegram: { bot_token: '', allowed_chat_ids: [1] },
        provider: 'anthropic',
        anthropic: { api_key: apiKey, model: 'claude-haiku-4-5' },
        billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
        mcp_servers: [],
        ws: { enabled: true, port: 0, host: '127.0.0.1' },
        relay: { enabled: false, url: '' },
        dashboard: { enabled: true, port: 8473, terminal: false },
        slack: { enabled: true, bot_token: slackToken, app_token: slackToken, allowed_user_ids: [], allowed_channel_ids: [], team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '' },
        hitl: { require_for: ['production'], timeout_seconds: 300 },
        self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
        monitor: { enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [] },
        daemon: { log_level: 'error', log_retention_days: 7 },
      } as unknown as VigylConfig;
      daemon = new VigylDaemon(config, { supervisor: supervisor as unknown as Supervisor, billing, stateDir });
      await daemon.start();
      const original = daemon.handleCommand.bind(daemon);
      daemon.handleCommand = (async (...args: Parameters<VigylDaemon['handleCommand']>) => {
        counts.handled++;
        return original(...args);
      }) as VigylDaemon['handleCommand'];
      target = daemon;
    }
    server = new VigylWebSocketServer(target, {
      port: 0,
      workspaceRoot: workspace,
      team,
      keepaliveMs: 60_000,
      interfaces: () => ({ telegram: true, slack: true, dashboard: { enabled: true, terminal: false } }),
    });
    return { port: await server.start(), owner, team };
  }

  async function stop(): Promise<void> {
    await server?.stop();
    await daemon?.stop();
    server = undefined;
    daemon = undefined;
    if (workspace !== '') await fsp.rm(workspace, { recursive: true, force: true });
    workspace = '';
  }

  after(stop);

  function open(port: number, device: { deviceId: string; secret: string }): Promise<{ socket: import('ws').WebSocket; frames: Frame[]; raws: string[] }> {
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString('hex');
    const socket = new WS('ws://127.0.0.1:' + port, {
      headers: {
        [HEADER_DEVICE]: device.deviceId,
        [HEADER_TIMESTAMP]: timestamp,
        [HEADER_NONCE]: nonce,
        [HEADER_SIGNATURE]: sign(device.secret, device.deviceId, timestamp, nonce),
      },
    });
    const frames: Frame[] = [];
    const raws: string[] = [];
    socket.on('message', (data) => {
      raws.push(String(data));
      frames.push(JSON.parse(String(data)) as Frame);
    });
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve({ socket, frames, raws }));
      socket.once('error', reject);
    });
  }

  async function ask(port: number, device: { deviceId: string; secret: string }, text: string): Promise<{ reply: Frame; raw: string; frames: Frame[] }> {
    const { socket, frames, raws } = await open(port, device);
    const id = 'req-' + randomBytes(4).toString('hex');
    socket.send(JSON.stringify({ id, type: 'command', payload: { text } }));
    const end = Date.now() + 5000;
    while (!frames.some((f) => f.id === id && (f.type === 'success' || f.type === 'error'))) {
      if (Date.now() > end) throw new Error('no reply to ' + text);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    socket.close();
    const index = frames.findIndex((f) => f.id === id);
    return { reply: frames[index]!, raw: raws[index]!, frames: frames.filter((f) => f.id === id) };
  }

  it('answers with exactly the contract fields, sourced from the live daemon', async () => {
    const { port, owner } = await start();
    const { reply, frames } = await ask(port, owner, '/server');
    assert.equal(reply.type, 'success');
    assert.equal(reply.payload.message, 'Server');
    assert.deepEqual(Object.keys(reply.payload).sort(), ['data', 'message']);
    assert.equal(frames.length, 1, 'one reply, no progress frames');

    const data = reply.payload.data as Record<string, unknown>;
    assert.deepEqual(Object.keys(data).sort(), ['agents', 'arch', 'dashboard', 'integrations', 'model', 'name', 'plan', 'platform', 'serverId', 'slack', 'startedAt', 'status', 'telegram', 'uptimeSeconds', 'version']);
    assert.equal(data['status'], 'server_info');
    assert.equal(isServerId(data['serverId']), true);
    assert.equal(data['serverId'], await fsp.readFile(path.join(workspace, '.vigyl', 'server-id'), 'utf8'));
    assert.equal(data['name'], cleanText(hostname(), 255));
    assert.equal(data['platform'], process.platform);
    assert.equal(data['arch'], process.arch);
    assert.equal(data['version'], DAEMON_VERSION);
    const startedAt = data['startedAt'] as string;
    assert.equal(new Date(startedAt).toISOString(), startedAt);
    assert.equal(startedAt, new Date(daemon!.status.startedAt!).toISOString());
    assert.equal(Number.isInteger(data['uptimeSeconds']) && (data['uptimeSeconds'] as number) >= 0, true);
    assert.deepEqual(data['model'], { provider: 'anthropic', name: 'claude-haiku-4-5' });
    assert.deepEqual(data['agents'], { supervisor: 'idle', machinePeer: 'idle', monitor: 'idle', mcpGuy: 'idle' });
    assert.deepEqual(data['integrations'], []);
    assert.equal(data['slack'], true);
    assert.equal(data['telegram'], true);
    assert.deepEqual(data['dashboard'], { enabled: true, terminal: false });
    assert.deepEqual(data['plan'], { tier: 'free', used: 3, limit: 100 });

    // The same id on the next ask (trimmed, any case): stable for this process and on disk.
    const again = await ask(port, owner, '  /SERVER ');
    assert.equal((again.reply.payload.data as Record<string, unknown>)['serverId'], data['serverId']);
    await stop();
  });

  it('never reaches the command runner, its history, the billing count or the model', async () => {
    const { port, owner } = await start();
    const before = { ...counts, history: daemon!.recentCommands().length };
    await ask(port, owner, '/server');
    await ask(port, owner, ' /Server ');
    assert.deepEqual({ ...counts, history: daemon!.recentCommands().length }, before);
    assert.equal(counts.handled, 0);
    assert.equal(counts.parses, 0);
    await stop();
  });

  it('carries no paths, addresses, keys, tokens or device secrets', async () => {
    const { port, owner } = await start();
    const { raw } = await ask(port, owner, '/server');
    assert.ok(raw.includes('server_info'));
    for (const secret of [workspace, path.basename(workspace), tmpdir(), apiKey, slackToken, owner.secret, owner.deviceId, '127.0.0.1', 'billing.example', 'vigyl.example']) {
      assert.equal(raw.includes(secret), false, 'reply must not contain ' + secret);
    }
    await stop();
  });

  it('answers a member device, not only admins', async () => {
    const { port, owner, team } = await start();
    const invite = await ask(port, owner, '/invite');
    const response = await fetch('http://127.0.0.1:' + port + REDEEM_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: invite.reply.payload.data?.['token'], name: 'Member laptop' }),
    });
    const member = (await response.json()) as { deviceId: string; secret: string };
    assert.equal(team.isMember(member.deviceId), true);
    assert.equal(team.isAdmin(member.deviceId), false);
    const { reply } = await ask(port, member, '/server');
    assert.equal(reply.type, 'success');
    assert.equal((reply.payload.data as Record<string, unknown>)['status'], 'server_info');
    await stop();
  });

  it('gives an unauthenticated socket nothing at all', async () => {
    const { port } = await start();
    const socket = new WS('ws://127.0.0.1:' + port);
    const frames: string[] = [];
    socket.on('message', (data) => frames.push(String(data)));
    socket.on('open', () => {
      try {
        socket.send(JSON.stringify({ id: 'x', type: 'command', payload: { text: '/server' } }));
      } catch {
        // Closed already.
      }
    });
    const code = await new Promise<number>((resolve) => socket.on('close', resolve));
    assert.equal(code, 4001);
    assert.deepEqual(frames, []);
    await stop();
  });

  it('refuses plainly when the daemon offers no server facts', async () => {
    const { port, owner } = await start({ realDaemon: false });
    const { reply } = await ask(port, owner, '/server');
    assert.equal(reply.type, 'error');
    assert.equal(reply.payload.data?.['status'], 'refused');
    await stop();
  });
});
