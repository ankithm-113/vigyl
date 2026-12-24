import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { childEnv, plainText, resolveCli, runCli, type CliDeps, type ExecFileFn, type ExecFileOptions } from './cli';

interface Call {
  file: string;
  args: readonly string[];
  options: ExecFileOptions;
}

function fakeDeps(opts: {
  files?: string[];
  platform?: NodeJS.Platform;
  npmPrefix?: string;
  env?: NodeJS.ProcessEnv;
  exitCode?: number;
}): { deps: CliDeps; calls: Call[]; checked: string[] } {
  const files = new Set(opts.files ?? []);
  const calls: Call[] = [];
  const checked: string[] = [];
  const execFile: ExecFileFn = async (file, args, options) => {
    calls.push({ file, args, options });
    if (args[0] === 'prefix' && args[1] === '-g') {
      return opts.npmPrefix !== undefined ? { code: 0, stdout: opts.npmPrefix + String.fromCharCode(10), stderr: '' } : { code: 1, stdout: '', stderr: '' };
    }
    return { code: opts.exitCode ?? 0, stdout: 'out', stderr: '' };
  };
  const deps: CliDeps = {
    platform: opts.platform ?? 'darwin',
    homedir: opts.platform === 'win32' ? 'C:/Users/me' : '/Users/me',
    env: opts.env ?? { PATH: '/usr/bin:/bin' },
    isFile: (file) => {
      checked.push(file);
      return files.has(file);
    },
    execFile,
  };
  return { deps, calls, checked };
}

test('a path in settings wins and nothing else is searched', async () => {
  const { deps, calls, checked } = fakeDeps({ files: ['/custom/vigyl', '/opt/homebrew/bin/vigyl'] });
  const r = await resolveCli({ version: 1, cliPath: '/custom/vigyl' }, deps);
  assert.ok(r.ok);
  assert.equal(r.cli.command, '/custom/vigyl');
  assert.deepEqual(r.cli.prefixArgs, []);
  assert.equal(r.cli.source, 'settings');
  assert.equal(calls.length, 0);
  assert.deepEqual(checked, ['/custom/vigyl']);
});

test('a missing settings path is an error, not a reason to search', async () => {
  const { deps } = fakeDeps({ files: ['/opt/homebrew/bin/vigyl'] });
  const r = await resolveCli({ version: 1, cliPath: '/gone/vigyl' }, deps);
  assert.equal(r.ok, false);
});

test('a .js path in settings runs under node (nodePath, else a known node)', async () => {
  const js = '/repo/packages/cli/dist/index.js';
  const a = await resolveCli({ version: 1, cliPath: js, nodePath: '/n/bin/node' }, fakeDeps({ files: [js, '/n/bin/node'] }).deps);
  assert.ok(a.ok);
  assert.equal(a.cli.command, '/n/bin/node');
  assert.deepEqual(a.cli.prefixArgs, [js]);
  assert.deepEqual(a.cli.pathDirs, ['/n/bin']);

  const b = await resolveCli({ version: 1, cliPath: js }, fakeDeps({ files: [js, '/usr/local/bin/node'] }).deps);
  assert.ok(b.ok);
  assert.equal(b.cli.command, '/usr/local/bin/node');

  const c = await resolveCli({ version: 1, cliPath: js }, fakeDeps({ files: [js] }).deps);
  assert.equal(c.ok, false);
});

test("then npm's global prefix, asked with execFile and an argument array", async () => {
  const { deps, calls } = fakeDeps({
    files: ['/usr/local/bin/npm', '/Users/me/.npm-global/bin/vigyl', '/opt/homebrew/bin/vigyl'],
    npmPrefix: '/Users/me/.npm-global',
  });
  const r = await resolveCli({ version: 1 }, deps);
  assert.ok(r.ok);
  assert.equal(r.cli.command, '/Users/me/.npm-global/bin/vigyl');
  assert.equal(r.cli.source, 'npm prefix');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.file, '/usr/local/bin/npm');
  assert.deepEqual(calls[0]?.args, ['prefix', '-g']);
  assert.equal(calls[0]?.options.shell, false);
  assert.ok(String(calls[0]?.options.env['PATH']).startsWith('/usr/local/bin:'));
});

test('then /opt/homebrew/bin, /usr/local/bin and fnm, in that order', async () => {
  const brew = await resolveCli({ version: 1 }, fakeDeps({ files: ['/opt/homebrew/bin/vigyl', '/usr/local/bin/vigyl'] }).deps);
  assert.ok(brew.ok);
  assert.equal(brew.cli.command, '/opt/homebrew/bin/vigyl');

  const local = await resolveCli({ version: 1 }, fakeDeps({ files: ['/usr/local/bin/vigyl'] }).deps);
  assert.ok(local.ok);
  assert.equal(local.cli.command, '/usr/local/bin/vigyl');

  const fnm = '/Users/me/.local/share/fnm/aliases/default/bin/vigyl';
  const f = await resolveCli({ version: 1 }, fakeDeps({ files: [fnm] }).deps);
  assert.ok(f.ok);
  assert.equal(f.cli.command, fnm);
  assert.deepEqual(f.cli.pathDirs, ['/Users/me/.local/share/fnm/aliases/default/bin']);
});

test('an npm prefix without vigyl falls through to the known folders', async () => {
  const r = await resolveCli(
    { version: 1 },
    fakeDeps({ files: ['/opt/homebrew/bin/npm', '/usr/local/bin/vigyl'], npmPrefix: '/opt/homebrew' }).deps,
  );
  assert.ok(r.ok);
  assert.equal(r.cli.command, '/usr/local/bin/vigyl');
});

test('not found says how to install', async () => {
  const r = await resolveCli({ version: 1 }, fakeDeps({}).deps);
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(r.reason.includes('npm install -g @vigylx/cli'));
});

test('Windows: node.exe runs the global dist/index.js, never a .cmd', async () => {
  const sep = String.fromCharCode(92);
  const appData = ['C:', 'Users', 'me', 'AppData', 'Roaming'].join(sep);
  const programFiles = ['C:', 'Program Files'].join(sep);
  const entry = [appData, 'npm', 'node_modules', '@vigylx', 'cli', 'dist', 'index.js'].join(sep);
  const node = [programFiles, 'nodejs', 'node.exe'].join(sep);
  const { deps, calls } = fakeDeps({ platform: 'win32', files: [entry, node], env: { APPDATA: appData, ProgramFiles: programFiles, Path: 'C:' + sep + 'Windows' } });
  const r = await resolveCli({ version: 1 }, deps);
  assert.ok(r.ok);
  assert.equal(r.cli.command, node);
  assert.deepEqual(r.cli.prefixArgs, [entry]);
  assert.equal(calls.length, 0);
});

test('runCli: argument array, no shell, cwd is the workspace, a timeout', async () => {
  const { deps, calls } = fakeDeps({});
  const cli = { command: '/n/bin/node', prefixArgs: ['/repo/cli/dist/index.js'], pathDirs: ['/n/bin'], source: 'settings' };
  for (const verb of ['start', 'stop', 'status', 'dashboard'] as const) {
    await runCli(cli, verb, '/Users/me/project', deps);
  }
  assert.equal(calls.length, 4);
  for (const [i, verb] of ['start', 'stop', 'status', 'dashboard'].entries()) {
    const call = calls[i];
    assert.ok(call !== undefined);
    assert.equal(call.file, '/n/bin/node');
    assert.ok(Array.isArray(call.args));
    assert.deepEqual(call.args, ['/repo/cli/dist/index.js', verb]);
    assert.equal(call.options.shell, false);
    assert.equal(call.options.cwd, '/Users/me/project');
    assert.ok(call.options.timeout > 0);
    assert.ok(String(call.options.env['PATH']).startsWith('/n/bin:'));
  }
});

test('runCli dashboard drops the output (it holds the login token)', async () => {
  const { deps } = fakeDeps({});
  const cli = { command: '/x/vigyl', prefixArgs: [], pathDirs: ['/x'], source: 's' };
  const r = await runCli(cli, 'dashboard', '/w', deps);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
});

test('childEnv strips ELECTRON_ variables and prepends node', () => {
  const env = childEnv({ PATH: '/usr/bin:/bin', ELECTRON_RUN_AS_NODE: '1', electron_x: 'y', HOME: '/h' }, ['/n/bin'], 'darwin');
  assert.equal(env['PATH'], '/n/bin:/usr/bin:/bin');
  assert.equal(env['ELECTRON_RUN_AS_NODE'], undefined);
  assert.equal(env['electron_x'], undefined);
  assert.equal(env['HOME'], '/h');
  assert.equal(env['NO_COLOR'], '1');
});

test('plainText drops colour escapes and control bytes', () => {
  const esc = String.fromCharCode(27);
  assert.equal(plainText(esc + '[31mfailed' + esc + '[0m' + String.fromCharCode(7) + ' now'), 'failed now');
});
