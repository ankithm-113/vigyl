/**
 * The dashboard's /inbox and /panels (part 3, 165 and 167): behind the login,
 * read-only (no form, no script), the inbox asked for the operator's view,
 * a panel with the source under its number, 404 without the feature.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DashboardServer, readDashboardToken } from './dashboard';
import { INBOX_OPERATOR, buildInbox } from './inbox';
import { PanelService, PanelStore, validatePanelDef } from './panels';

let dir: string;
let server: DashboardServer | undefined;

function get(port: number, pathname: string, cookie?: string): Promise<{ status: number; body: string; cookie?: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: '127.0.0.1:' + port };
    if (cookie !== undefined) headers['Cookie'] = cookie;
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => {
        const set = res.headers['set-cookie']?.[0];
        resolve({ status: res.statusCode ?? 0, body, ...(set === undefined ? {} : { cookie: set.split(';')[0] ?? '' }) });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-dash-p3-'));
});
afterEach(async () => {
  if (server) await server.stop();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('dashboard /inbox and /panels', () => {
  it('shows both behind the login, read-only', async () => {
    const stateDir = path.join(dir, '.vigyl');
    const viewers: string[] = [];
    const sources = {
      approvals: () => [{ id: 'a1', store: 'commands', what: 'rm -rf build', reasons: ['destructive'], requestedAt: Date.now(), expiresAt: Date.now() + 60_000, owner: 'phone-1' }],
      risk: () => 'destructive' as const,
    };
    const def = validatePanelDef({ title: 'CPU', type: 'stat', template: 'health.cpu', params: {} });
    assert.ok(def.ok);
    const panels = new PanelService({ stateDir, fetchers: { health: async () => ({ cpuPercent: 12, memoryPercent: 30 }) } });
    new PanelStore(stateDir).save({ version: 1, id: 'cpu-abc123', title: 'Host', ask: 'cpu', createdAt: new Date().toISOString(), panels: [def.panel] });
    server = new DashboardServer({
      port: 0,
      stateDir,
      source: { recentCommands: () => [], readLog: () => undefined },
      inbox: { items: (viewer) => (viewers.push(viewer), buildInbox(sources, viewer)) },
      panels,
    });
    await server.start();
    const port = server.port;
    assert.equal((await get(port, '/inbox')).status, 401);
    const token = readDashboardToken(stateDir)?.token ?? '';
    const cookie = (await get(port, '/login?token=' + encodeURIComponent(token))).cookie ?? '';
    const home = await get(port, '/', cookie);
    assert.ok(home.body.includes('href="/inbox"') && home.body.includes('href="/panels"'));
    const inbox = await get(port, '/inbox', cookie);
    assert.equal(inbox.status, 200);
    assert.deepEqual(viewers, [INBOX_OPERATOR]);
    assert.ok(inbox.body.includes('rm -rf build'));
    assert.equal(inbox.body.includes('<form'), false);
    assert.equal(inbox.body.includes('<script'), false);
    const list = await get(port, '/panels', cookie);
    assert.ok(list.body.includes('href="/panels/cpu-abc123"'));
    const panel = await get(port, '/panels/cpu-abc123', cookie);
    assert.equal(panel.status, 200);
    assert.ok(panel.body.includes('source: health: cpu'));
    assert.equal((await get(port, '/panels/..%2Fdashboard', cookie)).status, 404);
  });

  it('answers 404 without them', async () => {
    const stateDir = path.join(dir, '.vigyl');
    server = new DashboardServer({ port: 0, stateDir, source: { recentCommands: () => [], readLog: () => undefined } });
    await server.start();
    const token = readDashboardToken(stateDir)?.token ?? '';
    const cookie = (await get(server.port, '/login?token=' + encodeURIComponent(token))).cookie ?? '';
    assert.equal((await get(server.port, '/inbox', cookie)).status, 404);
    assert.equal((await get(server.port, '/panels', cookie)).status, 404);
  });
});
