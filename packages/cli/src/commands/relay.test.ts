import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema } from '@vigylx/daemon';
import { DEFAULT_RELAY_URL, relayDisable, relayEnable, relayStatus } from './relay';

let workspace: string;
let configPath: string;

function output(t: TestContext): { read: () => string } {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return { read: () => lines.join(String.fromCharCode(10)) };
}

function fileRelay(): Record<string, unknown> {
  return (JSON.parse(fs.readFileSync(configPath, 'utf-8')) as { relay: Record<string, unknown> }).relay;
}

function load() {
  return VigylConfigSchema.parse(JSON.parse(fs.readFileSync(configPath, 'utf-8')));
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-relay-'));
  configPath = path.join(workspace, 'vigyl.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    slack: { enabled: false },
  }));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl relay', () => {
  it('enable writes the default URL and keeps the rest of the file', (t) => {
    const printed = output(t);
    assert.equal(relayEnable(undefined, { configPath }), 0);
    assert.deepEqual(fileRelay(), { enabled: true, url: DEFAULT_RELAY_URL });
    assert.ok(load().relay.enabled);
    assert.equal((JSON.parse(fs.readFileSync(configPath, 'utf-8')) as { slack: unknown }).slack !== undefined, true);
    assert.ok(printed.read().includes('vigyl stop && vigyl start'));
  });

  it('enable refuses plain ws to a remote relay and query strings, and writes nothing', (t) => {
    output(t);
    const before = fs.readFileSync(configPath, 'utf-8');
    assert.equal(relayEnable('ws://relay.example', { configPath }), 1);
    assert.equal(relayEnable('wss://relay.example/?token=x', { configPath }), 1);
    assert.equal(fs.readFileSync(configPath, 'utf-8'), before);
    assert.equal(relayEnable('ws://127.0.0.1:9100', { configPath }), 0);
    assert.equal(fileRelay()['url'], 'ws://127.0.0.1:9100');
  });

  it('disable keeps the URL, turns it off', (t) => {
    output(t);
    relayEnable('wss://relay.example', { configPath });
    assert.equal(relayDisable({ configPath }), 0);
    assert.deepEqual(fileRelay(), { enabled: false, url: 'wss://relay.example' });
  });

  it('status says off, and when on reads the state the daemon wrote', (t) => {
    const printed = output(t);
    assert.equal(relayStatus({ loadConfig: load }), 0);
    assert.ok(printed.read().includes('disabled'));
    relayEnable('wss://relay.example', { configPath });
    fs.mkdirSync(path.join(workspace, '.vigyl'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.vigyl', 'relay-state.json'), JSON.stringify({
      state: 'connected', url: 'wss://relay.example', room: 'rROOMIDROOMIDROOMID', since: Date.now(), channels: 0, pid: process.pid,
    }));
    assert.equal(relayStatus({ loadConfig: load }), 0);
    const text = printed.read();
    assert.ok(text.includes('connected'));
    assert.ok(text.includes('rROOMIDROOMIDROOMID'));
    assert.ok(text.includes('needs a paid plan'));
  });
});
