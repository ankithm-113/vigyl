/**
 * The dashboard terminal. Most of these are about what may NOT reach the
 * daemon: a request from another origin, without the session's CSRF token, of
 * the wrong type or size, or for another session's stream. The rest check that
 * what does reach it is the real pipeline: handleCommand, approve and deny with
 * the dashboard owner, and output that arrives redacted.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { CommandResult } from './daemon';
import { DashboardServer, SECURITY_HEADERS, TERMINAL_SECURITY_HEADERS, readDashboardToken } from './dashboard';
import { DASHBOARD_OWNER } from './dashboard-shared';
import { STREAM_RETENTION_MS, type TerminalCommands } from './dashboard-terminal';
import { HistoryStore } from './history';
import type { ProgressReporter } from './self-heal';

const NL = String.fromCharCode(10);
const ESC = String.fromCharCode(27);
// Built at run time so no token-shaped literal sits in the source.
const SECRET = 'sk-proj-' + 'B'.repeat(40);

interface Call {
  kind: 'handle' | 'approve' | 'deny';
  arg: string;
  owner: string;
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let dir: string;
let history: HistoryStore;
let server: DashboardServer | undefined;
let calls: Call[];
/** What the fake daemon does next; each test sets it. */
let onHandle: (text: string, progress: ProgressReporter) => Promise<CommandResult>;
let onApprove: (id: string, progress: ProgressReporter) => Promise<CommandResult>;
let denyAnswer: boolean;
let clock: number;

function fakeCommands(): TerminalCommands {
  return {
    handleCommand: (text, progress, options) => {
      calls.push({ kind: 'handle', arg: text, owner: options.owner });
      return onHandle(text, progress);
    },
    approve: (id, progress, options) => {
      calls.push({ kind: 'approve', arg: id, owner: options.owner });
      return onApprove(id, progress);
    },
    deny: (id, options) => {
      calls.push({ kind: 'deny', arg: id, owner: options.owner });
      return denyAnswer;
    },
  };
}

async function startServer(options: { terminal?: boolean; withCommands?: boolean } = {}): Promise<DashboardServer> {
  server = new DashboardServer({
    port: 0,
    stateDir: path.join(dir, '.vigyl'),
    source: {
      recentCommands: (limit) => history.recentAcrossChats(limit),
      readLog: () => undefined,
      ...(options.withCommands === false ? {} : { terminal: fakeCommands() }),
    },
    ...(options.terminal === undefined ? {} : { terminal: options.terminal }),
    terminalOptions: { now: () => clock },
  });
  await server.start();
  return server;
}

function request(
  port: number,
  pathname: string,
  options: { method?: string; host?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: options.host ?? `127.0.0.1:${port}`, ...(options.headers ?? {}) };
    if (options.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(options.body));
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

interface Session {
  cookie: string;
  csrf: string;
}

async function login(port: number): Promise<Session> {
  const record = readDashboardToken(path.join(dir, '.vigyl'));
  assert.ok(record);
  const reply = await request(port, `/login?token=${encodeURIComponent(record.token)}`);
  assert.equal(reply.status, 303);
  const cookie = (reply.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
  const page = await request(port, '/terminal', { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  const marker = '<meta name="vigyl-csrf" content="';
  const start = page.body.indexOf(marker);
  assert.ok(start >= 0, 'the page carries the CSRF token');
  const csrf = page.body.slice(start + marker.length, page.body.indexOf('"', start + marker.length));
  assert.ok(csrf.length >= 43);
  return { cookie, csrf };
}

function post(
  port: number,
  pathname: string,
  session: Session,
  body: unknown,
  overrides: { origin?: string | null; csrf?: string | null; contentType?: string; raw?: string; host?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { Cookie: session.cookie };
  const origin = overrides.origin === undefined ? `http://127.0.0.1:${port}` : overrides.origin;
  if (origin !== null) headers['Origin'] = origin;
  const csrf = overrides.csrf === undefined ? session.csrf : overrides.csrf;
  if (csrf !== null) headers['X-Vigyl-CSRF'] = csrf;
  headers['Content-Type'] = overrides.contentType ?? 'application/json';
  return request(port, pathname, {
    method: 'POST',
    headers,
    body: overrides.raw ?? JSON.stringify(body),
    ...(overrides.host === undefined ? {} : { host: overrides.host }),
  });
}

interface SseEvent {
  event: string;
  data: unknown;
}

function parseSse(body: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of body.split(NL + NL)) {
    if (block.trim() === '') continue;
    let event = 'message';
    let data = '';
    for (const line of block.split(NL)) {
      if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data += line.slice(6);
    }
    events.push({ event, data: JSON.parse(data) as unknown });
  }
  return events;
}

async function streamOf(port: number, session: Session, id: string): Promise<SseEvent[]> {
  const reply = await request(port, `/api/terminal/events?id=${encodeURIComponent(id)}`, {
    headers: { Cookie: session.cookie },
  });
  assert.equal(reply.status, 200);
  assert.match(String(reply.headers['content-type']), /^text[/]event-stream/);
  assert.equal(reply.headers['cache-control'], 'no-store');
  return parseSse(reply.body);
}

async function startCommand(port: number, session: Session, text: string): Promise<string> {
  const reply = await post(port, '/api/terminal/command', session, { text });
  assert.equal(reply.status, 202, reply.body);
  const id = (JSON.parse(reply.body) as { id: string }).id;
  assert.equal(typeof id, 'string');
  return id;
}

function completed(output: string): CommandResult {
  return {
    status: 'completed',
    command: 'echo hi',
    description: 'Say hi',
    attempts: 1,
    exitCode: 0,
    output,
    patches: [],
  };
}

function approvalNeeded(id: string): CommandResult {
  return {
    status: 'approval_required',
    approvalId: id,
    command: 'rm -rf build',
    description: 'Delete the build folder',
    isDestructive: true,
    expiresAt: 123456789,
    reasons: ['It deletes files.'],
  };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-terminal-'));
  history = new HistoryStore(path.join(dir, 'history.json'));
  calls = [];
  clock = 1_000_000;
  denyAnswer = true;
  onHandle = async () => completed('hi');
  onApprove = async () => completed('approved run');
});

afterEach(async () => {
  if (server) await server.stop();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

const ROUTES: Array<{ method: string; path: string }> = [
  { method: 'GET', path: '/terminal' },
  { method: 'GET', path: '/terminal.js' },
  { method: 'GET', path: '/api/terminal/events?id=aaaaaaaaaaaaaaaaaaaaaaaa' },
  { method: 'POST', path: '/api/terminal/command' },
  { method: 'POST', path: '/api/terminal/approve' },
  { method: 'POST', path: '/api/terminal/deny' },
];

describe('dashboard terminal: access', () => {
  it('requires the session cookie on every terminal route', async () => {
    const s = await startServer();
    for (const route of ROUTES) {
      const reply = await request(s.port, route.path, {
        method: route.method,
        headers: { Origin: `http://127.0.0.1:${s.port}`, 'Content-Type': 'application/json' },
        ...(route.method === 'POST' ? { body: JSON.stringify({ text: 'ls', id: 'x' }) } : {}),
      });
      assert.equal(reply.status, 401, route.path);
      const forged = await request(s.port, route.path, { method: route.method, headers: { Cookie: 'vigyl_dashboard=forged' } });
      assert.equal(forged.status, 401, route.path);
    }
    assert.equal(calls.length, 0);
  });

  it('refuses a foreign Host on every terminal route, even with a valid session', async () => {
    const s = await startServer();
    const session = await login(s.port);
    for (const route of ROUTES) {
      for (const host of [`evil.example:${s.port}`, `127.0.0.1:${s.port + 1}`, 'localhost']) {
        const reply =
          route.method === 'POST'
            ? await post(s.port, route.path, session, { text: 'ls', id: 'abc' }, { host })
            : await request(s.port, route.path, { host, headers: { Cookie: session.cookie } });
        assert.equal(reply.status, 403, `${route.path} ${host}`);
      }
    }
    assert.equal(calls.length, 0);
  });

  it('answers 405 to the wrong method on each route', async () => {
    const s = await startServer();
    const session = await login(s.port);
    const cookie = { Cookie: session.cookie };
    assert.equal((await request(s.port, '/api/terminal/command', { headers: cookie })).status, 405);
    assert.equal((await request(s.port, '/api/terminal/approve', { headers: cookie })).status, 405);
    assert.equal((await request(s.port, '/api/terminal/deny', { method: 'PUT', headers: cookie })).status, 405);
    const events = await post(s.port, '/api/terminal/events?id=aaaaaaaaaaaaaaaaaaaaaaaa', session, {});
    assert.equal(events.status, 405);
    const page = await post(s.port, '/terminal', session, {});
    assert.equal(page.status, 405);
    assert.equal(page.headers['allow'], 'GET, HEAD');
    // The read-only pages are unchanged: still GET/HEAD only.
    assert.equal((await post(s.port, '/', session, {})).status, 405);
    assert.equal((await request(s.port, '/api/terminal/nope', { headers: cookie })).status, 404);
  });

  it('is absent when turned off or when the daemon calls are not given', async () => {
    for (const options of [{ terminal: false }, { withCommands: false }]) {
      const s = await startServer(options);
      const record = readDashboardToken(path.join(dir, '.vigyl'));
      assert.ok(record);
      const loginReply = await request(s.port, `/login?token=${encodeURIComponent(record.token)}`);
      const cookie = (loginReply.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
      assert.equal((await request(s.port, '/terminal', { headers: { Cookie: cookie } })).status, 404);
      assert.equal((await request(s.port, '/terminal.js', { headers: { Cookie: cookie } })).status, 404);
      const history = await request(s.port, '/', { headers: { Cookie: cookie } });
      assert.equal(history.body.includes('/terminal'), false);
      await s.stop();
      server = undefined;
    }
  });
});

describe('dashboard terminal: cross-site defences on POST', () => {
  it('refuses a missing or wrong Origin with 403, with no prefix matching', async () => {
    const s = await startServer();
    const session = await login(s.port);
    const origins: Array<string | null> = [
      null,
      'http://evil.example',
      `http://127.0.0.1:${s.port + 1}`,
      `http://127.0.0.1:${s.port}.evil.example`,
      `https://127.0.0.1:${s.port}`,
      `http://127.0.0.1:${s.port}/`,
      'null',
    ];
    for (const origin of origins) {
      for (const route of ['/api/terminal/command', '/api/terminal/approve', '/api/terminal/deny']) {
        const reply = await post(s.port, route, session, { text: 'ls', id: 'abc' }, { origin });
        assert.equal(reply.status, 403, `${route} ${String(origin)}`);
      }
    }
    assert.equal(calls.length, 0);
    // localhost is this machine too.
    const ok = await post(s.port, '/api/terminal/command', session, { text: 'ls' }, { origin: `http://localhost:${s.port}` });
    assert.equal(ok.status, 202);
  });

  it("refuses a missing or wrong CSRF token with 403, including another session's", async () => {
    const s = await startServer();
    const session = await login(s.port);
    const other = await login(s.port);
    assert.notEqual(other.csrf, session.csrf);
    const wrong = (session.csrf[0] === 'a' ? 'b' : 'a') + session.csrf.slice(1);
    for (const csrf of [null, '', 'short', wrong, other.csrf]) {
      const reply = await post(s.port, '/api/terminal/command', session, { text: 'ls' }, { csrf });
      assert.equal(reply.status, 403, String(csrf));
    }
    assert.equal(calls.length, 0);
  });

  it('refuses a non-JSON content type with 415', async () => {
    const s = await startServer();
    const session = await login(s.port);
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const reply = await post(s.port, '/api/terminal/command', session, { text: 'ls' }, { contentType });
      assert.equal(reply.status, 415, contentType);
    }
    const charset = await post(s.port, '/api/terminal/command', session, { text: 'ls' }, {
      contentType: 'application/json; charset=utf-8',
    });
    assert.equal(charset.status, 202);
  });

  it('refuses a body over 8 KB with 413 and bad JSON with 400', async () => {
    const s = await startServer();
    const session = await login(s.port);
    const big = await post(s.port, '/api/terminal/command', session, { text: 'x'.repeat(9000) });
    assert.equal(big.status, 413);
    assert.equal((await post(s.port, '/api/terminal/command', session, null, { raw: '{nope' })).status, 400);
    assert.equal((await post(s.port, '/api/terminal/command', session, [1, 2])).status, 400);
    assert.equal(calls.length, 0);
  });

  it('accepts only 1-2000 printable characters on one line', async () => {
    const s = await startServer();
    const session = await login(s.port);
    for (const text of ['', '   ', 'x'.repeat(2001), 'ls' + NL + 'rm -rf /', 'ls' + ESC + '[31m', 42, undefined]) {
      const reply = await post(s.port, '/api/terminal/command', session, { text });
      assert.equal(reply.status, 400, JSON.stringify(text));
    }
    assert.equal(calls.length, 0);
    assert.equal((await post(s.port, '/api/terminal/command', session, { text: 'x'.repeat(2000) })).status, 202);
  });

  it('rate-limits commands per session: 20 a minute', async () => {
    const s = await startServer();
    const session = await login(s.port);
    for (let i = 0; i < 20; i++) {
      const id = await startCommand(s.port, session, `echo ${i}`);
      await streamOf(s.port, session, id);
    }
    const limited = await post(s.port, '/api/terminal/command', session, { text: 'echo 21' });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers['retry-after']) > 0);
    // Approvals count against the same budget.
    assert.equal((await post(s.port, '/api/terminal/approve', session, { id: 'abc' })).status, 429);
    // Another session has its own budget.
    const other = await login(s.port);
    assert.equal((await post(s.port, '/api/terminal/command', other, { text: 'echo other' })).status, 202);
    // A minute later it is open again.
    clock += 60_000;
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal((await post(s.port, '/api/terminal/command', session, { text: 'echo later' })).status, 202);
  });
});

describe('dashboard terminal: running commands', () => {
  it('streams progress lines, then exactly one result, through handleCommand with the dashboard owner', async () => {
    onHandle = async (_text, progress) => {
      progress('Working out what to run...');
      progress(ESC + '[32mgreen' + ESC + '[0m line');
      progress('token ' + SECRET);
      return completed('built' + NL + 'key=' + SECRET + NL + ESC + '[1mbold' + ESC + '[0m');
    };
    const s = await startServer();
    const session = await login(s.port);
    const id = await startCommand(s.port, session, '  build it  ');
    const events = await streamOf(s.port, session, id);

    assert.deepEqual(calls, [{ kind: 'handle', arg: 'build it', owner: DASHBOARD_OWNER }]);
    assert.deepEqual(
      events.map((e) => e.event),
      ['progress', 'progress', 'progress', 'result'],
    );
    assert.equal(events[0]?.data, 'Working out what to run...');
    assert.equal(events[1]?.data, 'green line');
    const raw = JSON.stringify(events);
    assert.equal(raw.includes(SECRET), false);
    assert.equal(raw.includes('BBBBBBBBBBBBBBBBBBBB'), false);
    assert.equal(raw.includes(ESC), false);
    const result = events[3]?.data as Record<string, unknown>;
    assert.equal(result['status'], 'completed');
    assert.equal(result['command'], 'echo hi');
    assert.equal(result['exitCode'], 0);
    assert.equal(result['attempts'], 1);
    assert.equal(result['output'], 'built' + NL + 'key=sk-[REDACTED]' + NL + 'bold');
  });

  it('keeps a finished stream for a late subscriber, then drops it, and never shows it to another session', async () => {
    const s = await startServer();
    const session = await login(s.port);
    const other = await login(s.port);
    const id = await startCommand(s.port, session, 'echo hi');
    await new Promise((resolve) => setTimeout(resolve, 5));

    const late = await streamOf(s.port, session, id);
    assert.equal(late.filter((e) => e.event === 'result').length, 1);
    const foreign = await request(s.port, `/api/terminal/events?id=${id}`, { headers: { Cookie: other.cookie } });
    assert.equal(foreign.status, 404);

    clock += STREAM_RETENTION_MS;
    const gone = await request(s.port, `/api/terminal/events?id=${id}`, { headers: { Cookie: session.cookie } });
    assert.equal(gone.status, 404);
    assert.equal((await request(s.port, '/api/terminal/events?id=..%2F..', { headers: { Cookie: session.cookie } })).status, 404);
  });

  it('delivers progress live to a subscriber that joined while the command runs', async () => {
    let release: (result: CommandResult) => void = () => undefined;
    let report: ProgressReporter = () => undefined;
    onHandle = (_text, progress) =>
      new Promise((resolve) => {
        report = progress;
        release = resolve;
      });
    const s = await startServer();
    const session = await login(s.port);
    const id = await startCommand(s.port, session, 'slow thing');
    report('first');
    const pending = streamOf(s.port, session, id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    report('second');
    release(completed('done'));
    const events = await pending;
    assert.deepEqual(
      events.map((e) => [e.event, e.event === 'progress' ? e.data : '']),
      [
        ['progress', 'first'],
        ['progress', 'second'],
        ['result', ''],
      ],
    );
  });

  it("allows one command at a time and surfaces the daemon's busy result", async () => {
    let release: (result: CommandResult) => void = () => undefined;
    onHandle = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const s = await startServer();
    const session = await login(s.port);
    const id = await startCommand(s.port, session, 'slow thing');
    const second = await post(s.port, '/api/terminal/command', session, { text: 'another' });
    assert.equal(second.status, 409);
    assert.match(second.body, /already running/);
    release(completed('ok'));
    await streamOf(s.port, session, id);

    onHandle = async () => ({ status: 'busy', reason: 'A command is already running. Wait for it to finish.' });
    const busyId = await startCommand(s.port, session, 'from the terminal while Telegram runs');
    const events = await streamOf(s.port, session, busyId);
    assert.deepEqual(events.at(-1)?.data, {
      status: 'busy',
      reason: 'A command is already running. Wait for it to finish.',
    });
  });

  it('shows a free-tier limit as text', async () => {
    onHandle = async () => ({ status: 'limit_reached', message: 'You have used all 100 free commands this month.' });
    const s = await startServer();
    const session = await login(s.port);
    const events = await streamOf(s.port, session, await startCommand(s.port, session, 'ls'));
    assert.deepEqual(events.at(-1)?.data, {
      status: 'limit_reached',
      message: 'You have used all 100 free commands this month.',
    });
  });

  it('reports a daemon that throws as an error result, redacted', async () => {
    onHandle = async () => {
      throw new Error('boom ' + SECRET);
    };
    const s = await startServer();
    const session = await login(s.port);
    const events = await streamOf(s.port, session, await startCommand(s.port, session, 'ls'));
    const result = events.at(-1)?.data as Record<string, unknown>;
    assert.equal(result['status'], 'error');
    assert.equal(String(result['reason']).includes(SECRET), false);
    // The terminal is free again.
    assert.equal((await post(s.port, '/api/terminal/command', session, { text: 'ls' })).status, 202);
  });
});

describe('dashboard terminal: approvals', () => {
  const APPROVAL_ID = '0b5e4f0c-6c1f-4c55-9a39-1f1c2a3b4c5d';

  it("passes the daemon's approval id through, and approve claims it with the dashboard owner and streams", async () => {
    onHandle = async () => approvalNeeded(APPROVAL_ID);
    onApprove = async (_id, progress) => {
      progress('running rm');
      return completed('removed');
    };
    const s = await startServer();
    const session = await login(s.port);
    const first = await streamOf(s.port, session, await startCommand(s.port, session, 'delete build'));
    const result = first.at(-1)?.data as { status: string; approval: Record<string, unknown> };
    assert.equal(result.status, 'approval_required');
    assert.deepEqual(result.approval, {
      id: APPROVAL_ID,
      command: 'rm -rf build',
      description: 'Delete the build folder',
      reasons: ['It deletes files.'],
      expiresAt: 123456789,
      isDestructive: true,
    });

    const approve = await post(s.port, '/api/terminal/approve', session, { id: APPROVAL_ID });
    assert.equal(approve.status, 202);
    const streamId = (JSON.parse(approve.body) as { id: string }).id;
    const events = await streamOf(s.port, session, streamId);
    assert.deepEqual(calls.at(-1), { kind: 'approve', arg: APPROVAL_ID, owner: DASHBOARD_OWNER });
    assert.deepEqual(
      events.map((e) => e.event),
      ['progress', 'result'],
    );
    assert.equal((events[1]?.data as Record<string, unknown>)['output'], 'removed');
  });

  it("shows the daemon's own wording when it refuses the approval", async () => {
    onApprove = async () => ({
      status: 'rejected',
      reason: 'That approval expired. Send the command again if you still want it.',
    });
    const s = await startServer();
    const session = await login(s.port);
    const approve = await post(s.port, '/api/terminal/approve', session, { id: APPROVAL_ID });
    const events = await streamOf(s.port, session, (JSON.parse(approve.body) as { id: string }).id);
    assert.deepEqual(events.at(-1)?.data, {
      status: 'rejected',
      reason: 'That approval expired. Send the command again if you still want it.',
    });
  });

  it('ignores any "approved" flag: only the id reaches the daemon, and a bad id never does', async () => {
    const s = await startServer();
    const session = await login(s.port);
    const sneaky = await post(s.port, '/api/terminal/command', session, { text: 'rm -rf build', approved: true });
    await streamOf(s.port, session, (JSON.parse(sneaky.body) as { id: string }).id);
    assert.deepEqual(calls, [{ kind: 'handle', arg: 'rm -rf build', owner: DASHBOARD_OWNER }]);
    for (const id of ['', '../x', 'a b', 'x'.repeat(65), 7, null]) {
      assert.equal((await post(s.port, '/api/terminal/approve', session, { id })).status, 400, JSON.stringify(id));
      assert.equal((await post(s.port, '/api/terminal/deny', session, { id })).status, 400, JSON.stringify(id));
    }
    assert.equal(calls.length, 1);
  });

  it('deny calls daemon.deny with the dashboard owner and says what happened', async () => {
    const s = await startServer();
    const session = await login(s.port);
    const denied = await post(s.port, '/api/terminal/deny', session, { id: APPROVAL_ID });
    assert.equal(denied.status, 200);
    assert.deepEqual(JSON.parse(denied.body), { denied: true, message: 'Denied. Nothing was run.' });
    assert.deepEqual(calls, [{ kind: 'deny', arg: APPROVAL_ID, owner: DASHBOARD_OWNER }]);

    denyAnswer = false;
    const stale = await post(s.port, '/api/terminal/deny', session, { id: APPROVAL_ID });
    assert.deepEqual(JSON.parse(stale.body), {
      denied: false,
      message: 'That approval is no longer valid. It expired or was already handled.',
    });
  });
});

describe('dashboard terminal: pages and headers', () => {
  it('serves the terminal page with its own CSP, the CSRF meta tag and no inline script', async () => {
    const s = await startServer();
    const session = await login(s.port);
    const page = await request(s.port, '/terminal', { headers: { Cookie: session.cookie } });
    assert.equal(page.status, 200);
    for (const [name, value] of Object.entries(TERMINAL_SECURITY_HEADERS)) {
      assert.equal(page.headers[name.toLowerCase()], value, name);
    }
    assert.equal(
      page.headers['content-security-policy'],
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    assert.ok(page.body.includes('<script src="/terminal.js" defer></script>'));
    // The only script tag is the external file.
    assert.equal(page.body.split('<script').length, 2);
    assert.ok(page.body.includes('href="/"'));
    assert.ok(page.body.includes('name="viewport"'));
  });

  it('serves /terminal.js as application/javascript with nosniff, writing text only via textContent', async () => {
    const s = await startServer();
    const session = await login(s.port);
    const script = await request(s.port, '/terminal.js', { headers: { Cookie: session.cookie } });
    assert.equal(script.status, 200);
    assert.match(String(script.headers['content-type']), /^application[/]javascript/);
    assert.equal(script.headers['x-content-type-options'], 'nosniff');
    assert.ok(script.body.includes('textContent'));
    assert.equal(script.body.includes('innerHTML'), false);
    assert.equal(script.body.includes('outerHTML'), false);
    assert.equal(script.body.includes('insertAdjacentHTML'), false);
    assert.equal(script.body.includes('approved'), false);
  });

  it('serves a keyboard-accessible output log, Clear button and live status', async () => {
    const s = await startServer();
    const session = await login(s.port);
    const page = await request(s.port, '/terminal', { headers: { Cookie: session.cookie } });
    assert.match(page.body, /<div id="out"[^>]*role="log"[^>]*tabindex="0"/);
    assert.match(page.body, /<button id="clear"[^>]*type="button"[^>]*>Clear</);
    assert.match(page.body, /<div id="status"[^>]*role="status"[^>]*>Ready</);
    assert.ok(page.body.includes('<label for="cmd"'));
  });

  it('keeps request recall in memory and caps the output by line in the served script', async () => {
    const s = await startServer();
    const session = await login(s.port);
    const script = await request(s.port, '/terminal.js', { headers: { Cookie: session.cookie } });
    assert.equal(script.status, 200);
    for (const forbidden of ['innerHTML', 'localStorage', 'sessionStorage', 'eval(', 'new Function']) {
      assert.equal(script.body.includes(forbidden), false, forbidden);
    }
    for (const key of ['ArrowUp', 'ArrowDown', 'ctrlKey']) assert.ok(script.body.includes(key), key);
    assert.ok(script.body.includes('requests.length > 50'));
    assert.ok(script.body.includes('maxLines = 5000'));
    assert.ok(script.body.includes('split(newline)'));
    assert.ok(script.body.includes('out.removeChild(out.firstChild)'));
    assert.ok(script.body.includes('Lost the connection to Vigyl. The command may still be running; see history.'));
  });

  it('leaves the history page script-free with the old CSP, links the terminal, and names the dashboard owner', async () => {
    history.record(DASHBOARD_OWNER, { userMessage: 'from the browser', command: 'ls', status: 'completed', exitCode: 0 });
    const s = await startServer();
    const session = await login(s.port);
    const page = await request(s.port, '/', { headers: { Cookie: session.cookie } });
    assert.equal(page.status, 200);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      assert.equal(page.headers[name.toLowerCase()], value, name);
    }
    assert.equal(page.body.includes('<script'), false);
    assert.ok(page.body.includes('href="/terminal"'));
    assert.ok(page.body.includes('this computer (dashboard)'));
  });
});
