/**
 * Part 3 features 127 and 124/125/128 config: the MCP Registry client
 * (against a fake registry and npm), and the new config blocks.
 */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { VigylConfigSchema } from './config';
import {
  OFFICIAL_REGISTRY_URL,
  getRegistryServer,
  namespaceOf,
  npmPackageOf,
  npmVersionInfo,
  parseServerResponse,
  pluginEntryFor,
  pluginNameFor,
  remoteEntryFor,
  requestedPermissions,
  searchMcpRegistry,
  verify,
} from './mcp-registry';

const INTEGRITY = 'sha512-' + 'A'.repeat(86) + '==';

function entry(overrides: Record<string, unknown> = {}, meta: Record<string, unknown> = { status: 'active', isLatest: true, publishedAt: '2026-10-01T00:00:00Z' }) {
  return {
    server: {
      name: 'io.github.acme/weather-mcp',
      description: 'Weather for agents',
      version: '1.2.0',
      repository: { url: 'https://github.com/acme/weather-mcp', source: 'github' },
      packages: [
        {
          registryType: 'npm',
          identifier: '@acme/weather-mcp',
          version: '1.2.0',
          transport: { type: 'stdio' },
          environmentVariables: [{ name: 'WEATHER_KEY', isSecret: true, description: 'API key' }, { name: 'UNITS', isSecret: false }],
        },
      ],
      ...overrides,
    },
    _meta: { 'io.modelcontextprotocol.registry/official': meta },
  };
}

describe('MCP Registry (feature 127)', () => {
  it('parses an entry and what it asks for', () => {
    const s = parseServerResponse(entry(), true);
    assert.ok(s);
    assert.equal(s.status, 'active');
    assert.equal(s.official, true);
    assert.deepEqual(requestedPermissions(s), ['secret WEATHER_KEY: API key', 'setting UNITS']);
    assert.equal(parseServerResponse({ server: { name: 'x' } }, true), undefined, 'no version, no entry');
  });

  it('"verified" means the namespace check of an active official entry, and says so', () => {
    const s = parseServerResponse(entry(), true)!;
    const v = verify(s);
    assert.equal(v.verified, true);
    assert.ok(v.label.includes('GitHub account acme'));
    assert.ok(v.warnings.some((w) => w.includes('not what the code does')));
    assert.deepEqual(namespaceOf('com.example/tools'), { kind: 'domain', owner: 'example.com' });
  });

  it('warns on unverified and deprecated entries and refuses deleted ones', () => {
    const other = verify(parseServerResponse(entry(), false)!);
    assert.equal(other.verified, false);
    assert.ok(other.warnings[0]?.includes('Not from the official MCP Registry'));
    const noMeta = verify(parseServerResponse({ server: entry().server }, true)!);
    assert.equal(noMeta.verified, false);
    const old = verify(parseServerResponse(entry({}, { status: 'deprecated' }), true)!);
    assert.equal(old.verified, false);
    assert.ok(old.warnings.some((w) => w.includes('deprecated')));
    assert.ok(verify(parseServerResponse(entry({}, { status: 'deleted' }), true)!).refused);
  });

  it('searches /v0.1/servers with search and version=latest, https only', async () => {
    const asked: string[] = [];
    const fetchFn = async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify({ servers: [entry(), { server: {} }], metadata: { count: 2 } }), { status: 200 });
    };
    const found = await searchMcpRegistry('weather', { fetch: fetchFn });
    assert.equal(found.length, 1);
    assert.ok(asked[0]?.startsWith(OFFICIAL_REGISTRY_URL + '/v0.1/servers?'));
    assert.ok(asked[0]?.includes('search=weather') && asked[0]?.includes('version=latest'));
    await assert.rejects(searchMcpRegistry('x', { registry: 'http://registry.example', fetch: fetchFn }), /https/);
    await getRegistryServer('io.github.acme/weather-mcp', { fetch: fetchFn as never }).catch(() => undefined);
    assert.ok(asked[1]?.endsWith('/v0.1/servers/io.github.acme%2Fweather-mcp/versions/latest'), asked[1]);
  });

  it('builds a pinned plugin entry from npm: exact version, npm integrity, one bin', async () => {
    const s = parseServerResponse(entry(), true)!;
    const pkg = npmPackageOf(s)!;
    const npmFetch = async (url: string) => {
      assert.equal(url, 'https://registry.npmjs.org/@acme%2Fweather-mcp/1.2.0');
      return new Response(JSON.stringify({ dist: { integrity: INTEGRITY }, bin: { 'weather-mcp': './dist/index.js' } }), { status: 200 });
    };
    const npm = await npmVersionInfo(pkg.identifier, pkg.version!, { fetch: npmFetch });
    const plugin = pluginEntryFor(s, pkg, npm, pluginNameFor(s.name));
    assert.equal(plugin.name, 'weather-mcp');
    assert.equal(plugin.version, '1.2.0');
    assert.equal(plugin.integrity, INTEGRITY);
    assert.equal(plugin.bin, 'dist/index.js');
    assert.deepEqual(plugin.env, ['WEATHER_KEY', 'UNITS']);
    assert.equal(plugin.homepage, 'https://github.com/acme/weather-mcp');
    await assert.rejects(npmVersionInfo('@acme/weather-mcp', '^1.2.0', { fetch: npmFetch }), /exact version/);
    assert.throws(() => pluginEntryFor(s, pkg, { integrity: INTEGRITY }, 'weather-mcp'), /bin/);
  });

  it('a remote entry becomes a disabled url entry; http and templates are refused', () => {
    const remote = parseServerResponse(entry({ packages: [], remotes: [{ type: 'streamable-http', url: 'https://mcp.acme.example/mcp' }] }), true)!;
    assert.deepEqual(remoteEntryFor(remote, 'acme'), { name: 'acme', url: 'https://mcp.acme.example/mcp', oauth: {}, enabled: false, trust_tools: [] });
    const plain = parseServerResponse(entry({ packages: [], remotes: [{ type: 'streamable-http', url: 'http://mcp.acme.example/mcp' }] }), true)!;
    assert.throws(() => remoteEntryFor(plain, 'acme'), /https/);
    const templ = parseServerResponse(entry({ packages: [], remotes: [{ type: 'streamable-http', url: 'https://{tenant}.acme.example/mcp' }] }), true)!;
    assert.throws(() => remoteEntryFor(templ, 'acme'), /template/);
    assert.equal(pluginNameFor('io.github.x/My_Server.v2'), 'my-server-v2');
  });
});

describe('config blocks for part 3', () => {
  const base = {
    workspace_root: '/tmp',
    telegram: { bot_token: '', allowed_chat_ids: [] },
  };
  function servers(list: unknown[]) {
    return VigylConfigSchema.safeParse({ ...base, mcp_servers: list });
  }
  function issues(result: ReturnType<typeof servers>): string {
    return result.success ? '' : result.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ');
  }

  it('a remote server: url instead of command, https only, trust_tools allowed', () => {
    const ok = servers([{ name: 'acme', url: 'https://mcp.acme.example/mcp', oauth: { scopes: ['read'] }, trust_tools: ['acme_list'] }]);
    assert.ok(!issues(ok).includes('mcp_servers'), issues(ok));
    assert.ok(issues(servers([{ name: 'acme', url: 'http://mcp.acme.example/mcp' }])).includes('https'));
    assert.ok(issues(servers([{ name: 'acme', command: 'node', url: 'https://mcp.acme.example/mcp' }])).includes('not both'));
    assert.ok(issues(servers([{ name: 'acme' }])).includes('either a command'));
    assert.ok(issues(servers([{ name: 'local', command: 'node', oauth: {} }])).includes('oauth applies only'));
    assert.ok(issues(servers([{ name: 'local', command: 'node', trust_tools: ['x'] }])).includes('trust_tools'));
  });

  it('mcp_gateway listens only on loopback; mcp_access takes known roles', () => {
    const gw = VigylConfigSchema.safeParse({ ...base, mcp_gateway: { enabled: true, host: '0.0.0.0' } });
    assert.ok(issues(gw).includes('mcp_gateway.host'), issues(gw));
    const fine = VigylConfigSchema.safeParse({ ...base, mcp_gateway: { enabled: true } });
    assert.ok(!issues(fine).includes('mcp_gateway'), issues(fine));
    const access = VigylConfigSchema.safeParse({ ...base, mcp_access: { enabled: true, servers: { db: { roles: ['root'] } } } });
    assert.ok(issues(access).includes('mcp_access'));
  });
});
