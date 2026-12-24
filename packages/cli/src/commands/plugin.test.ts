import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema, sha512Integrity, type NpmRunner, type VigylConfig } from '@vigylx/daemon';
import {
  bundledRegistryPath,
  pluginDisable,
  pluginEnable,
  pluginInfo,
  pluginInstall,
  pluginList,
  pluginRemove,
  pluginSearch,
} from './plugin';

const LF = String.fromCharCode(10);
const INTEGRITY = sha512Integrity('demo tarball');

let dir: string;
let workspace: string;
let configPath: string;
let registryPath: string;

const ENTRY = {
  name: 'demo',
  description: 'A demo plugin',
  package: '@acme/demo-mcp',
  version: '1.2.3',
  integrity: INTEGRITY,
  command: 'node',
  bin: 'dist/index.js',
  env: ['DEMO_TOKEN'],
  homepage: 'https://example.com/demo',
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-plugin-cli-'));
  workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace);
  configPath = path.join(dir, 'vigyl.config.json');
  registryPath = path.join(dir, 'registry.json');
  fs.writeFileSync(registryPath, JSON.stringify({ version: 1, plugins: [ENTRY] }));
  fs.writeFileSync(
    configPath,
    JSON.stringify({ workspace_root: workspace, mcp_servers: [{ name: 'github', command: 'vigyl-mcp-github' }] }, null, 2),
    { mode: 0o600 },
  );
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(LF);
}

function config(): () => VigylConfig {
  return () =>
    VigylConfigSchema.parse({
      workspace_root: workspace,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
    });
}

interface NpmCall { args: readonly string[]; cwd: string }

function fakeNpm(calls: NpmCall[], integrity = INTEGRITY): NpmRunner {
  return async (args, options) => {
    calls.push({ args: [...args], cwd: options.cwd });
    const prefix = args[args.indexOf('--prefix') + 1] as string;
    const pkgDir = path.join(prefix, 'node_modules', '@acme', 'demo-mcp');
    fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@acme/demo-mcp', version: '1.2.3' }));
    fs.writeFileSync(path.join(pkgDir, 'dist', 'index.js'), '// server');
    fs.writeFileSync(
      path.join(prefix, 'node_modules', '.package-lock.json'),
      JSON.stringify({ packages: { 'node_modules/@acme/demo-mcp': { version: '1.2.3', integrity } } }),
    );
    return { code: 0, stdout: '', stderr: '' };
  };
}

function options(extra: Record<string, unknown> = {}) {
  return { registry: registryPath, configPath, loadConfig: config(), env: {}, ...extra };
}

function servers(): Array<Record<string, unknown>> {
  return JSON.parse(fs.readFileSync(configPath, 'utf-8')).mcp_servers;
}

const pluginPath = (): string => path.join(workspace, '.vigyl', 'plugins', 'demo');

describe('vigyl plugin install', () => {
  it('requires a typed yes: anything else installs nothing', async (t) => {
    const out = output(t);
    const calls: NpmCall[] = [];
    const code = await pluginInstall('demo', options({ npm: fakeNpm(calls), prompt: async () => 'y' }));
    assert.equal(code, 1);
    assert.equal(calls.length, 0);
    assert.equal(servers().length, 1);
    assert.match(out(), /third-party code on this server/);
    assert.match(out(), /@acme[/]demo-mcp@1[.]2[.]3/);
    assert.ok(out().includes(INTEGRITY));
    assert.match(out(), /DEMO_TOKEN/);
  });

  it('installs on yes, verified and disabled, with env names only', async (t) => {
    const out = output(t);
    const calls: NpmCall[] = [];
    let asked = '';
    const code = await pluginInstall('demo', options({ npm: fakeNpm(calls), prompt: async (q: string) => { asked = q; return 'yes'; } }));
    assert.equal(code, 0, out());
    assert.match(asked, /Type yes/);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.args.includes('--ignore-scripts'));
    assert.equal(calls[0]!.args[calls[0]!.args.length - 1], '@acme/demo-mcp@1.2.3');
    const entry = servers().find((server) => server['name'] === 'demo');
    assert.equal(entry?.['plugin'], true);
    assert.equal(entry?.['enabled'], false);
    assert.deepEqual(entry?.['env'], { DEMO_TOKEN: '${DEMO_TOKEN}' });
    assert.deepEqual(entry?.['trust_tools'], []);
    // Windows has no POSIX modes (it reports 0o666), as in the other CLI tests.
    if (process.platform !== 'win32') assert.equal(fs.statSync(configPath).mode & 0o777, 0o600, 'the config keeps its permissions');
    // The written config still validates.
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const parsed = VigylConfigSchema.parse({ ...raw, telegram: { bot_token: '1:t', allowed_chat_ids: [1] }, openai: { api_key: 'sk' } });
    assert.equal(parsed.mcp_servers[1]?.enabled, false);
  });

  it('--yes skips the prompt (for scripts)', async (t) => {
    output(t);
    const code = await pluginInstall('demo', options({ npm: fakeNpm([]), yes: true, prompt: async () => { throw new Error('asked'); } }));
    assert.equal(code, 0);
  });

  it('refuses on an integrity mismatch, removes the directory and leaves the config alone', async (t) => {
    const out = output(t);
    const code = await pluginInstall('demo', options({ npm: fakeNpm([], sha512Integrity('tampered')), yes: true }));
    assert.equal(code, 1);
    assert.match(out(), /does not match the registry/);
    assert.equal(fs.existsSync(pluginPath()), false);
    assert.equal(servers().length, 1);
  });

  it('refuses an unknown plugin before running anything', async (t) => {
    const out = output(t);
    const calls: NpmCall[] = [];
    assert.equal(await pluginInstall('nope', options({ npm: fakeNpm(calls), yes: true })), 1);
    assert.equal(calls.length, 0);
    assert.match(out(), /No plugin called "nope"/);
  });

  it('refuses a registry that pins a range', async (t) => {
    const out = output(t);
    fs.writeFileSync(registryPath, JSON.stringify({ version: 1, plugins: [{ ...ENTRY, version: '^1.2.3' }] }));
    assert.equal(await pluginInstall('demo', options({ npm: fakeNpm([]), yes: true })), 1);
    assert.match(out(), /exact version/);
  });

  it('refuses to install twice', async (t) => {
    output(t);
    assert.equal(await pluginInstall('demo', options({ npm: fakeNpm([]), yes: true })), 0);
    assert.equal(await pluginInstall('demo', options({ npm: fakeNpm([]), yes: true })), 1);
  });
});

describe('vigyl plugin enable / disable / remove / list', () => {
  beforeEach(async () => {
    const lines: unknown[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => { lines.push(args); };
    try {
      await pluginInstall('demo', options({ npm: fakeNpm([]), yes: true }));
    } finally {
      console.log = log;
    }
  });

  it('enable warns again and needs yes', async (t) => {
    const out = output(t);
    assert.equal(await pluginEnable('demo', options({ prompt: async () => 'no' })), 1);
    assert.equal(servers()[1]?.['enabled'], false);
    assert.match(out(), /third-party code/);
    assert.match(out(), /needs your approval/);
    assert.match(out(), /Not set yet: DEMO_TOKEN/);
    assert.equal(await pluginEnable('demo', options({ prompt: async () => 'yes' })), 0);
    assert.equal(servers()[1]?.['enabled'], true);
  });

  it('enable re-checks the files and refuses if they changed', async (t) => {
    const out = output(t);
    const lockPath = path.join(pluginPath(), 'node_modules', '.package-lock.json');
    fs.writeFileSync(lockPath, JSON.stringify({ packages: { 'node_modules/@acme/demo-mcp': { version: '1.2.3', integrity: sha512Integrity('swapped') } } }));
    assert.equal(await pluginEnable('demo', options({ yes: true })), 1);
    assert.match(out(), /does not match/);
    assert.equal(servers()[1]?.['enabled'], false);
  });

  it('disable turns it off, list shows the state, remove deletes config entry and files', async (t) => {
    const out = output(t);
    await pluginEnable('demo', options({ yes: true }));
    assert.equal(pluginDisable('demo', options()), 0);
    assert.equal(servers()[1]?.['enabled'], false);
    assert.equal(pluginList(options()), 0);
    assert.match(out(), /demo +@acme[/]demo-mcp@1[.]2[.]3 +disabled/);
    assert.equal(pluginRemove('demo', options()), 0);
    assert.equal(servers().length, 1);
    assert.equal(servers()[0]?.['name'], 'github');
    assert.equal(fs.existsSync(pluginPath()), false);
    assert.equal(pluginRemove('demo', options()), 1);
  });

  it('never enables, disables or removes a built-in server', async (t) => {
    const out = output(t);
    assert.equal(await pluginEnable('github', options({ yes: true })), 1);
    assert.equal(pluginDisable('github', options()), 1);
    assert.equal(pluginRemove('github', options()), 1);
    assert.match(out(), /not a plugin/);
    assert.equal(servers()[0]?.['name'], 'github');
  });
});

describe('vigyl plugin search / info', () => {
  it('searches and shows details from the given registry', (t) => {
    const out = output(t);
    assert.equal(pluginSearch('demo', options()), 0);
    assert.equal(pluginInfo('demo', options()), 0);
    assert.equal(pluginInfo('nope', options()), 1);
    assert.match(out(), /demo +1[.]2[.]3 +A demo plugin/);
    assert.match(out(), /Runs: +node dist[/]index[.]js/);
  });

  it('finds the bundled registry in a checkout and it is valid', (t) => {
    output(t);
    assert.ok(fs.existsSync(bundledRegistryPath()), bundledRegistryPath());
    assert.equal(pluginSearch(undefined, { registry: bundledRegistryPath() }), 0);
  });
});
