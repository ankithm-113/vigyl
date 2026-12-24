import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DashboardServer, readDashboardToken } from './dashboard';
import { IncidentStore } from './incidents';
import { WarRoomService } from './warroom';

let dir: string;
let server: DashboardServer | undefined;

function get(port: number, pathname: string, cookie?: string): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: '127.0.0.1:' + port };
    if (cookie !== undefined) headers['Cookie'] = cookie;
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function login(port: number): Promise<string> {
  const record = readDashboardToken(path.join(dir, '.vigyl'));
  assert.ok(record);
  const reply = await get(port, '/login?token=' + encodeURIComponent(record.token));
  assert.equal(reply.status, 303);
  return (reply.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
}

const source = { recentCommands: () => [], readLog: () => undefined };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-dash-warroom-'));
});

afterEach(async () => {
  if (server) await server.stop();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('dashboard: war rooms', () => {
  it('shows the open war rooms to a signed-in session, refreshing itself', async () => {
    const stateDir = path.join(dir, '.vigyl');
    const incidents = new IncidentStore({ stateDir });
    const rooms = new WarRoomService({ stateDir, incidents });
    const incident = incidents.open({ title: 'Checkout down', owner: 'x', severity: 'SEV1' });
    rooms.open(incident.id, 'x');
    rooms.claim(undefined, 'roll back the deploy', 'x');
    server = new DashboardServer({ port: 0, stateDir, source, warRooms: rooms });
    await server.start();
    const port = server.port;

    const anonymous = await get(port, '/warroom');
    assert.notEqual(anonymous.status, 200);
    const cookie = await login(port);
    const page = await get(port, '/warroom', cookie);
    assert.equal(page.status, 200);
    assert.ok(page.body.includes(incident.id));
    assert.ok(page.body.includes('roll back the deploy'));
    assert.ok(page.body.includes('http-equiv="refresh"'));
    assert.ok(!page.body.includes('<script'));
    const home = await get(port, '/', cookie);
    assert.ok(home.body.includes('href="/warroom"'));
  });

  it('answers 404 without war rooms', async () => {
    server = new DashboardServer({ port: 0, stateDir: path.join(dir, '.vigyl'), source });
    await server.start();
    const cookie = await login(server.port);
    assert.equal((await get(server.port, '/warroom', cookie)).status, 404);
  });
});
