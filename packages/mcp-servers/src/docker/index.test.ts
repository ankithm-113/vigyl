import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import { riskAnnotations, riskLabel } from '../shared/risk';
import { SKIP_POSIX_ONLY, assertNoShell, captureTools, errorText, fakeCli, payload } from '../shared/fake-cli.test';
import {
  DEFAULT_UNIX_SOCKET,
  DEFAULT_WINDOWS_PIPE,
  TOOL_RISKS,
  createDockerApi,
  demuxLogs,
  registerDockerTools,
  resolveDockerEndpoint,
} from './index';

const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);
const SKIP_SOCKET = process.platform === 'win32' ? 'unix sockets' : false;

interface Seen { method: string; url: string }
type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const cleanups: Array<() => Promise<void> | void> = [];
after(async () => {
  for (const clean of cleanups) await clean();
});

/** A fake Docker Engine on a unix socket in a temp dir. */
async function fakeEngine(routes: Record<string, Handler>): Promise<{ socketPath: string; seen: Seen[] }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vgd-'));
  const socketPath = path.join(dir, 'd.sock');
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '' });
    const key = (req.method ?? '') + ' ' + (req.url ?? '').split('?')[0];
    const route = routes[key];
    if (!route) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'No such container: ' + key }));
      return;
    }
    route(req, res);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { socketPath, seen };
}

const sendJson = (body: unknown, status = 200): Handler => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

function tools(socketPath: string, env: NodeJS.ProcessEnv = {}, timeoutMs?: number) {
  const api = createDockerApi({ kind: 'socket', socketPath }, timeoutMs);
  const captured = captureTools((server) => registerDockerTools(server, api, { env, composeTimeoutMs: 10_000 }));
  return { captured, call: (name: string, args: unknown) => captured.get(name)!.call(args) };
}

function frame(stream: number, text: string): Buffer {
  const body = Buffer.from(text, 'utf8');
  const head = Buffer.alloc(8);
  head[0] = stream;
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

describe('docker endpoint', () => {
  it('uses the local socket or pipe by default', () => {
    assert.deepEqual(resolveDockerEndpoint({}, 'linux'), { kind: 'socket', socketPath: DEFAULT_UNIX_SOCKET });
    assert.deepEqual(resolveDockerEndpoint({}, 'win32'), { kind: 'socket', socketPath: DEFAULT_WINDOWS_PIPE });
    assert.equal(DEFAULT_WINDOWS_PIPE, BS + BS + '.' + BS + 'pipe' + BS + 'docker_engine');
  });

  it('reads unix:// and npipe:// DOCKER_HOST values', () => {
    assert.deepEqual(resolveDockerEndpoint({ DOCKER_HOST: 'unix:///run/user/1000/docker.sock' }), { kind: 'socket', socketPath: '/run/user/1000/docker.sock' });
    assert.deepEqual(resolveDockerEndpoint({ DOCKER_HOST: 'npipe:////./pipe/docker_engine' }), { kind: 'socket', socketPath: DEFAULT_WINDOWS_PIPE });
    assert.throws(() => resolveDockerEndpoint({ DOCKER_HOST: 'unix://relative.sock' }), /absolute/);
  });

  it('refuses tcp:// without TLS and anything else unknown', () => {
    assert.throws(() => resolveDockerEndpoint({ DOCKER_HOST: 'tcp://10.0.0.5:2375' }), /without TLS; refused/);
    assert.throws(() => resolveDockerEndpoint({ DOCKER_HOST: 'tcp://10.0.0.5:2376', DOCKER_TLS_VERIFY: '0', DOCKER_CERT_PATH: '/certs' }), /without TLS/);
    assert.throws(() => resolveDockerEndpoint({ DOCKER_HOST: 'ssh://user@host' }), /must be unix/);
  });

  it('uses TLS with the client certificates when configured', () => {
    const read: string[] = [];
    const endpoint = resolveDockerEndpoint(
      { DOCKER_HOST: 'tcp://docker.internal:2376', DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: '/certs' },
      'linux',
      (file) => {
        read.push(file);
        return Buffer.from('pem');
      },
    );
    assert.equal(endpoint.kind, 'tls');
    assert.deepEqual(endpoint.kind === 'tls' ? [endpoint.host, endpoint.port] : [], ['docker.internal', 2376]);
    assert.deepEqual(read, [path.join('/certs', 'ca.pem'), path.join('/certs', 'cert.pem'), path.join('/certs', 'key.pem')]);
  });
});

describe('docker server', () => {
  it('registers every tool with its risk label and annotations', () => {
    const { captured } = tools('/nonexistent.sock');
    assert.deepEqual([...captured.keys()].sort(), Object.keys(TOOL_RISKS).sort());
    for (const [name, tool] of captured) {
      const risk = TOOL_RISKS[name]!;
      assert.ok(tool.config.description.startsWith(riskLabel(risk)), name);
      assert.deepEqual(tool.config.annotations, { ...riskAnnotations(risk) }, name);
    }
    assert.equal(TOOL_RISKS.docker_prune, 'destructive');
    assert.equal(TOOL_RISKS.docker_compose_down, 'destructive');
    assert.equal(TOOL_RISKS.docker_restart, 'write');
  });

  it('lists containers', { skip: SKIP_SOCKET }, async () => {
    const engine = await fakeEngine({
      'GET /containers/json': sendJson([{
        Id: 'abcdef0123456789', Names: ['/web'], Image: 'nginx:1', State: 'running', Status: 'Up 2 hours', Created: 1_700_000_000,
        Ports: [{ PrivatePort: 80, PublicPort: 8080, Type: 'tcp', IP: '0.0.0.0' }],
        Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web' },
      }]),
    });
    const { call } = tools(engine.socketPath);
    const out = payload(await call('docker_ps', { all: true }));
    assert.equal(out.count, 1);
    assert.deepEqual(out.containers[0].names, ['web']);
    assert.equal(out.containers[0].id, 'abcdef012345');
    assert.equal(out.containers[0].compose_service, 'web');
    assert.deepEqual(engine.seen, [{ method: 'GET', url: '/containers/json?all=1' }]);
  });

  it('demultiplexes logs and caps the tail', { skip: SKIP_SOCKET }, async () => {
    const body = Buffer.concat([frame(1, 'started' + NL), frame(2, 'boom' + NL), frame(1, 'retry' + NL)]);
    const engine = await fakeEngine({ 'GET /containers/web/logs': (_req, res) => res.end(body) });
    const { call } = tools(engine.socketPath);
    const out = payload(await call('docker_logs', { container: 'web', tail: 50 }));
    assert.equal(out, 'started' + NL + '[stderr] boom' + NL + 'retry');
    assert.equal(engine.seen[0]!.url, '/containers/web/logs?stdout=1&stderr=1&tail=50');
    errorText(await call('docker_logs', { container: 'web', tail: 5000 }));
    assert.equal(demuxLogs(Buffer.from('plain tty text')), 'plain tty text');
  });

  it('computes stats from one sample', { skip: SKIP_SOCKET }, async () => {
    const engine = await fakeEngine({
      'GET /containers/web/stats': sendJson({
        cpu_stats: { cpu_usage: { total_usage: 400 }, system_cpu_usage: 2000, online_cpus: 2 },
        precpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 1000 },
        memory_stats: { usage: 600, limit: 1000, stats: { inactive_file: 100 } },
        networks: { eth0: { rx_bytes: 10, tx_bytes: 20 } },
        blkio_stats: { io_service_bytes_recursive: [{ op: 'read', value: 5 }, { op: 'write', value: 7 }] },
        pids_stats: { current: 3 },
      }),
    });
    const { call } = tools(engine.socketPath);
    const out = payload(await call('docker_stats', { container: 'web' }));
    assert.equal(out.cpu_percent, 40);
    assert.equal(out.memory_bytes, 500);
    assert.equal(out.memory_percent, 50);
    assert.deepEqual([out.network_rx_bytes, out.network_tx_bytes, out.block_read_bytes, out.block_write_bytes, out.pids], [10, 20, 5, 7, 3]);
    assert.equal(engine.seen[0]!.url, '/containers/web/stats?stream=false');
  });

  it('inspects without environment values or secret-looking arguments', { skip: SKIP_SOCKET }, async () => {
    const engine = await fakeEngine({
      'GET /containers/web/json': sendJson({
        Id: 'abcdef0123456789', Name: '/web', Created: '2026-01-01',
        State: { Status: 'restarting', Running: false, ExitCode: 137, OOMKilled: true, Health: { Status: 'unhealthy' } },
        RestartCount: 9,
        HostConfig: { RestartPolicy: { Name: 'always' } },
        Config: {
          Image: 'web:2', Env: ['DB_PASSWORD=hunter-two', 'PORT=80'], Cmd: ['node', 'server.js', '--api-key=sesame-placeholder'],
          Labels: { team: 'core', 'vault.token': 'vault-placeholder' },
        },
        Mounts: [{ Type: 'volume', Source: '/var/lib/docker/volumes/x', Destination: '/data', RW: true }],
        NetworkSettings: { Networks: { bridge: {} } },
      }),
    });
    const { call } = tools(engine.socketPath);
    const result = await call('docker_inspect', { container: 'web' });
    const out = payload(result);
    assert.deepEqual(out.env_names, ['DB_PASSWORD', 'PORT']);
    assert.deepEqual(out.command, ['node', 'server.js', '--api-key=[redacted]']);
    assert.deepEqual(out.labels, { team: 'core', 'vault.token': '[redacted]' });
    assert.equal(out.state.oom_killed, true);
    assert.equal(out.restart_count, 9);
    for (const secret of ['hunter-two', 'sesame-placeholder', 'vault-placeholder']) assert.ok(!result.content[0]!.text.includes(secret), secret);
  });

  it('restarts, stops and starts with POST, and reports 304 plainly', { skip: SKIP_SOCKET }, async () => {
    const engine = await fakeEngine({
      'POST /containers/web/restart': (_req, res) => { res.writeHead(204); res.end(); },
      'POST /containers/web/stop': (_req, res) => { res.writeHead(204); res.end(); },
      'POST /containers/web/start': (_req, res) => { res.writeHead(304); res.end(); },
    });
    const { call } = tools(engine.socketPath);
    assert.equal(payload(await call('docker_restart', { container: 'web' })).result, 'restarted');
    assert.equal(payload(await call('docker_stop', { container: 'web', timeout_seconds: 30 })).result, 'stopped');
    assert.equal(payload(await call('docker_start', { container: 'web' })).result, 'already running');
    assert.deepEqual(engine.seen, [
      { method: 'POST', url: '/containers/web/restart?t=10' },
      { method: 'POST', url: '/containers/web/stop?t=30' },
      { method: 'POST', url: '/containers/web/start' },
    ]);
  });

  it('prunes exactly one chosen kind', { skip: SKIP_SOCKET }, async () => {
    const engine = await fakeEngine({
      'POST /images/prune': sendJson({ ImagesDeleted: [{ Deleted: 'sha256:aaa' }, { Untagged: 'old:1' }], SpaceReclaimed: 1234 }),
      'POST /volumes/prune': sendJson({ VolumesDeleted: ['v1'], SpaceReclaimed: 10 }),
    });
    const { call } = tools(engine.socketPath);
    errorText(await call('docker_prune', {}));
    errorText(await call('docker_prune', { target: 'system' }));
    assert.equal(engine.seen.length, 0, 'no target, no request');
    const images = payload(await call('docker_prune', { target: 'images' }));
    assert.deepEqual([images.deleted_count, images.space_reclaimed_bytes], [2, 1234]);
    assert.equal(decodeURIComponent(engine.seen[0]!.url), '/images/prune?filters={"dangling":["true"]}');
    await call('docker_prune', { target: 'images', all_images: true });
    assert.equal(decodeURIComponent(engine.seen[1]!.url), '/images/prune?filters={"dangling":["false"]}');
    assert.deepEqual(payload(await call('docker_prune', { target: 'volumes' })).deleted, ['v1']);
  });

  it('reports Docker errors fenced and refuses bad container names before any request', { skip: SKIP_SOCKET }, async () => {
    const engine = await fakeEngine({});
    const { call } = tools(engine.socketPath);
    const text = errorText(await call('docker_inspect', { container: 'nope' }));
    assert.match(text, /no such container [(]HTTP 404[)]/);
    assert.ok(text.includes('<<<VIGYL_DATA'));
    for (const bad of ['-f', '../../info', 'a/b', 'a?b', '']) errorText(await call('docker_logs', { container: bad }));
    assert.equal(engine.seen.length, 1);
  });

  it('gives up on a silent Docker and on a huge reply', { skip: SKIP_SOCKET }, async () => {
    const engine = await fakeEngine({
      'GET /containers/json': () => { /* never answers */ },
      'GET /containers/web/logs': (_req, res) => { res.end(Buffer.alloc(3 * 1024 * 1024, 65)); },
    });
    const { call } = tools(engine.socketPath, {}, 300);
    assert.match(errorText(await call('docker_ps', {})), /did not answer within/);
    assert.match(errorText(await call('docker_logs', { container: 'web' })), /too large/);
  });

  it('says plainly when Docker is not running', async () => {
    const { call } = tools(path.join(os.tmpdir(), 'vigyl-no-docker-here.sock'));
    assert.match(errorText(await call('docker_ps', {})), /Docker is not running/);
  });
});

describe('docker compose', () => {
  it('runs docker compose with execFile in a workspace directory', { skip: SKIP_POSIX_ONLY }, async () => {
    const fake = fakeCli(['docker']);
    const project = path.join(fake.workspace, 'shop');
    fs.mkdirSync(project);
    fake.setRules([{ when: 'compose', stderr: 'Container shop-web-1 Started' }]);
    const { call } = tools('/nonexistent.sock', fake.env);
    const up = payload(await call('docker_compose_up', { project_dir: 'shop', services: ['web', 'worker'], build: true }));
    assert.match(up.output, /Started/);
    assert.equal(up.project_dir, 'shop');
    const down = await call('docker_compose_down', { project_dir: 'shop', remove_volumes: true });
    payload(down);
    const calls = fake.calls();
    assert.deepEqual(calls[0]!.args, ['compose', 'up', '-d', '--build', 'web', 'worker']);
    assert.deepEqual(calls[1]!.args, ['compose', 'down', '--volumes']);
    assert.equal(calls[0]!.cwd, project);
    assert.equal(calls[0]!.env.OPENAI_API_KEY, null);
    assertNoShell(fake);
  });

  it('refuses a project outside the workspace and flag-like services', { skip: SKIP_POSIX_ONLY }, async () => {
    const fake = fakeCli(['docker']);
    fs.mkdirSync(path.join(fake.root, 'elsewhere'));
    fs.mkdirSync(path.join(fake.workspace, 'shop'));
    const { call } = tools('/nonexistent.sock', fake.env);
    assert.match(errorText(await call('docker_compose_up', { project_dir: '../elsewhere' })), /outside the workspace/);
    assert.match(errorText(await call('docker_compose_down', { project_dir: path.join(fake.root, 'elsewhere') })), /outside the workspace/);
    errorText(await call('docker_compose_up', { project_dir: 'shop', services: ['--remove-orphans'] }));
    assert.equal(fake.calls().length, 0);
  });
});
