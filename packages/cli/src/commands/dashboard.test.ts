import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema } from '@vigylx/daemon';
import { dashboard, openerCommand } from './dashboard';

let workspace: string;

function config(extra: Record<string, unknown> = {}) {
  return () =>
    VigylConfigSchema.parse({
      workspace_root: workspace,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
      ...extra,
    });
}

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(String.fromCharCode(10));
}

function writeToken(record: Record<string, unknown>): void {
  const dir = path.join(workspace, '.vigyl');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'dashboard.json'), JSON.stringify(record), { mode: 0o600 });
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-dash-cli-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl dashboard', () => {
  it('prints the login URL and the SSH tunnel hint when the daemon wrote a token', async (t) => {
    writeToken({ port: 8473, token: 'tok_abc-123', pid: process.pid, startedAt: 1 });
    const printed = output(t);
    const opened: string[] = [];
    assert.equal(await dashboard({ loadConfig: config(), opener: (url) => opened.push(url) }), 0);
    assert.match(printed(), /http:[/][/]127[.]0[.]0[.]1:8473[/]login[?]token=tok_abc-123/);
    assert.ok(printed().includes('ssh -L 8473:127.0.0.1:8473 user@server'));
    assert.deepEqual(opened, [], 'opens nothing unless asked');
  });

  it('opens the browser only with --open', async (t) => {
    writeToken({ port: 9000, token: 'tok', pid: process.pid, startedAt: 1 });
    output(t);
    const opened: string[] = [];
    assert.equal(await dashboard({ open: true, loadConfig: config(), opener: (url) => opened.push(url) }), 0);
    assert.deepEqual(opened, ['http://127.0.0.1:9000/login?token=tok']);
  });

  it('says plainly when there is no token file', async (t) => {
    const printed = output(t);
    assert.equal(await dashboard({ loadConfig: config() }), 1);
    assert.match(printed(), /not running/);
    assert.match(printed(), /vigyl start/);
  });

  it('treats a token file from a dead daemon as not running', async (t) => {
    writeToken({ port: 8473, token: 'tok', pid: 999999, startedAt: 1 });
    const printed = output(t);
    assert.equal(await dashboard({ loadConfig: config(), isAlive: () => false }), 1);
    assert.match(printed(), /not running/);
    assert.equal(printed().includes('token=tok'), false);
  });

  it('says how to turn it on when disabled', async (t) => {
    writeToken({ port: 8473, token: 'tok', pid: process.pid, startedAt: 1 });
    const printed = output(t);
    assert.equal(await dashboard({ loadConfig: config({ dashboard: { enabled: false } }) }), 1);
    assert.match(printed(), /turned off/);
    assert.match(printed(), /"enabled": true/);
  });

  it('picks the platform opener', () => {
    assert.equal(openerCommand('darwin').command, 'open');
    assert.equal(openerCommand('linux').command, 'xdg-open');
    assert.deepEqual(openerCommand('win32'), { command: 'cmd', args: ['/c', 'start', '""'] });
  });
});
