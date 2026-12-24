import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { IncidentStore } from './incidents';
import { WarRoomError, WarRoomService, formatWarRoom, parseWarRoomCommand, renderWarRoomBody, type WarRoomView } from './warroom';
import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  VigylWebSocketServer,
  sign,
  type AuthorizedDevice,
  type WsDaemonLike,
} from './ws-server';

let dir: string;
let incidents: IncidentStore;

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-warroom-')));
  incidents = new IncidentStore({ stateDir: dir });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function service(): WarRoomService {
  return new WarRoomService({ stateDir: dir, incidents, nameOf: (owner) => (owner === 'dev-1' ? 'Asha' : owner) });
}

describe('parseWarRoomCommand', () => {
  it('reads every form, with and without an incident id', () => {
    assert.equal(parseWarRoomCommand('/incident list'), undefined);
    assert.deepEqual(parseWarRoomCommand('/warroom'), { action: 'list' });
    assert.deepEqual(parseWarRoomCommand('/warroom inc-20261225-abcdef'), { action: 'open', incidentId: 'inc-20261225-abcdef' });
    assert.deepEqual(parseWarRoomCommand('/warroom claim check the db'), { action: 'claim', task: 'check the db' });
    assert.deepEqual(parseWarRoomCommand('/warroom claim inc-20261225-abcdef roll back'), { action: 'claim', incidentId: 'inc-20261225-abcdef', task: 'roll back' });
    assert.deepEqual(parseWarRoomCommand('/warroom release 2'), { action: 'release', n: 2 });
    assert.deepEqual(parseWarRoomCommand('/warroom status rolling back now'), { action: 'status', text: 'rolling back now' });
    assert.deepEqual(parseWarRoomCommand('/warroom close'), { action: 'close' });
    assert.equal(parseWarRoomCommand('/warroom release x')?.action, 'usage');
    assert.equal(parseWarRoomCommand('/warroom claim')?.action, 'usage');
    assert.equal(parseWarRoomCommand('/warroom nonsense')?.action, 'usage');
  });
});

describe('WarRoomService', () => {
  it('opens a room, takes claims, sets the status line and shows the timeline', () => {
    const incident = incidents.open({ title: 'API errors', owner: 'dev-1', severity: 'SEV2' });
    incidents.addNote(incident.id, 'looking at the logs', 'dev-1');
    const rooms = service();
    const seen: WarRoomView[] = [];
    rooms.on((view) => seen.push(view));

    rooms.open(incident.id, 'dev-1');
    rooms.claim(undefined, 'check the database', 'dev-1');
    rooms.claim(incident.id, 'talk to customers', 'dev-2');
    const view = rooms.setStatus(undefined, 'Rolling back the 14:00 deploy', 'dev-2');

    assert.equal(view.incidentStatus, 'investigating');
    assert.equal(view.severity, 'SEV2');
    assert.deepEqual(view.claims.map((claim) => [claim.n, claim.task, claim.by]), [
      [1, 'check the database', 'Asha'],
      [2, 'talk to customers', 'dev-2'],
    ]);
    assert.equal(view.statusLine?.text, 'Rolling back the 14:00 deploy');
    assert.ok(view.latest.some((event) => event.text === 'looking at the logs'));
    assert.equal(seen.length, 4, 'open, two claims and the status each pushed a view');
    assert.match(formatWarRoom(view), /Who is doing what/);
  });

  it('opening again shows the same room, and only the claimer or opener may release', () => {
    const incident = incidents.open({ title: 'Disk full', owner: 'dev-1' });
    const rooms = service();
    rooms.open(incident.id, 'dev-1');
    rooms.claim(undefined, 'clean /tmp', 'dev-2');
    assert.equal(rooms.open(incident.id, 'dev-3').claims.length, 1);
    assert.throws(() => rooms.release(undefined, 1, 'dev-3'), WarRoomError);
    assert.equal(rooms.release(undefined, 1, 'dev-1').claims.length, 0);
  });

  it('needs the id when two rooms are open, refuses unknown incidents and cleans text', () => {
    const a = incidents.open({ title: 'A', owner: 'x' });
    const b = incidents.open({ title: 'B', owner: 'x' });
    const rooms = service();
    rooms.open(a.id, 'x');
    rooms.open(b.id, 'x');
    assert.throws(() => rooms.claim(undefined, 'task', 'x'), /More than one war room/);
    assert.throws(() => rooms.open('inc-20990101-000000', 'x'), WarRoomError);
    const bell = String.fromCharCode(7);
    const view = rooms.claim(b.id, 'fix' + bell + ' it', 'x');
    assert.equal(view.claims[0]!.task, 'fix it');
  });

  it('closes a room and leaves it out of the open views', () => {
    const incident = incidents.open({ title: 'A', owner: 'x' });
    const rooms = service();
    rooms.open(incident.id, 'x');
    assert.equal(rooms.views().length, 1);
    rooms.close(undefined, 'x');
    assert.equal(rooms.views().length, 0);
    assert.throws(() => rooms.claim(undefined, 'late', 'x'), /No war room is open/);
  });

  it('renders the dashboard body with everything escaped', () => {
    const incident = incidents.open({ title: '<script>x</script>', owner: 'x' });
    const rooms = service();
    const view = rooms.open(incident.id, 'x');
    const html = renderWarRoomBody([view]);
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('&lt;script&gt;'));
  });
});

describe('the warroom frame', () => {
  it('reaches every authenticated device when a room changes', async () => {
    const { WebSocket } = await import('ws');
    const deviceA: AuthorizedDevice = { deviceId: 'phone-aaa111', secret: 'a'.repeat(64), label: 'A' };
    const deviceB: AuthorizedDevice = { deviceId: 'phone-bbb222', secret: 'b'.repeat(64), label: 'B' };
    const rooms = service();
    const daemon: WsDaemonLike = {
      handleCommand: async () => ({ status: 'completed' }),
      approve: async () => ({ status: 'completed' }),
      deny: () => true,
      warRooms: rooms,
    };
    const server = new VigylWebSocketServer(daemon, {
      port: 0,
      host: '127.0.0.1',
      workspaceRoot: dir,
      devices: new Map([
        [deviceA.deviceId, deviceA],
        [deviceB.deviceId, deviceB],
      ]),
      keepaliveMs: 60_000,
    });
    const port = await server.start();
    const open = (device: AuthorizedDevice): Promise<import('ws').WebSocket> =>
      new Promise((resolve, reject) => {
        const timestamp = String(Date.now());
        const nonce = randomBytes(12).toString('hex');
        const socket = new WebSocket('ws://127.0.0.1:' + port, {
          headers: {
            [HEADER_DEVICE]: device.deviceId,
            [HEADER_TIMESTAMP]: timestamp,
            [HEADER_NONCE]: nonce,
            [HEADER_SIGNATURE]: sign(device.secret, device.deviceId, timestamp, nonce),
          },
        });
        socket.once('message', () => resolve(socket)); // hello
        socket.once('error', reject);
      });
    const frame = (socket: import('ws').WebSocket): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        socket.on('message', (data) => {
          const event = JSON.parse(String(data)) as Record<string, unknown>;
          if (event.type === 'warroom') resolve(event);
        });
      });
    try {
      const a = await open(deviceA);
      const b = await open(deviceB);
      const gotA = frame(a);
      const gotB = frame(b);
      const incident = incidents.open({ title: 'Checkout down', owner: 'x', severity: 'SEV1' });
      rooms.open(incident.id, 'x');
      const [eventA, eventB] = await Promise.all([gotA, gotB]);
      for (const event of [eventA, eventB]) {
        assert.equal(event.id, 'warroom');
        const payload = event.payload as WarRoomView;
        assert.equal(payload.incidentId, incident.id);
        assert.equal(payload.severity, 'SEV1');
        assert.deepEqual(payload.claims, []);
      }
      a.close();
      b.close();
    } finally {
      await server.stop();
    }
  });
});
