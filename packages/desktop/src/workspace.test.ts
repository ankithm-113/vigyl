import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Controller } from './controller';
import type { CliDeps, ExecFileFn } from './cli';
import { daemonPidAlive, loginUrl, readToken, readWorkspace, type TokenDeps, type WorkspaceInfo } from './workspace';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-desktop-ws-'));
}

function writeConfig(dir: string, body: unknown): void {
  fs.writeFileSync(path.join(dir, 'vigyl.config.json'), typeof body === 'string' ? body : JSON.stringify(body));
}

test('reads only workspace_root and dashboard, with the daemon defaults', () => {
  const dir = tempDir();
  writeConfig(dir, { workspace_root: '/srv/app', openai: { api_key: 'sk-proj-secret' }, telegram: { bot_token: 't' } });
  const r = readWorkspace(dir);
  assert.ok(r.ok);
  assert.deepEqual(r.info, { configDir: dir, workspaceRoot: '/srv/app', dashboard: { enabled: true, port: 8473, terminal: false } });
  assert.ok(!JSON.stringify(r.info).includes('secret'));
});

test('dashboard fields are honoured and bounded like the daemon schema', () => {
  const dir = tempDir();
  writeConfig(dir, { workspace_root: '/srv/app', dashboard: { port: 9100, terminal: true } });
  const r = readWorkspace(dir);
  assert.ok(r.ok);
  assert.equal(r.info.dashboard.port, 9100);
  assert.equal(r.info.dashboard.terminal, true);
  for (const port of [80, 70000, 8473.5, '8473']) {
    writeConfig(dir, { workspace_root: '/srv/app', dashboard: { port } });
    assert.equal(readWorkspace(dir).ok, false, String(port));
  }
});

test('missing config, bad JSON and no workspace_root are explained', () => {
  const dir = tempDir();
  const missing = readWorkspace(dir);
  assert.ok(!missing.ok && missing.reason.includes('vigyl init'));
  writeConfig(dir, '{nope');
  assert.equal(readWorkspace(dir).ok, false);
  writeConfig(dir, { dashboard: {} });
  const noRoot = readWorkspace(dir);
  assert.ok(!noRoot.ok && noRoot.reason.includes('workspace_root'));
  writeConfig(dir, { workspace_root: 'relative' });
  assert.equal(readWorkspace(dir).ok, false);
});

const info: WorkspaceInfo = { configDir: '/c', workspaceRoot: '/w', dashboard: { enabled: true, port: 8473, terminal: false } };
const TOKEN = 'abcDEF123_-xyz';

function tokenDeps(over: Partial<TokenDeps> & { body?: string } = {}): TokenDeps {
  return {
    readFile: () => over.body ?? JSON.stringify({ port: 8473, token: TOKEN, pid: 42, startedAt: 1 }),
    stat: over.stat ?? (() => ({ uid: 501, mode: 0o100600 })),
    getuid: over.getuid ?? (() => 501),
    isAlive: over.isAlive ?? (() => true),
    platform: over.platform ?? 'darwin',
  };
}

test('a good token file gives the login URL', () => {
  const r = readToken(info, tokenDeps());
  assert.ok(r.ok);
  assert.equal(loginUrl(r.token.port, r.token.token), 'http://127.0.0.1:8473/login?token=' + TOKEN);
});

test('the token file is refused when it is not owner-only, not ours, stale or on another port', () => {
  assert.equal(readToken(info, tokenDeps({ stat: () => ({ uid: 501, mode: 0o100644 }) })).ok, false);
  assert.equal(readToken(info, tokenDeps({ stat: () => ({ uid: 0, mode: 0o100600 }) })).ok, false);
  assert.equal(readToken(info, tokenDeps({ isAlive: () => false })).ok, false);
  const other = readToken(info, tokenDeps({ body: JSON.stringify({ port: 8474, token: TOKEN, pid: 42 }) }));
  assert.ok(!other.ok && other.reason.includes('8474'));
  for (const body of ['', '{}', 'null', JSON.stringify({ port: 8473, token: '', pid: 1 }), JSON.stringify({ port: 8473, token: 'a b', pid: 1 }), JSON.stringify({ port: 8473, token: 'x&next=http://evil', pid: 1 })]) {
    assert.equal(readToken(info, tokenDeps({ body })).ok, false, body);
  }
  // The reason never repeats the token.
  const bad = readToken(info, tokenDeps({ isAlive: () => false }));
  assert.ok(!bad.ok && !bad.reason.includes(TOKEN));
});

test('Windows skips the POSIX mode check', () => {
  assert.equal(readToken(info, tokenDeps({ platform: 'win32', stat: () => ({ uid: 0, mode: 0o100666 }) })).ok, true);
});

test('daemonPidAlive reads the PID file', () => {
  const dir = tempDir();
  assert.equal(daemonPidAlive(dir, () => true), false);
  fs.mkdirSync(path.join(dir, '.vigyl'));
  fs.writeFileSync(path.join(dir, '.vigyl', 'daemon.pid'), JSON.stringify({ pid: 7 }));
  assert.equal(daemonPidAlive(dir, (pid) => pid === 7), true);
  assert.equal(daemonPidAlive(dir, () => false), false);
});

test('Controller: start, status and login go through the CLI with argument arrays', async () => {
  const dir = tempDir();
  const root = tempDir();
  writeConfig(dir, { workspace_root: root, dashboard: { terminal: true } });
  fs.mkdirSync(path.join(root, '.vigyl'));
  const tokenFile = path.join(root, '.vigyl', 'dashboard.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ port: 8473, token: TOKEN, pid: process.pid, startedAt: 1 }), { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(tokenFile, 0o600);

  const calls: Array<{ file: string; args: readonly string[]; shell: false; cwd?: string }> = [];
  let running = false;
  const execFile: ExecFileFn = async (file, args, options) => {
    calls.push({ file, args, shell: options.shell, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) });
    const verb = args[args.length - 1];
    if (verb === 'start') running = true;
    if (verb === 'status') return { code: running ? 0 : 1, stdout: '', stderr: '' };
    if (verb === 'dashboard') return { code: running ? 0 : 1, stdout: 'http://127.0.0.1:8473/login?token=' + TOKEN, stderr: '' };
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  const cliDeps: CliDeps = { platform: process.platform, homedir: '/nowhere', env: { PATH: '/usr/bin' }, isFile: (f) => f === '/bin/vigyl-fake', execFile };
  const controller = new Controller({ version: 1, workspace: dir, cliPath: '/bin/vigyl-fake' }, { cli: cliDeps, sleep: async () => undefined });

  assert.equal((await controller.status()).state, 'stopped');
  assert.equal((await controller.login(0)).ok, false);
  assert.equal((await controller.start()).ok, true);
  assert.equal((await controller.status()).state, 'running');
  const login = await controller.login(0);
  assert.ok(login.ok);
  assert.equal(login.target.port, 8473);
  assert.equal(login.target.url, 'http://127.0.0.1:8473/login?token=' + TOKEN);
  assert.equal(login.workspace.dashboard.terminal, true);

  for (const call of calls) {
    assert.equal(call.file, '/bin/vigyl-fake');
    assert.equal(call.shell, false);
    assert.equal(call.cwd, dir);
    assert.equal(call.args.length, 1);
  }
  assert.deepEqual(calls.map((c) => c.args[0]), ['status', 'dashboard', 'start', 'status', 'dashboard']);
});

test('Controller: no workspace means not set up, and no CLI is run', async () => {
  const calls: string[] = [];
  const cliDeps: CliDeps = {
    platform: 'darwin',
    homedir: '/nowhere',
    env: {},
    isFile: () => false,
    execFile: async (file) => {
      calls.push(file);
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const controller = new Controller({ version: 1 }, { cli: cliDeps, sleep: async () => undefined });
  const status = await controller.status();
  assert.equal(status.state, 'not-set-up');
  assert.equal(calls.length, 0);
});
