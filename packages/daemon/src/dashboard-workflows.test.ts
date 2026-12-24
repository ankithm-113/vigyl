/**
 * The workflow editor on the local dashboard: a session is required, every
 * POST needs the exact Origin and the session's CSRF token, Save only writes
 * a valid workflow, and the page script builds nothing from HTML.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DashboardServer, readDashboardToken } from './dashboard';
import { WORKFLOW_SCRIPT, type WorkflowEditorSource } from './dashboard-workflows';
import { SecurityLayer } from './security';
import { formatPlan, loadWorkflows, saveWorkflow, validateWorkflowSource, type WorkflowRiskContext } from './workflows';

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let dir: string;
let server: DashboardServer | undefined;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-dwf-')));
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

function source(): WorkflowEditorSource {
  const context: WorkflowRiskContext = {
    findTool: () => undefined,
    triggers: [],
    security: new SecurityLayer(dir),
    loadRunbook: () => undefined,
  };
  return {
    list: () => loadWorkflows(dir, context).files.map((f) => ({ name: f.name, source: f.source, ok: f.validation.ok, errors: f.validation.ok ? [] : f.validation.errors })),
    validate: (text) => {
      const v = validateWorkflowSource(text, context);
      return { ok: v.ok, errors: v.ok ? [] : v.errors, steps: v.plan.map((p) => ({ index: p.index, run: p.run, risk: p.risk, verdict: p.verdict, reasons: p.reasons })), plan: formatPlan(v) };
    },
    save: (name, text) => {
      const saved = saveWorkflow(dir, name, text, context);
      return saved.ok ? { ok: true, errors: [] } : { ok: false, errors: saved.errors };
    },
    dryRun: (name) => {
      const found = loadWorkflows(dir, context).files.find((f) => f.name === name);
      return found === undefined ? undefined : formatPlan(found.validation);
    },
  };
}

async function start(withEditor = true): Promise<DashboardServer> {
  server = new DashboardServer({
    port: 0,
    stateDir: path.join(dir, '.vigyl'),
    source: { recentCommands: () => [], readLog: () => undefined },
    ...(withEditor ? { workflows: source() } : {}),
  });
  await server.start();
  return server;
}

function request(port: number, pathname: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: '127.0.0.1:' + port, ...(options.headers ?? {}) };
    if (options.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(options.body));
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function login(port: number): Promise<{ cookie: string; csrf: string }> {
  const record = readDashboardToken(path.join(dir, '.vigyl'));
  assert.ok(record);
  const reply = await request(port, '/login?token=' + encodeURIComponent(record.token));
  const cookie = (reply.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
  const page = await request(port, '/workflows', { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  const marker = '<meta name="vigyl-csrf" content="';
  const startAt = page.body.indexOf(marker) + marker.length;
  return { cookie, csrf: page.body.slice(startAt, page.body.indexOf('"', startAt)) };
}

function post(port: number, pathname: string, session: { cookie: string; csrf: string }, body: unknown, overrides: { origin?: string | null; csrf?: string | null; contentType?: string } = {}): Promise<Reply> {
  const headers: Record<string, string> = { Cookie: session.cookie, 'Content-Type': overrides.contentType ?? 'application/json' };
  const origin = overrides.origin === undefined ? 'http://127.0.0.1:' + port : overrides.origin;
  if (origin !== null) headers['Origin'] = origin;
  const csrf = overrides.csrf === undefined ? session.csrf : overrides.csrf;
  if (csrf !== null) headers['X-Vigyl-CSRF'] = csrf;
  return request(port, pathname, { method: 'POST', headers, body: JSON.stringify(body) });
}

const GOOD = JSON.stringify({ name: 'disk-check', steps: [{ run: 'request', with: { text: 'show disk usage' } }, { if: 'steps.0.failed', run: 'notify.app', with: { text: 'disk check failed' } }] });
const BAD = JSON.stringify({ name: 'wipe', steps: [{ run: 'request', with: { text: 'delete everything in /tmp' } }] });

describe('the workflow editor', () => {
  it('needs a session for every route', async () => {
    const s = await start();
    for (const pathname of ['/workflows', '/workflows.js', '/api/workflows']) {
      assert.equal((await request(s.port, pathname)).status, 401, pathname);
    }
    assert.equal((await request(s.port, '/api/workflows/validate', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:' + s.port }, body: '{"source":"{}"}' })).status, 401);
  });

  it('is 404 when the daemon did not provide it', async () => {
    const s = await start(false);
    const record = readDashboardToken(path.join(dir, '.vigyl'));
    const reply = await request(s.port, '/login?token=' + encodeURIComponent(record?.token ?? ''));
    const cookie = (reply.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
    assert.equal((await request(s.port, '/workflows', { headers: { Cookie: cookie } })).status, 404);
  });

  it('refuses a POST without the exact Origin, the CSRF token or JSON', async () => {
    const s = await start();
    const session = await login(s.port);
    const wrong = (session.csrf[0] === 'a' ? 'b' : 'a') + session.csrf.slice(1);
    for (const csrf of [null, '', wrong]) {
      assert.equal((await post(s.port, '/api/workflows/save', session, { name: 'disk-check', source: GOOD }, { csrf })).status, 403, String(csrf));
    }
    for (const origin of [null, 'http://127.0.0.1:' + s.port + '.evil.example', 'https://vigyl.dev']) {
      assert.equal((await post(s.port, '/api/workflows/save', session, { name: 'disk-check', source: GOOD }, { origin })).status, 403, String(origin));
    }
    assert.equal((await post(s.port, '/api/workflows/validate', session, { source: GOOD }, { contentType: 'text/plain' })).status, 415);
    assert.equal(fs.existsSync(path.join(dir, '.vigyl', 'workflows', 'disk-check.json')), false, 'nothing was written');
    assert.equal((await request(s.port, '/api/workflows/save', { headers: { Cookie: session.cookie } })).status, 405, 'GET cannot save');
  });

  it('validates live, saves only a valid workflow, lists it and dry-runs it', async () => {
    const s = await start();
    const session = await login(s.port);
    const valid = JSON.parse((await post(s.port, '/api/workflows/validate', session, { source: GOOD })).body) as { ok: boolean; steps: unknown[] };
    assert.equal(valid.ok, true);
    assert.equal(valid.steps.length, 2);
    const invalid = JSON.parse((await post(s.port, '/api/workflows/validate', session, { source: BAD })).body) as { ok: boolean; errors: string[] };
    assert.equal(invalid.ok, false);
    assert.ok(invalid.errors.some((e) => e.includes('destructive')));

    assert.equal((await post(s.port, '/api/workflows/save', session, { name: 'wipe', source: BAD })).status, 422);
    assert.equal((await post(s.port, '/api/workflows/save', session, { name: '../evil', source: GOOD })).status, 400);
    assert.equal((await post(s.port, '/api/workflows/save', session, { name: 'disk-check', source: GOOD })).status, 200);

    const list = JSON.parse((await request(s.port, '/api/workflows', { headers: { Cookie: session.cookie } })).body) as { workflows: Array<{ name: string; ok: boolean }> };
    assert.deepEqual(list.workflows.map((w) => [w.name, w.ok]), [['disk-check', true]]);
    const dry = await post(s.port, '/api/workflows/dry-run', session, { name: 'disk-check' });
    assert.equal(dry.status, 200);
    assert.ok((JSON.parse(dry.body) as { text: string }).text.includes('nothing is run'));
    assert.equal((await post(s.port, '/api/workflows/dry-run', session, { name: 'missing' })).status, 404);
  });

  it('serves the script from this origin only, and the script never writes HTML', async () => {
    const s = await start();
    const session = await login(s.port);
    const page = await request(s.port, '/workflows', { headers: { Cookie: session.cookie } });
    assert.ok(String(page.headers['content-security-policy']).includes("script-src 'self'"));
    assert.ok(!page.body.includes('<script>'), 'no inline script');
    assert.ok(!WORKFLOW_SCRIPT.includes('innerHTML'));
    assert.ok(!WORKFLOW_SCRIPT.includes('eval('));
    const history = await request(s.port, '/', { headers: { Cookie: session.cookie } });
    assert.ok(history.body.includes('href="/workflows"'));
  });
});
