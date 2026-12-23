/**
 * The local dashboard. Most of the effort is on what keeps it private: the
 * loopback bind, the token-to-cookie login, the Host check against DNS
 * rebinding, and that nothing but GET/HEAD is accepted.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { VigylConfigSchema, loadConfig, resetConfig } from './config';
import {
  DASHBOARD_HOST,
  DashboardServer,
  SECURITY_HEADERS,
  dashboardTokenPath,
  escapeHtml,
  readDashboardToken,
  renderableOutput,
  startDashboard,
  type DashboardSource,
} from './dashboard';
import { HistoryStore } from './history';
import { CommandLogStore } from './log-store';
import { logger } from './logger';

const SECRET = 'sk-proj-' + 'A'.repeat(40);

let dir: string;
let history: HistoryStore;
let logs: CommandLogStore;
let server: DashboardServer | undefined;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  pathname: string,
  options: { method?: string; host?: string; cookie?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: options.host ?? `127.0.0.1:${port}` };
    if (options.cookie !== undefined) headers['Cookie'] = options.cookie;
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
    req.end();
  });
}

function source(): DashboardSource {
  return {
    recentCommands: (limit) => history.recentAcrossChats(limit),
    readLog: (id) => logs.read(id),
    devices: () => [{ deviceId: 'abcdef0123456789abcdef01', label: 'my phone' }],
  };
}

async function startServer(): Promise<DashboardServer> {
  server = new DashboardServer({ port: 0, stateDir: path.join(dir, '.vigyl'), source: source() });
  await server.start();
  return server;
}

function token(): string {
  const record = readDashboardToken(path.join(dir, '.vigyl'));
  assert.ok(record);
  return record.token;
}

async function login(port: number): Promise<string> {
  const reply = await request(port, `/login?token=${encodeURIComponent(token())}`);
  assert.equal(reply.status, 303);
  const cookie = reply.headers['set-cookie']?.[0];
  assert.ok(cookie);
  return cookie.split(';')[0] ?? '';
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-dashboard-'));
  history = new HistoryStore(path.join(dir, 'history.json'));
  logs = new CommandLogStore(path.join(dir, 'logs'));
});

afterEach(async () => {
  if (server) await server.stop();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('dashboard: binding and the token file', () => {
  it('binds to 127.0.0.1 only', async () => {
    const s = await startServer();
    const address = s.address as AddressInfo;
    assert.equal(address.address, DASHBOARD_HOST);
    assert.equal(address.family, 'IPv4');
    assert.ok(s.port > 0);
  });

  it('writes the token file 0600 with the port, and removes it on stop', async () => {
    const s = await startServer();
    const file = dashboardTokenPath(path.join(dir, '.vigyl'));
    const record = readDashboardToken(path.join(dir, '.vigyl'));
    assert.ok(record);
    assert.equal(record.port, s.port);
    assert.equal(record.pid, process.pid);
    assert.ok(record.token.length >= 43);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    await s.stop();
    server = undefined;
    assert.equal(fs.existsSync(file), false);
  });

  it('a port in use is a warning, not a crash', async (t) => {
    const blocker = http.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = (blocker.address() as AddressInfo).port;
    const warnings: unknown[] = [];
    t.mock.method(logger, 'warn', (...args: unknown[]) => {
      warnings.push(args);
      return logger;
    });
    try {
      const result = await startDashboard({ port, stateDir: path.join(dir, '.vigyl'), source: source() });
      assert.equal(result, undefined);
      assert.equal(warnings.length, 1);
      assert.equal(fs.existsSync(dashboardTokenPath(path.join(dir, '.vigyl'))), false);
      // The process is still here and still serving the other listener.
      assert.equal(blocker.listening, true);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe('dashboard: login and sessions', () => {
  it('refuses a missing or wrong token with 401', async () => {
    const s = await startServer();
    assert.equal((await request(s.port, '/login')).status, 401);
    assert.equal((await request(s.port, '/login?token=wrong')).status, 401);
    const right = token();
    const sameLength = (right[0] === 'a' ? 'b' : 'a') + right.slice(1);
    assert.equal((await request(s.port, `/login?token=${sameLength}`)).status, 401);
  });

  it('trades the right token for an HttpOnly SameSite=Strict cookie and a 303 to /', async () => {
    const s = await startServer();
    const reply = await request(s.port, `/login?token=${encodeURIComponent(token())}`);
    assert.equal(reply.status, 303);
    assert.equal(reply.headers.location, '/');
    const cookie = reply.headers['set-cookie']?.[0] ?? '';
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.ok(cookie.includes('Path=/'));
    assert.doesNotMatch(cookie, /Secure/);
    // The session id is not the token.
    assert.equal(cookie.includes(token()), false);
  });

  it('requires the cookie for / and /command', async () => {
    const s = await startServer();
    assert.equal((await request(s.port, '/')).status, 401);
    assert.equal((await request(s.port, '/command/0123abcd')).status, 401);
    assert.equal((await request(s.port, '/', { cookie: 'vigyl_dashboard=forged' })).status, 401);
    const cookie = await login(s.port);
    assert.equal((await request(s.port, '/', { cookie })).status, 200);
  });

  it('locks login for a minute after 10 failures, even for the right token', async () => {
    const s = await startServer();
    for (let i = 0; i < 10; i++) {
      assert.equal((await request(s.port, '/login?token=nope')).status, 401);
    }
    const locked = await request(s.port, `/login?token=${encodeURIComponent(token())}`);
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers['retry-after']) > 0);
  });
});

describe('dashboard: request filtering', () => {
  it('rejects a foreign Host header with 403, even with a valid cookie', async () => {
    const s = await startServer();
    const cookie = await login(s.port);
    for (const host of [`evil.example:${s.port}`, `127.0.0.1:${s.port + 1}`, 'evil.example', '127.0.0.1']) {
      assert.equal((await request(s.port, '/', { host, cookie })).status, 403, host);
    }
    assert.equal((await request(s.port, '/', { host: `localhost:${s.port}`, cookie })).status, 200);
    // The login route is behind the same check.
    assert.equal((await request(s.port, `/login?token=${token()}`, { host: `evil.example:${s.port}` })).status, 403);
  });

  it('answers 405 to anything but GET and HEAD', async () => {
    const s = await startServer();
    const cookie = await login(s.port);
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const reply = await request(s.port, '/', { method, cookie });
      assert.equal(reply.status, 405, method);
      assert.equal(reply.headers['access-control-allow-origin'], undefined);
    }
    const head = await request(s.port, '/', { method: 'HEAD', cookie });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
  });

  it('sends the security headers on every response and no CORS headers', async () => {
    const s = await startServer();
    const cookie = await login(s.port);
    const replies = [
      await request(s.port, '/'),
      await request(s.port, '/', { cookie }),
      await request(s.port, '/login?token=x'),
      await request(s.port, '/', { host: 'evil.example' }),
      await request(s.port, '/', { method: 'POST' }),
      await request(s.port, '/nope', { cookie }),
    ];
    for (const reply of replies) {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(reply.headers[name.toLowerCase()], value, `${name} on ${reply.status}`);
      }
      for (const name of Object.keys(reply.headers)) {
        assert.equal(name.startsWith('access-control-'), false, name);
      }
    }
  });
});

describe('dashboard: pages', () => {
  it('renders history newest first, from every chat, HTML-escaped', async () => {
    history.record(42, { userMessage: 'first request', command: 'echo one', status: 'completed', exitCode: 0, at: 1000 });
    history.record('abcdef0123456789abcdef01', {
      userMessage: 'second <script>alert(1)</script>',
      command: 'echo "<b>two</b>"',
      status: 'failed',
      exitCode: 2,
      attempts: 3,
      at: 2000,
    });
    const s = await startServer();
    const cookie = await login(s.port);
    const page = await request(s.port, '/', { cookie });
    assert.equal(page.status, 200);
    assert.match(String(page.headers['content-type']), /text[/]html/);
    assert.equal(page.body.includes('<script>'), false);
    assert.ok(page.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(page.body.includes('&quot;&lt;b&gt;two&lt;/b&gt;&quot;'));
    assert.ok(page.body.indexOf('second') < page.body.indexOf('first request'), 'newest first');
    assert.ok(page.body.includes('my phone'));
    assert.ok(page.body.includes('Telegram chat 42'));
    assert.ok(page.body.includes('attempts: 3'));
    assert.ok(page.body.includes('exit: 2'));
  });

  it('shows stored output redacted, and 404 for unknown or malformed ids', async () => {
    const id = logs.write(`building${String.fromCharCode(10)}key=${SECRET}${String.fromCharCode(10)}<done>`, {
      command: 'make',
      exitCode: 0,
      attempts: 1,
      at: 3000,
    });
    assert.ok(id);
    history.record(7, { userMessage: 'build it', command: 'make', status: 'completed', exitCode: 0, commandId: id });
    const s = await startServer();
    const cookie = await login(s.port);

    const list = await request(s.port, '/', { cookie });
    assert.ok(list.body.includes(`href="/command/${id}"`));

    const page = await request(s.port, `/command/${id}`, { cookie });
    assert.equal(page.status, 200);
    assert.equal(page.body.includes(SECRET), false);
    assert.equal(page.body.includes('AAAAAAAAAAAAAAAAAAAA'), false);
    assert.ok(page.body.includes('sk-[REDACTED]'));
    assert.ok(page.body.includes('&lt;done&gt;'));

    assert.equal((await request(s.port, '/command/0000ffff', { cookie })).status, 404);
    assert.equal((await request(s.port, '/command/..%2Fhistory', { cookie })).status, 404);
  });

  it('keeps only the tail of long output, redacted before the cut', () => {
    // The secret sits across where a naive cut would land, so cutting first would leak its tail.
    const long = SECRET + ' ' + '.'.repeat(1000);
    assert.equal(renderableOutput(long, 1024 + 20).text.includes('AAAA'), false);
    const out = renderableOutput('line '.repeat(1000), 1024);
    assert.equal(out.truncated, true);
    assert.equal(Buffer.byteLength(out.text), 1024);
    const short = renderableOutput('a' + String.fromCharCode(27) + '[31mred' + String.fromCharCode(7));
    assert.equal(short.text, 'ared');
  });

  it('escapeHtml covers the five characters', () => {
    assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});

describe('dashboard config', () => {
  const base = (extra: Record<string, unknown> = {}) => ({
    workspace_root: os.tmpdir(),
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    ...extra,
  });

  it('defaults to enabled on 8473, with the terminal off', () => {
    assert.deepEqual(VigylConfigSchema.parse(base()).dashboard, { enabled: true, port: 8473, terminal: false });
  });

  it('VIGYL_DASHBOARD_PORT overrides the port', () => {
    const saved = process.env['VIGYL_DASHBOARD_PORT'];
    const file = path.join(dir, 'vigyl.config.json');
    fs.writeFileSync(file, JSON.stringify(base({ workspace_root: dir })));
    try {
      process.env['VIGYL_DASHBOARD_PORT'] = '9555';
      assert.equal(loadConfig(file).dashboard.port, 9555);
      process.env['VIGYL_DASHBOARD_PORT'] = '80';
      assert.throws(() => loadConfig(file), /dashboard.port/);
    } finally {
      if (saved === undefined) delete process.env['VIGYL_DASHBOARD_PORT'];
      else process.env['VIGYL_DASHBOARD_PORT'] = saved;
      resetConfig();
    }
  });

  it('validates the port range and refuses unknown keys such as host', () => {
    assert.equal(VigylConfigSchema.parse(base({ dashboard: { port: 1024 } })).dashboard.port, 1024);
    assert.equal(VigylConfigSchema.parse(base({ dashboard: { port: 65535 } })).dashboard.port, 65535);
    for (const dashboard of [
      { port: 80 },
      { port: 1023 },
      { port: 65536 },
      { port: 8473.5 },
      { enabled: 'yes' },
      { host: '0.0.0.0' },
    ]) {
      assert.equal(VigylConfigSchema.safeParse(base({ dashboard })).success, false, JSON.stringify(dashboard));
    }
  });
});
