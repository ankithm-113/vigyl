import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import { buildCatalog, type Catalog } from './catalog';
import type { CommandRunner } from './log-analyzer';
import {
  SYSTEMCTL_FAILED,
  SYSTEMCTL_RUNNING,
  buildServiceGraph,
  dockerSocket,
  fetchDockerContainers,
  listContainers,
  listSystemdUnits,
  parseDockerContainers,
  parseSystemctlUnits,
  renderAsciiMap,
  renderSvgMap,
} from './service-map';

const NL = String.fromCharCode(10);
const lines = (...rows: string[]): string => rows.join(NL);

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const RUNNING = lines(
  'UNIT                     LOAD   ACTIVE SUB     DESCRIPTION',
  'nginx.service            loaded active running A high performance web server',
  'ssh.service              loaded active running OpenBSD Secure Shell server',
  'postgresql@16-main.service loaded active running PostgreSQL Cluster 16-main',
  '',
  'LOAD   = Reflects whether the unit definition was properly loaded.',
  '3 loaded units listed.',
);
const FAILED = lines('UNIT           LOAD   ACTIVE SUB    DESCRIPTION', 'worker.service loaded failed failed Queue worker', '1 loaded units listed.');

const DOCKER = [
  { Id: 'abcdef1234567890', Names: ['/web'], Image: 'nginx:1.27', State: 'running', Status: 'Up 3 hours (healthy)', Ports: [{ IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }] },
  { Id: '1234567890abcdef', Names: ['/queue'], Image: 'redis:7', State: 'running', Status: 'Up 2 hours (unhealthy)', Ports: [{ PrivatePort: 6379, Type: 'tcp' }] },
  { Id: 'ffff', Names: ['/old'], Image: 'busybox', State: 'exited', Status: 'Exited (1) 5 minutes ago', Ports: [] },
  'not a container',
];

function catalog(): Catalog {
  const result = buildCatalog({
    services: [
      { name: 'checkout', tier: 1, depends_on: ['web', 'nginx'] },
      { name: 'web', tier: 2 },
      { name: 'nginx', tier: 2 },
    ],
  });
  assert.ok(result.ok);
  return result.catalog;
}

describe('discovery parsing', () => {
  it('reads systemctl list-units --plain, skipping the legend', () => {
    const units = parseSystemctlUnits(RUNNING);
    assert.deepEqual(units.map((u) => u.unit), ['nginx.service', 'ssh.service', 'postgresql@16-main.service']);
    assert.equal(units[0]!.description, 'A high performance web server');
    assert.equal(parseSystemctlUnits(FAILED)[0]!.active, 'failed');
  });

  it('reads the Engine API container list and skips what is not a container', () => {
    const containers = parseDockerContainers(DOCKER);
    assert.equal(containers.length, 3);
    assert.deepEqual(containers[0], { id: 'abcdef123456', name: 'web', image: 'nginx:1.27', state: 'running', status: 'Up 3 hours (healthy)', ports: [{ privatePort: 80, publicPort: 8080, type: 'tcp' }] });
    assert.deepEqual(parseDockerContainers({ message: 'nope' }), []);
  });

  it('runs systemctl with fixed argument arrays, and only on Linux', async () => {
    const calls: Array<readonly string[]> = [];
    const runner: CommandRunner = async (file, args) => {
      assert.equal(file, 'systemctl');
      calls.push(args);
      return { kind: 'ok', stdout: args.includes('--state=failed') ? FAILED : RUNNING };
    };
    const result = await listSystemdUnits({ platform: 'linux', runner });
    assert.deepEqual(calls, [SYSTEMCTL_RUNNING, SYSTEMCTL_FAILED]);
    assert.equal(result.ok && result.value.length, 4);
    assert.deepEqual(await listSystemdUnits({ platform: 'darwin', runner }), { ok: false, reason: 'systemd: not available on this OS' });
  });

  it('finds the Docker socket from DOCKER_HOST or the usual places', () => {
    assert.equal(dockerSocket({ DOCKER_HOST: 'unix:///tmp/d.sock' }, 'linux', (p) => p === '/tmp/d.sock'), '/tmp/d.sock');
    assert.equal(dockerSocket({ DOCKER_HOST: 'tcp://10.0.0.5:2376' }, 'linux', () => true), undefined);
    assert.equal(dockerSocket({}, 'linux', (p) => p === '/var/run/docker.sock'), '/var/run/docker.sock');
    assert.equal(dockerSocket({ HOME: '/Users/me' }, 'darwin', (p) => p === '/Users/me/.docker/run/docker.sock'), '/Users/me/.docker/run/docker.sock');
    assert.equal(dockerSocket({}, 'linux', () => false), undefined);
    assert.match(String(dockerSocket({}, 'win32', () => false)), new RegExp('docker_engine$'));
  });

  it('says why containers are missing instead of failing', async () => {
    assert.deepEqual(await listContainers({ socket: undefined }), { ok: false, reason: 'containers: no Docker socket found' });
    const failing = await listContainers({ socket: '/x', fetch: async () => { throw new Error('connect ENOENT /x'); } });
    assert.equal(failing.ok, false);
  });

  it('makes exactly one read-only GET /containers/json over the socket', { skip: process.platform === 'win32' ? 'unix sockets' : false }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsm-'));
    roots.push(dir);
    const socket = path.join(dir, 'd.sock');
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(String(req.method) + ' ' + String(req.url));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(DOCKER));
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    try {
      const body = await fetchDockerContainers(socket);
      assert.equal(parseDockerContainers(body).length, 3);
      assert.deepEqual(seen, ['GET /containers/json']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('the graph', () => {
  const graph = buildServiceGraph({
    units: { ok: true, value: [...parseSystemctlUnits(RUNNING), ...parseSystemctlUnits(FAILED)] },
    containers: { ok: true, value: parseDockerContainers(DOCKER) },
    listeners: {
      ok: true,
      value: [
        { address: '0.0.0.0', port: 80, pid: 10, process: 'nginx' },
        { address: '0.0.0.0', port: 22, pid: 11, process: 'sshd' },
        { address: '0.0.0.0', port: 8080, pid: 12, process: 'docker-proxy' },
        { address: '127.0.0.1', port: 5432, pid: 13, process: 'postgres' },
        { address: '0.0.0.0', port: 9999, pid: 14, process: 'mystery' },
      ],
    },
    catalog: catalog(),
    probes: new Map([['checkout', false]]),
  });
  const edge = (from: string, to: string): boolean => graph.edges.some((e) => e.from === from && e.to === to);

  it('links units and containers to their listeners, and the catalog to both', () => {
    assert.ok(edge('systemd:nginx.service', 'port:80'));
    assert.ok(edge('systemd:ssh.service', 'port:22'));
    assert.ok(edge('systemd:postgresql@16-main.service', 'port:5432'));
    assert.ok(edge('container:web', 'port:8080'));
    assert.ok(edge('catalog:checkout', 'catalog:web'));
    assert.ok(edge('catalog:web', 'container:web'));
    assert.ok(edge('catalog:nginx', 'systemd:nginx.service'));
  });

  it('marks failed units, unhealthy or stopped containers and down probes', () => {
    const unhealthy = graph.nodes.filter((n) => !n.healthy).map((n) => n.id).sort();
    assert.deepEqual(unhealthy, ['catalog:checkout', 'container:old', 'container:queue', 'systemd:worker.service']);
  });

  it('draws an ASCII map with the unhealthy parts marked and loose ports listed', () => {
    const text = renderAsciiMap(graph);
    assert.match(text, new RegExp('4 UNHEALTHY'));
    assert.match(text, new RegExp('.catalog. checkout  UNHEALTHY'));
    assert.match(text, new RegExp('depends on catalog web'));
    assert.match(text, new RegExp('Other listeners: :9999 [(]mystery[)]'));
  });

  it('draws an SVG with red boxes for unhealthy nodes, escaping names', () => {
    const svg = renderSvgMap(
      buildServiceGraph({
        units: { ok: false, reason: 'systemd: not available on this OS' },
        containers: { ok: true, value: [{ id: '1', name: '<script>', image: 'x', state: 'exited', status: '', ports: [] }] },
        listeners: { ok: true, value: [] },
      }),
    );
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('&lt;script&gt;'));
    assert.ok(!svg.includes('<script>'));
    assert.ok(svg.includes('stroke="#f55"'));
  });

  it('notes the sources it could not read', () => {
    const lonely = buildServiceGraph({ units: { ok: false, reason: 'systemd: not available on this OS' }, containers: { ok: false, reason: 'containers: no Docker socket found' }, listeners: { ok: true, value: [] } });
    assert.deepEqual(lonely.notes, ['systemd: not available on this OS', 'containers: no Docker socket found']);
  });
});
