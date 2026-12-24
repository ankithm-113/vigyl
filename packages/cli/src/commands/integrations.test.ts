import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { IntegrationHealthStore, VigylConfigSchema, integrationsPath, type VigylConfig } from '@vigylx/daemon';

import { ago, failingNow, integrations, integrationsDoctorOutcome } from './integrations';

let workspace: string;
const SECRET_VALUE = 'value-that-must-not-print';
const NOW = Date.parse('2026-12-24T12:00:00Z');

function output(t: TestContext): { read: () => string } {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return { read: () => lines.join(String.fromCharCode(10)) };
}

function config(servers: unknown[]): VigylConfig {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    slack: { enabled: false },
    mcp_servers: servers,
  });
}

const SERVERS = [
  { name: 'vercel', command: 'vigyl-mcp-vercel', env: { VERCEL_TOKEN: '${VERCEL_TOKEN}' } },
  { name: 'grafana', command: 'vigyl-mcp-grafana', env: { GRAFANA_TOKEN: '${GRAFANA_TOKEN}', GRAFANA_URL: '${GRAFANA_URL}' } },
  { name: 'off', command: 'vigyl-mcp-off', enabled: false },
];

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-integrations-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl integrations', () => {
  it('formats ages', () => {
    assert.equal(ago('2026-12-24T11:59:48Z', NOW), '12s ago');
    assert.equal(ago('2026-12-24T11:55:00Z', NOW), '5m ago');
    assert.equal(ago('2026-12-24T09:00:00Z', NOW), '3h ago');
    assert.equal(ago('2026-12-22T12:00:00Z', NOW), '2d ago');
    assert.equal(ago(undefined, NOW), undefined);
  });

  it('a failure after the last success is failing; one before it is not', () => {
    assert.equal(failingNow({ lastSuccess: '2026-12-24T10:00:00Z', lastError: { at: '2026-12-24T11:00:00Z', message: 'x' } }), true);
    assert.equal(failingNow({ lastSuccess: '2026-12-24T12:00:00Z', lastError: { at: '2026-12-24T11:00:00Z', message: 'x' } }), false);
    assert.equal(failingNow({}), false);
  });

  it('shows configured (names only), recorded success and error, without starting anything', async (t) => {
    const cfg = config(SERVERS);
    const store = new IntegrationHealthStore(integrationsPath(workspace));
    store.record('vercel', { ok: true }, new Date(NOW - 12_000));
    store.record('grafana', { ok: false, error: 'HTTP 401' }, new Date(NOW - 180_000));
    const out = output(t);
    let probed = 0;
    const code = await integrations({
      loadConfig: () => cfg,
      env: { VERCEL_TOKEN: SECRET_VALUE },
      now: () => NOW,
      probe: async () => {
        probed += 1;
        return { ok: true, tools: 1, ms: 1 };
      },
    });
    const text = out.read();
    assert.equal(code, 1, 'grafana is not configured');
    assert.equal(probed, 0);
    assert.match(text, /vercel.*configured.*last ok 12s ago/);
    assert.match(text, /grafana.*missing GRAFANA_TOKEN, GRAFANA_URL.*last error 3m ago: HTTP 401/);
    assert.match(text, /off.*disabled/);
    assert.ok(!text.includes(SECRET_VALUE));
  });

  it('--check probes enabled servers only and reports unreachable ones', async (t) => {
    const cfg = config(SERVERS);
    const out = output(t);
    const probed: string[] = [];
    const code = await integrations({
      check: true,
      timeout: '5',
      loadConfig: () => cfg,
      env: { VERCEL_TOKEN: SECRET_VALUE, GRAFANA_TOKEN: 'set', GRAFANA_URL: 'set' },
      now: () => NOW,
      probe: async (server, options) => {
        probed.push(server.name);
        assert.equal(options?.timeoutMs, 5000);
        return server.name === 'vercel' ? { ok: true, tools: 5, ms: 40 } : { ok: false, error: 'spawn ENOENT', ms: 3 };
      },
    });
    const text = out.read();
    assert.deepEqual(probed.sort(), ['grafana', 'vercel']);
    assert.equal(code, 1);
    assert.match(text, /vercel.*reachable [(]5 tools/);
    assert.match(text, /grafana.*unreachable: spawn ENOENT/);
  });

  it('rejects a bad --timeout and says so when no server is configured', async (t) => {
    const out = output(t);
    assert.equal(await integrations({ loadConfig: () => config([]), timeout: '0' }), 1);
    assert.equal(await integrations({ loadConfig: () => config([]) }), 0);
    assert.match(out.read(), /No MCP servers/);
  });

  it('--json prints names, never values', async (t) => {
    const out = output(t);
    await integrations({ json: true, loadConfig: () => config(SERVERS), env: { VERCEL_TOKEN: SECRET_VALUE } });
    const parsed = JSON.parse(out.read()) as Array<{ name: string; envNames: string[]; missing: string[] }>;
    assert.deepEqual(parsed.map((s) => s.name), ['vercel', 'grafana', 'off']);
    assert.deepEqual(parsed[0]!.envNames, ['VERCEL_TOKEN']);
    assert.ok(!out.read().includes(SECRET_VALUE));
  });
});

describe('doctor integrations section', () => {
  it('passes with nothing enabled, warns on missing env or a failing last call', () => {
    assert.equal(integrationsDoctorOutcome(config([]), {}).status, 'pass');
    const missing = integrationsDoctorOutcome(config(SERVERS), { VERCEL_TOKEN: 'set' });
    assert.equal(missing.status, 'warn');
    assert.match(missing.detail, /grafana: missing GRAFANA_TOKEN, GRAFANA_URL/);

    new IntegrationHealthStore(integrationsPath(workspace)).record('vercel', { ok: false, error: 'HTTP 500' });
    const failing = integrationsDoctorOutcome(config([SERVERS[0]]), { VERCEL_TOKEN: 'set' });
    assert.equal(failing.status, 'warn');
    assert.match(failing.detail, /vercel: last call failed/);
  });

  it('reads without writing', () => {
    integrationsDoctorOutcome(config(SERVERS), {});
    assert.ok(!fs.existsSync(path.join(workspace, '.vigyl')));
  });
});
