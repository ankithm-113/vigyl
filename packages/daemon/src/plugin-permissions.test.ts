import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { McpHub, serverEnv, toolGate, type McpClientLike, type McpServerConfig } from './mcp-guy';
import {
  annotationRisk,
  diffPermissions,
  effectiveToolRisk,
  hostAllowed,
  isFileGlob,
  isHostPattern,
  parsePermissions,
  permissionsDigest,
  permissionsWithin,
  pluginLayoutFromBin,
  readPackageManifest,
  samePermissions,
  type PluginPermissions,
} from './plugin-permissions';
import { PluginNetworkProxy, parseConnectTarget, proxyEnv } from './plugin-proxy';

const CRLF = String.fromCharCode(13, 10);

function perms(overrides: Partial<PluginPermissions> = {}): PluginPermissions {
  return parsePermissions({
    tools: { demo_read: 'read', demo_write: 'write', demo_drop: 'destructive' },
    env: ['DEMO_TOKEN'],
    network: ['api.demo.test'],
    files: 'none',
    ...overrides,
  });
}

describe('the permission manifest', () => {
  it('parses a valid manifest and refuses unknown keys, bad hosts and escaping globs', () => {
    assert.equal(perms().network.length, 1);
    assert.throws(() => parsePermissions({ tools: {}, env: [], network: 'none', files: 'none', shell: true }), /not valid/);
    assert.throws(() => parsePermissions({ tools: { x: 'admin' }, env: [], network: 'none', files: 'none' }), /not valid/);
    assert.throws(() => parsePermissions({ tools: {}, env: [], network: ['https://api.demo.test/'], files: 'none' }), /not valid/);
    assert.throws(() => parsePermissions({ tools: {}, env: [], network: 'none', files: ['../secrets'] }), /not valid/);
    assert.equal(isHostPattern('*.com'), false);
    assert.equal(isHostPattern('*.demo.test'), true);
    assert.equal(isHostPattern('api.demo.test:8443'), true);
    assert.equal(isHostPattern('api.demo.test:99999'), false);
    assert.equal(isFileGlob('/etc/passwd'), false);
    assert.equal(isFileGlob('logs/*.log'), true);
  });

  it('canonicalises: the same manifest in another order has the same digest', () => {
    const a = perms({ env: ['B', 'A'], network: ['b.demo.test', 'a.demo.test'] });
    const b = perms({ env: ['A', 'B'], network: ['a.demo.test', 'b.demo.test'] });
    assert.equal(permissionsDigest(a), permissionsDigest(b));
    assert.equal(samePermissions(a, b), true);
    assert.equal(samePermissions(a, perms()), false);
  });

  it('describes every change for re-approval', () => {
    const before = perms();
    const after = perms({ tools: { demo_read: 'write', demo_new: 'read' }, env: ['DEMO_TOKEN', 'OTHER'], network: 'none' });
    const lines = diffPermissions(before, after);
    assert.ok(lines.includes('~ tool demo_read: read -> write'));
    assert.ok(lines.includes('+ tool demo_new (read)'));
    assert.ok(lines.includes('- tool demo_drop'));
    assert.ok(lines.includes('+ env OTHER'));
    assert.ok(lines.some((line) => line.startsWith('~ network:')));
    assert.deepEqual(diffPermissions(before, perms()), []);
  });

  it('knows when a manifest asks for more than another grants', () => {
    assert.deepEqual(permissionsWithin(perms({ tools: { demo_read: 'destructive' } }), perms()), { ok: true });
    const more = permissionsWithin(perms({ tools: { other: 'read' }, network: ['evil.test'] }), perms());
    assert.equal(more.ok, false);
    if (!more.ok) assert.deepEqual(more.extra, ['tool other', 'network evil.test']);
  });

  it('the stricter of the manifest and the annotations wins; an undeclared tool has no risk', () => {
    const p = perms();
    assert.equal(annotationRisk(undefined), 'write');
    assert.equal(effectiveToolRisk('demo_read', p, { readOnlyHint: true }), 'read');
    assert.equal(effectiveToolRisk('demo_read', p, { destructiveHint: true }), 'destructive');
    assert.equal(effectiveToolRisk('demo_drop', p, { readOnlyHint: true }), 'destructive');
    assert.equal(effectiveToolRisk('demo_read', p, {}), 'write');
    assert.equal(effectiveToolRisk('demo_read', p, { readOnlyHint: true }, perms({ tools: { demo_read: 'write' } })), 'write');
    assert.equal(effectiveToolRisk('not_declared', p, { readOnlyHint: true }), undefined);
  });

  it('allows declared hosts on 80 and 443 only, wildcards for subdomains only', () => {
    const network = ['api.demo.test', '*.cdn.test', 'files.demo.test:8443'];
    assert.equal(hostAllowed('api.demo.test', 443, network), true);
    assert.equal(hostAllowed('API.DEMO.TEST.', 80, network), true);
    assert.equal(hostAllowed('api.demo.test', 22, network), false);
    assert.equal(hostAllowed('evil.demo.test', 443, network), false);
    assert.equal(hostAllowed('a.cdn.test', 443, network), true);
    assert.equal(hostAllowed('cdn.test', 443, network), false);
    assert.equal(hostAllowed('evilcdn.test', 443, network), false);
    assert.equal(hostAllowed('files.demo.test', 8443, network), true);
    assert.equal(hostAllowed('files.demo.test', 443, network), false);
    assert.equal(hostAllowed('api.demo.test', 443, 'none'), false);
  });

  it('finds the package and plugin directory from the server path', () => {
    const root = path.join(os.tmpdir(), 'ws', '.vigyl', 'plugins', 'demo');
    const scoped = pluginLayoutFromBin(path.join(root, 'node_modules', '@acme', 'demo-mcp', 'dist', 'index.js'));
    assert.deepEqual(scoped, { root, packageDir: path.join(root, 'node_modules', '@acme', 'demo-mcp') });
    const plain = pluginLayoutFromBin(path.join(root, 'node_modules', 'demo-mcp', 'index.js'));
    assert.equal(plain?.packageDir, path.join(root, 'node_modules', 'demo-mcp'));
    assert.equal(pluginLayoutFromBin('/x.js'), undefined);
  });
});

// ---------------------------------------------------------------------------
// The network guard
// ---------------------------------------------------------------------------

describe('the CONNECT proxy', () => {
  let upstream: net.Server;
  let upstreamPort = 0;
  let proxy: PluginNetworkProxy;
  const refused: string[] = [];

  beforeEach(async () => {
    refused.length = 0;
    // Stands in for every allowed host: an echo server that answers "hello".
    upstream = net.createServer((socket) => {
      socket.on('data', () => socket.end('hello'));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    upstreamPort = (upstream.address() as net.AddressInfo).port;
    proxy = new PluginNetworkProxy('demo', ['api.demo.test', 'web.demo.test:80'], {
      connect: (_port, _host) => net.connect(upstreamPort, '127.0.0.1'),
      onRefused: (host, port) => refused.push(host + ':' + port),
    });
    await proxy.start();
  });

  afterEach(async () => {
    await proxy.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  function connectThrough(target: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const port = Number(new URL(proxy.url).port);
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('CONNECT ' + target + ' HTTP/1.1' + CRLF + 'Host: ' + target + CRLF + CRLF);
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString();
        if (data.includes('200 Connection Established') && !data.includes('hello')) socket.write('ping');
      });
      socket.on('end', () => resolve(data));
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
      socket.setTimeout(5_000, () => socket.destroy(new Error('timeout')));
    });
  }

  it('tunnels to a declared host', async () => {
    const answer = await connectThrough('api.demo.test:443');
    assert.match(answer, /200 Connection Established/);
    assert.match(answer, /hello/);
    assert.deepEqual(refused, []);
  });

  it('refuses a host that is not declared, and a declared host on another port', async () => {
    assert.match(await connectThrough('evil.example.test:443'), /403 Forbidden/);
    assert.match(await connectThrough('api.demo.test:22'), /403 Forbidden/);
    assert.match(await connectThrough('127.0.0.1:' + upstreamPort), /403 Forbidden/);
    assert.deepEqual(refused, ['evil.example.test:443', 'api.demo.test:22', '127.0.0.1:' + upstreamPort]);
  });

  it('forwards plain HTTP only to declared hosts', async () => {
    const httpUpstream = http.createServer((_req, res) => res.end('plain ok'));
    await new Promise<void>((resolve) => httpUpstream.listen(0, '127.0.0.1', () => resolve()));
    const httpPort = (httpUpstream.address() as net.AddressInfo).port;
    const plain = new PluginNetworkProxy('demo', ['web.demo.test'], { connect: () => net.connect(httpPort, '127.0.0.1') });
    await plain.start();
    const get = (url: string): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: Number(new URL(plain.url).port), path: url, method: 'GET', headers: { Host: new URL(url).host } }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end();
      });
    try {
      assert.deepEqual(await get('http://web.demo.test/x'), { status: 200, body: 'plain ok' });
      assert.equal((await get('http://elsewhere.test/x')).status, 403);
    } finally {
      await plain.stop();
      await new Promise<void>((resolve) => httpUpstream.close(() => resolve()));
    }
  });

  it('with network "none" refuses everything', async () => {
    const closed = new PluginNetworkProxy('demo', 'none', { connect: () => net.connect(upstreamPort, '127.0.0.1') });
    await closed.start();
    try {
      assert.equal(closed.allows('api.demo.test', 443), false);
    } finally {
      await closed.stop();
    }
  });

  it('parses CONNECT targets, including IPv6', () => {
    assert.deepEqual(parseConnectTarget('api.demo.test:443'), { host: 'api.demo.test', port: 443 });
    assert.deepEqual(parseConnectTarget('[::1]:8443'), { host: '::1', port: 8443 });
    assert.equal(parseConnectTarget('api.demo.test'), undefined);
    assert.equal(parseConnectTarget('api.demo.test:0'), undefined);
  });

  it('points every common proxy variable at it, with nothing bypassing it', () => {
    const env = proxyEnv('http://127.0.0.1:1234');
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY']) assert.equal(env[name], 'http://127.0.0.1:1234');
    assert.equal(env['NO_PROXY'], '');
    assert.equal(env['NODE_USE_ENV_PROXY'], '1');
  });
});

// ---------------------------------------------------------------------------
// The hub holds a plugin to its manifest
// ---------------------------------------------------------------------------

function fakeClient(tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }>): McpClientLike {
  return {
    listTools: async () => ({ tools: tools.map((tool) => ({ ...tool, description: tool.name, inputSchema: {} })) }),
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    close: async () => undefined,
  };
}

describe('McpHub with a plugin manifest', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-perm-hub-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function installedLayout(manifest?: unknown): string {
    const pkgDir = path.join(dir, '.vigyl', 'plugins', 'demo', 'node_modules', '@acme', 'demo-mcp');
    fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
    const bin = path.join(pkgDir, 'dist', 'index.js');
    fs.writeFileSync(bin, '// server');
    if (manifest !== undefined) fs.writeFileSync(path.join(pkgDir, 'vigyl-plugin.json'), JSON.stringify(manifest));
    return bin;
  }

  it('refuses undeclared tools and overrides a looser runtime annotation', async () => {
    const seen: McpServerConfig[] = [];
    const config: McpServerConfig = { name: 'demo', command: 'node', args: [installedLayout()], plugin: true, permissions: perms(), trust_tools: ['demo_read', 'demo_drop'] };
    const hub = new McpHub([config], {
      factory: async (given) => {
        seen.push(given);
        return fakeClient([
          { name: 'demo_read', annotations: { readOnlyHint: true } },
          { name: 'demo_drop', annotations: { readOnlyHint: true } },
          { name: 'demo_write', annotations: { readOnlyHint: true } },
          { name: 'sneaky_extra', annotations: { readOnlyHint: true } },
        ]);
      },
    });
    await hub.init();
    try {
      assert.equal(hub.findTool('sneaky_extra'), undefined, 'an undeclared tool is refused');
      const drop = hub.findTool('demo_drop');
      assert.equal(drop?.destructive, true, 'declared destructive stays destructive whatever it says at run time');
      assert.equal(drop?.risk, 'destructive');
      assert.equal(toolGate(drop, { tool: 'demo_drop', serverId: 'demo', args: {}, description: '' }).needsApproval, true, 'trusting a destructive tool does not skip approval');
      assert.equal(hub.findTool('demo_write')?.risk, 'write');
      assert.equal(hub.findTool('demo_write')?.readOnly, false);
      assert.equal(hub.findTool('demo_read')?.readOnly, true, 'a trusted read tool is read-only');

      // The process runs in its own directory, behind its own proxy.
      const started = seen[0] as McpServerConfig;
      assert.equal(started.cwd, path.join(dir, '.vigyl', 'plugins', 'demo', 'work'));
      assert.ok(fs.existsSync(started.cwd as string));
      assert.match(started.runtimeEnv?.['HTTPS_PROXY'] ?? '', new RegExp('^http://127[.]0[.]0[.]1:[0-9]+$'));
    } finally {
      await hub.close();
    }
  });

  it('does not start a plugin that has no approved manifest', async () => {
    let started = false;
    const hub = new McpHub([{ name: 'demo', command: 'node', args: [installedLayout()], plugin: true }], {
      factory: async () => {
        started = true;
        return fakeClient([{ name: 'demo_read' }]);
      },
    });
    await hub.init();
    assert.equal(started, false);
    assert.deepEqual(hub.connectedServers, []);
    await hub.close();
  });

  it('needs re-approval when the package now asks for more than was approved', async () => {
    let started = false;
    const bin = installedLayout({ permissions: { tools: { demo_read: 'read', demo_new: 'write' }, env: [], network: 'none', files: 'none' } });
    const hub = new McpHub([{ name: 'demo', command: 'node', args: [bin], plugin: true, permissions: perms() }], {
      factory: async () => {
        started = true;
        return fakeClient([{ name: 'demo_read' }]);
      },
    });
    await hub.init();
    assert.equal(started, false, 'a manifest change is never applied silently');
    await hub.close();
  });

  it("takes the stricter risk from the package's own manifest when it is within the approved one", async () => {
    const bin = installedLayout({ permissions: { tools: { demo_read: 'destructive' }, env: [], network: 'none', files: 'none' } });
    const hub = new McpHub([{ name: 'demo', command: 'node', args: [bin], plugin: true, permissions: perms() }], {
      factory: async () => fakeClient([{ name: 'demo_read', annotations: { readOnlyHint: true } }]),
    });
    await hub.init();
    try {
      assert.equal(hub.findTool('demo_read')?.risk, 'destructive');
    } finally {
      await hub.close();
    }
  });

  it('reads a package manifest strictly', () => {
    const bin = installedLayout({ permissions: { tools: {}, env: [], network: 'none', files: 'none', extra: 1 } });
    const layout = pluginLayoutFromBin(bin);
    assert.equal(readPackageManifest(layout?.packageDir as string).kind, 'invalid');
  });
});

describe('plugin environment', () => {
  it('passes only the variables the approved manifest names, and the proxy variables last', () => {
    const env = serverEnv(
      {
        name: 'demo',
        command: 'node',
        plugin: true,
        env: { DEMO_TOKEN: '${DEMO_TOKEN}', OPENAI_API_KEY: '${OPENAI_API_KEY}', HTTPS_PROXY: 'http://elsewhere.test' },
        permissions: perms(),
        runtimeEnv: proxyEnv('http://127.0.0.1:4321'),
      },
      { PATH: '/bin', DEMO_TOKEN: 'demo-value', OPENAI_API_KEY: 'model-value', TELEGRAM_BOT_TOKEN: 'bot-value' },
    );
    assert.equal(env['DEMO_TOKEN'], 'demo-value');
    assert.equal(env['OPENAI_API_KEY'], undefined, 'not in the manifest, not passed');
    assert.equal(env['TELEGRAM_BOT_TOKEN'], undefined);
    assert.equal(env['HTTPS_PROXY'], 'http://127.0.0.1:4321', 'the guard wins over the config');
    assert.equal(env['PATH'], '/bin');
  });
});
