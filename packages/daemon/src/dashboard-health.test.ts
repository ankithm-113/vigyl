/**
 * The dashboard's /health page and /health/map.json (part 2): behind the
 * login like every other page, the map drawn as an inline SVG, names escaped.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DashboardServer, readDashboardToken } from './dashboard';
import type { DashboardHealthSource } from './dashboard-health';
import type { HealthSnapshot } from './host-stats';
import type { ServiceGraph } from './service-map';

let dir: string;
let server: DashboardServer | undefined;

function get(port: number, pathname: string, cookie?: string): Promise<{ status: number; type: string; body: string; cookie?: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: '127.0.0.1:' + port };
    if (cookie !== undefined) headers['Cookie'] = cookie;
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => {
        const set = res.headers['set-cookie']?.[0];
        resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body, ...(set === undefined ? {} : { cookie: set.split(';')[0] ?? '' }) });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const SNAPSHOT: HealthSnapshot = {
  at: 0,
  platform: 'linux',
  hostname: 'box',
  uptimeSeconds: 3600,
  cores: 2,
  cpuPercent: 12,
  memory: { totalBytes: 1024, usedBytes: 512, percent: 50 },
  disks: { ok: true, value: [{ mount: '/', filesystem: '/dev/sda1', sizeBytes: 100, usedBytes: 50, availableBytes: 50, percent: 50 }] },
  load: { ok: true, value: [0.1, 0.2, 0.3] },
  network: { ok: false, reason: 'not available on this OS' },
  topCpu: { ok: true, value: [] },
  topMemory: { ok: true, value: [] },
};

const GRAPH: ServiceGraph = {
  nodes: [{ id: 'container:<b>x</b>', kind: 'container', label: '<b>x</b>', healthy: false, detail: 'exited' }],
  edges: [],
  notes: [],
};

const health: DashboardHealthSource = {
  snapshot: async () => SNAPSHOT,
  serviceGraph: async () => GRAPH,
  uptimeText: async () => 'Uptime text',
  forecastText: () => 'Forecast text',
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-dash-health-'));
});
afterEach(async () => {
  if (server) await server.stop();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('dashboard /health', () => {
  it('needs the login, then shows the snapshot, the SVG map and the tables', async () => {
    server = new DashboardServer({ port: 0, stateDir: path.join(dir, '.vigyl'), source: { recentCommands: () => [], readLog: () => undefined }, health });
    await server.start();
    const port = server.port;
    assert.equal((await get(port, '/health')).status, 401);
    const token = readDashboardToken(path.join(dir, '.vigyl'))?.token ?? '';
    const login = await get(port, '/login?token=' + encodeURIComponent(token));
    assert.equal(login.status, 303);
    const cookie = login.cookie ?? '';

    const home = await get(port, '/', cookie);
    assert.ok(home.body.includes('href="/health"'));

    const page = await get(port, '/health', cookie);
    assert.equal(page.status, 200);
    assert.ok(page.body.includes('<svg '));
    assert.ok(page.body.includes('CPU     12.0% of 2 cores'));
    assert.ok(page.body.includes('Uptime text') && page.body.includes('Forecast text'));
    assert.ok(!page.body.includes('<b>x</b>'), 'node names are escaped');

    const map = await get(port, '/health/map.json', cookie);
    assert.equal(map.status, 200);
    assert.match(map.type, new RegExp('application/json'));
    assert.equal((JSON.parse(map.body) as ServiceGraph).nodes.length, 1);
  });

  it('answers 404 without a health source', async () => {
    server = new DashboardServer({ port: 0, stateDir: path.join(dir, '.vigyl'), source: { recentCommands: () => [], readLog: () => undefined } });
    await server.start();
    const token = readDashboardToken(path.join(dir, '.vigyl'))?.token ?? '';
    const login = await get(server.port, '/login?token=' + encodeURIComponent(token));
    assert.equal((await get(server.port, '/health', login.cookie)).status, 404);
  });
});
