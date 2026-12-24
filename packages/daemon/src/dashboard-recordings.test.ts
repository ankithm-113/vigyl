/**
 * The dashboard's recordings pages: a session is required, the events API
 * needs the session's CSRF token, a SAML user sees only their own, the
 * server strips every escape sequence before the page sees it, and the
 * player builds nothing from HTML.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DashboardServer, readDashboardToken } from './dashboard';
import { RECORDINGS_SCRIPT, RecordingsController } from './dashboard-recordings';
import { RecordingStore, castText } from './recordings';

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const NL = String.fromCharCode(10);
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
let dir: string;
let server: DashboardServer | undefined;
let recordings: RecordingStore;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-drec-')));
  recordings = new RecordingStore({
    stateDir: path.join(dir, '.vigyl'),
    settings: { enabled: true, retention_days: 30, max_mb: 50, terminal: true },
  });
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function start(withRecordings = true): Promise<DashboardServer> {
  server = new DashboardServer({
    port: 0,
    stateDir: path.join(dir, '.vigyl'),
    source: { recentCommands: () => [], readLog: () => undefined },
    ...(withRecordings ? { recordings } : {}),
  });
  await server.start();
  return server;
}

function request(port: number, pathname: string, options: { method?: string; headers?: Record<string, string>; host?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: options.host ?? '127.0.0.1:' + port, ...(options.headers ?? {}) };
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function login(port: number, id: string): Promise<{ cookie: string; csrf: string }> {
  const record = readDashboardToken(path.join(dir, '.vigyl'));
  assert.ok(record);
  const reply = await request(port, '/login?token=' + encodeURIComponent(record.token));
  const cookie = (reply.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
  const page = await request(port, '/recordings/' + id, { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  const marker = '<meta name="vigyl-csrf" content="';
  const startAt = page.body.indexOf(marker) + marker.length;
  return { cookie, csrf: page.body.slice(startAt, page.body.indexOf('"', startAt)) };
}

function hostileRecording(owner = 'dashboard:local'): string {
  const rec = recordings.start({ kind: 'command', title: 'cat notes.txt', owner });
  assert.ok(rec);
  const clipboard = Buffer.from('rm -rf ~').toString('base64');
  rec.write('hello ' + ESC + ']52;c;' + clipboard + BEL + ESC + ']0;pwned' + BEL + ESC + '[1mbold' + ESC + '[0m' + NL);
  rec.finish(0);
  return rec.id;
}

describe('the recordings pages', () => {
  it('needs a session for every route', async () => {
    const id = hostileRecording();
    const s = await start();
    for (const pathname of ['/recordings', '/recordings.js', '/recordings/' + id, '/api/recordings/' + id]) {
      assert.equal((await request(s.port, pathname)).status, 401, pathname);
    }
  });

  it('is 404 when recordings are not wired', async () => {
    const s = await start(false);
    const record = readDashboardToken(path.join(dir, '.vigyl'));
    assert.ok(record);
    const reply = await request(s.port, '/login?token=' + encodeURIComponent(record.token));
    const cookie = (reply.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
    assert.equal((await request(s.port, '/recordings', { headers: { Cookie: cookie } })).status, 404);
    assert.equal((await request(s.port, '/', { headers: { Cookie: cookie } })).body.includes('/recordings'), false);
  });

  it('keeps the Host check', async () => {
    const id = hostileRecording();
    const s = await start();
    assert.equal((await request(s.port, '/recordings/' + id, { host: 'evil.example:' + s.port })).status, 403);
  });

  it('lists recordings and serves a player page with one same-origin script', async () => {
    const id = hostileRecording();
    const s = await start();
    const session = await login(s.port, id);
    const list = await request(s.port, '/recordings', { headers: { Cookie: session.cookie } });
    assert.equal(list.status, 200);
    assert.ok(list.body.includes('/recordings/' + id));
    assert.equal(list.body.includes('<script'), false, 'the list page has no script');
    assert.match(String(list.headers['content-security-policy']), /script-src|default-src 'none'/);
    const home = await request(s.port, '/', { headers: { Cookie: session.cookie } });
    assert.ok(home.body.includes('href="/recordings"'));

    const player = await request(s.port, '/recordings/' + id, { headers: { Cookie: session.cookie } });
    assert.ok(player.body.includes('<script src="/recordings.js" defer></script>'));
    assert.match(String(player.headers['content-security-policy']), /script-src 'self'/);
    assert.equal((await request(s.port, '/recordings/20261220-100000-abcdef12', { headers: { Cookie: session.cookie } })).status, 404);
    assert.equal((await request(s.port, '/recordings/..%2F..%2Fetc', { headers: { Cookie: session.cookie } })).status, 404);
  });

  it('serves the events only with the session CSRF token, GET only', async () => {
    const id = hostileRecording();
    const s = await start();
    const session = await login(s.port, id);
    const api = '/api/recordings/' + id;
    assert.equal((await request(s.port, api, { headers: { Cookie: session.cookie } })).status, 403);
    assert.equal((await request(s.port, api, { headers: { Cookie: session.cookie, 'X-Vigyl-CSRF': 'x'.repeat(session.csrf.length) } })).status, 403);
    assert.equal((await request(s.port, api, { method: 'POST', headers: { Cookie: session.cookie, 'X-Vigyl-CSRF': session.csrf } })).status, 405);
    const ok = await request(s.port, api, { headers: { Cookie: session.cookie, 'X-Vigyl-CSRF': session.csrf } });
    assert.equal(ok.status, 200);
    const payload = JSON.parse(ok.body) as { events: Array<[number, string]> };
    const text = payload.events.map((event) => event[1]).join('');
    assert.equal(text, 'hello bold' + NL);
    assert.equal(ok.body.includes(Buffer.from('rm -rf ~').toString('base64')), false, 'the clipboard payload never reaches the page');
    assert.equal(ok.body.includes('pwned'), false, 'nor the title');
    for (const char of text) assert.ok(char.charCodeAt(0) >= 32 || char === NL);
  });

  it('shows a SAML user only their own recordings', () => {
    const mine = hostileRecording('saml:ana@example.test');
    const theirs = hostileRecording('dashboard:local');
    const controller = new RecordingsController(recordings);
    const viewer = { email: 'ana@example.test', csrfToken: 'c'.repeat(32) };
    const context = { csrfToken: viewer.csrfToken, owner: 'saml:ana@example.test', viewer };
    const call = (pathname: string, headers: Record<string, string> = {}): { status: number; body: string } => {
      const out = { status: 0, body: '' };
      const req = { method: 'GET', headers, resume: () => undefined } as unknown as http.IncomingMessage;
      const res = {
        headersSent: false,
        writeHead(status: number) {
          out.status = status;
          return this;
        },
        end(body?: string) {
          out.body = body ?? '';
        },
      } as unknown as http.ServerResponse;
      controller.handle(req, res, new URL('http://127.0.0.1' + pathname), context);
      return out;
    };
    const list = call('/recordings');
    assert.ok(list.body.includes(mine));
    assert.equal(list.body.includes(theirs), false);
    assert.ok(list.body.includes('Sign out'));
    assert.equal(call('/recordings/' + theirs).status, 404);
    assert.equal(call('/api/recordings/' + theirs, { 'x-vigyl-csrf': viewer.csrfToken }).status, 404);
    assert.equal(call('/api/recordings/' + mine, { 'x-vigyl-csrf': viewer.csrfToken }).status, 200);
  });

  it('has a player that never builds HTML from data', () => {
    assert.equal(RECORDINGS_SCRIPT.includes('innerHTML'), false);
    assert.equal(RECORDINGS_SCRIPT.includes('insertAdjacentHTML'), false);
    assert.equal(RECORDINGS_SCRIPT.includes('document.write'), false);
    assert.ok(RECORDINGS_SCRIPT.includes('createTextNode'));
    assert.ok(RECORDINGS_SCRIPT.includes("'X-Vigyl-CSRF': csrf"));
  });
});

describe('terminal session recordings', () => {
  it('records what one browser session showed, in one file, and closes it on stop', async () => {
    server = new DashboardServer({
      port: 0,
      stateDir: path.join(dir, '.vigyl'),
      source: {
        recentCommands: () => [],
        readLog: () => undefined,
        terminal: {
          handleCommand: async (_text, onProgress) => {
            onProgress('Running: ls');
            return { status: 'completed', command: 'ls', description: 'List', attempts: 1, exitCode: 0, output: 'a.txt' + NL + 'b.txt', patches: [], recordingId: '20261220-100000-abcdef12' };
          },
          approve: async () => ({ status: 'error', reason: 'none' }),
          deny: () => false,
        },
      },
      terminalOptions: { recorder: { open: (owner) => recordings.beginTerminal(owner) } },
    });
    await server.start();
    const port = server.port;
    const record = readDashboardToken(path.join(dir, '.vigyl'));
    assert.ok(record);
    const reply = await request(port, '/login?token=' + encodeURIComponent(record.token));
    const cookie = (reply.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
    const page = await request(port, '/terminal', { headers: { Cookie: cookie } });
    const marker = '<meta name="vigyl-csrf" content="';
    const at = page.body.indexOf(marker) + marker.length;
    const csrf = page.body.slice(at, page.body.indexOf('"', at));
    const body = JSON.stringify({ text: 'list files' });
    const posted = await new Promise<Reply>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/terminal/command',
          method: 'POST',
          headers: {
            Host: '127.0.0.1:' + port,
            Cookie: cookie,
            Origin: 'http://127.0.0.1:' + port,
            'X-Vigyl-CSRF': csrf,
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(body)),
          },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf-8');
          res.on('data', (chunk: string) => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
        },
      );
      req.on('error', reject);
      req.write(body);
      req.end();
    });
    assert.equal(posted.status, 202);
    const streamId = (JSON.parse(posted.body) as { id: string }).id;
    // The stream ends once the result is in; the result carries the recording id.
    const events = await request(port, '/api/terminal/events?id=' + encodeURIComponent(streamId), { headers: { Cookie: cookie } });
    assert.ok(events.body.includes('"recordingId":"20261220-100000-abcdef12"'));
    await server.stop();
    server = undefined;

    const list = recordings.list();
    assert.equal(list.length, 1);
    assert.equal(list[0]?.kind, 'terminal');
    assert.equal(list[0]?.owner, 'dashboard:local');
    assert.ok(list[0]?.endedAt, 'closed when the dashboard stopped');
    const data = recordings.read(list[0]?.id ?? '');
    assert.ok(data);
    const text = castText(data);
    assert.ok(text.includes('> list files'));
    assert.ok(text.includes('Running: ls'));
    assert.ok(text.includes('a.txt' + NL + 'b.txt'));
    assert.ok(text.includes('[completed, exit 0]'));
  });

  it('records nothing when recordings.terminal is off', () => {
    const off = new RecordingStore({
      stateDir: path.join(dir, '.vigyl'),
      settings: { enabled: true, retention_days: 30, max_mb: 50, terminal: false },
    });
    assert.equal(off.beginTerminal('dashboard:local'), undefined);
  });
});
