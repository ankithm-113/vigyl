import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { BuiltinHealth, BuiltinHealthConfigSchema, VigylConfigSchema, portsBaselinePath, type VigylConfig } from '@vigylx/daemon';

import { forecast, ports, portsBaseline, serviceMap } from './builtin-health';

let workspace: string;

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
  });
}

const LISTENING = [
  { address: '0.0.0.0', port: 22, pid: 900, process: 'sshd' },
  { address: '0.0.0.0', port: 4444, pid: 31337, process: 'nc' },
];

function fakeHealth(cfg: VigylConfig, listeners = LISTENING): BuiltinHealth {
  const ss = ['State Recv-Q Send-Q Local Peer Process', ...listeners.map((l) => 'LISTEN 0 128 ' + l.address + ':' + l.port + ' 0.0.0.0:* users:((' + String.fromCharCode(34) + l.process + String.fromCharCode(34) + ',pid=' + l.pid + ',fd=3))')].join(String.fromCharCode(10));
  return new BuiltinHealth({
    workspaceRoot: cfg.workspace_root,
    config: BuiltinHealthConfigSchema.parse({}),
    services: [],
    analyzePaths: [],
    watchFiles: [],
    platform: 'linux',
    runner: async (file) => (file === 'ss' ? { kind: 'ok', stdout: ss } : { kind: 'missing' }),
  });
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-health-')));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl ports', () => {
  it('approves a baseline, then flags a new listener and exits 1', async (t) => {
    const out = output(t);
    const cfg = config();
    const code = await portsBaseline({ loadConfig: () => cfg, listeners: async () => ({ ok: true, listeners: [LISTENING[0]!] }) });
    assert.equal(code, 0);
    assert.ok(fs.existsSync(portsBaselinePath(path.join(workspace, '.vigyl'))));
    assert.match(out.read(), /Baseline approved: 1 listener/);

    assert.equal(await ports({ loadConfig: () => cfg, health: fakeHealth }), 1);
    assert.match(out.read(), /4444 .* UNEXPECTED/);
  });

  it('exits 0 when everything listening is in the baseline', async (t) => {
    output(t);
    const cfg = config();
    await portsBaseline({ loadConfig: () => cfg, listeners: async () => ({ ok: true, listeners: LISTENING }) });
    assert.equal(await ports({ loadConfig: () => cfg, health: fakeHealth }), 0);
  });

  it('writes no baseline when the listeners cannot be read', async (t) => {
    const out = output(t);
    const cfg = config();
    assert.equal(await portsBaseline({ loadConfig: () => cfg, listeners: async () => ({ ok: false, reason: 'not available on this OS' }) }), 1);
    assert.equal(fs.existsSync(portsBaselinePath(path.join(workspace, '.vigyl'))), false);
    assert.match(out.read(), /No baseline written/);
  });
});

describe('vigyl service-map and forecast', () => {
  it('prints the map as JSON', async (t) => {
    const out = output(t);
    const cfg = config();
    const code = await serviceMap({ json: true, loadConfig: () => cfg, health: fakeHealth });
    assert.equal(code, 0);
    const graph = JSON.parse(out.read()) as { nodes: Array<{ id: string }> };
    assert.ok(graph.nodes.some((n) => n.id === 'port:4444'));
  });

  it('says there is no history yet', async (t) => {
    const out = output(t);
    assert.equal(await forecast({ loadConfig: config, health: fakeHealth }), 0);
    assert.match(out.read(), /No health history yet/);
  });
});
