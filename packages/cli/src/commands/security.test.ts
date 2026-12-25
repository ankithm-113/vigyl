import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { AutoBanConfigSchema, BanAllowList, BanManager, ConfigDrift, VigylConfigSchema, type VigylConfig } from '@vigylx/daemon';

import { bansList, bansRemove, driftAdd, driftCheck, driftList, driftRemove } from './security';

let workspace: string;
let calls: string[][];

function output(t: TestContext): { read: () => string } {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => {
    lines.push(args.join(' '));
  });
  t.mock.method(console, 'error', (...args: unknown[]) => {
    lines.push(args.join(' '));
  });
  return { read: () => lines.join(String.fromCharCode(10)) };
}

function config(): VigylConfig {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: 'unused', allowed_chat_ids: [1] },
    openai: { api_key: 'unused' },
    slack: { enabled: false },
    auto_ban: { backend: 'pf' },
  });
}

function bans(cfg: VigylConfig): BanManager {
  const banConfig = cfg.auto_ban ?? AutoBanConfigSchema.parse({});
  return new BanManager({
    stateDir: path.join(cfg.workspace_root, '.vigyl'),
    auditDir: path.join(cfg.workspace_root, '.vigyl'),
    config: banConfig,
    allow: new BanAllowList({ config: banConfig, env: {} }),
    runner: async (file, args) => {
      calls.push([file, ...args]);
      return { kind: 'ok', stdout: '' };
    },
  });
}

function drift(cfg: VigylConfig): ConfigDrift {
  return new ConfigDrift({
    stateDir: path.join(cfg.workspace_root, '.vigyl'),
    paths: { workspaceRoot: cfg.workspace_root, analyzePaths: [] },
    runner: async (_file, args) => ({ kind: 'ok', stdout: args.includes('cat-file') ? 'port = 80' + String.fromCharCode(10) : '.git' }),
  });
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-sec-')));
  fs.mkdirSync(path.join(workspace, 'repo'));
  fs.writeFileSync(path.join(workspace, 'app.conf'), 'port = 8080' + String.fromCharCode(10));
  calls = [];
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('vigyl bans', () => {
  it('lists bans and removes one with the fixed unban command', async (t) => {
    const out = output(t);
    const cfg = config();
    await bans(cfg).apply('203.0.113.9', 'test', 'cli');
    calls = [];
    assert.equal(await bansList({ loadConfig: () => cfg, bans }), 0);
    assert.ok(out.read().includes('203.0.113.9'));
    assert.equal(await bansRemove('203.0.113.9', { loadConfig: () => cfg, bans }), 0);
    assert.deepEqual(calls, [['pfctl', '-a', 'vigyl', '-t', 'banned', '-T', 'delete', '203.0.113.9']]);
    assert.equal(await bansRemove('203.0.113.9', { loadConfig: () => cfg, bans }), 1);
    assert.equal(await bansList({ loadConfig: () => cfg, bans }), 0);
    assert.ok(out.read().includes('No addresses are banned'));
  });
});

describe('vigyl drift', () => {
  it('adds, lists, checks (exit 2 on a difference) and removes', async (t) => {
    const out = output(t);
    const cfg = config();
    const options = { loadConfig: () => cfg, drift };
    assert.equal(await driftAdd('app.conf', { ...options, ref: 'main', file: 'etc/app.conf' }), 1, 'needs --repo');
    assert.equal(await driftAdd('app.conf', { ...options, repo: path.join(workspace, 'repo'), ref: 'main', file: 'etc/app.conf' }), 0);
    assert.equal(await driftList(options), 0);
    assert.ok(out.read().includes('d1'));
    assert.equal(await driftCheck(undefined, options), 2);
    assert.ok(out.read().includes('+ port = 8080'));
    assert.equal(await driftCheck('d9', options), 1);
    assert.equal(await driftRemove('d1', options), 0);
    assert.equal(await driftRemove('d1', options), 1);
  });
});
