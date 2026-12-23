import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { IDLE_AGENT_STATE } from './agent-state';
import {
  NO_INTERFACES,
  SERVER_INFO_LIMITS,
  buildServerInfo,
  cleanText,
  isServerId,
  loadOrCreateServerId,
  newServerId,
  serverIdPath,
  type ServerInfoInputs,
} from './server-identity';

const NL = String.fromCharCode(10);
const ESC = String.fromCharCode(27);

let stateDir: string;

beforeEach(() => {
  stateDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-server-id-')), '.vigyl');
});

afterEach(() => {
  fs.rmSync(path.dirname(stateDir), { recursive: true, force: true });
});

describe('server id', () => {
  it('accepts only srv_ and 16 lowercase hex characters', () => {
    assert.equal(isServerId('srv_0123456789abcdef'), true);
    assert.equal(isServerId(newServerId()), true);
    for (const bad of ['', 'srv_', 'srv_0123456789ABCDEF', 'srv_0123456789abcde', 'srv_0123456789abcdef0', 'xyz_0123456789abcdef', ' srv_0123456789abcdef', 'srv_0123456789abcdeg', 42, null, undefined]) {
      assert.equal(isServerId(bad), false, String(bad));
    }
  });

  it('is made once and read back the same on the next start, owner-only', () => {
    const first = loadOrCreateServerId(stateDir);
    const second = loadOrCreateServerId(stateDir);
    assert.equal(isServerId(first), true);
    assert.equal(second, first);
    assert.equal(fs.readFileSync(serverIdPath(stateDir), 'utf8'), first);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(serverIdPath(stateDir)).mode & 0o777, 0o600);
    }
    // No temporary files left behind by the atomic write.
    assert.deepEqual(fs.readdirSync(stateDir), ['server-id']);
  });

  it('two servers get different ids', () => {
    const other = path.join(path.dirname(stateDir), 'other');
    assert.notEqual(loadOrCreateServerId(stateDir), loadOrCreateServerId(other));
  });

  it('accepts a hand-edited file with a trailing newline', () => {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(serverIdPath(stateDir), 'srv_00112233aabbccdd' + NL);
    assert.equal(loadOrCreateServerId(stateDir), 'srv_00112233aabbccdd');
  });

  it('replaces a corrupt or wrong-shaped file with a new id', () => {
    for (const corrupt of ['', 'garbage', 'srv_00112233AABBCCDD', '{"id":"srv_00112233aabbccdd"}']) {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(serverIdPath(stateDir), corrupt, { mode: 0o644 });
      const id = loadOrCreateServerId(stateDir);
      assert.equal(isServerId(id), true, corrupt);
      assert.equal(fs.readFileSync(serverIdPath(stateDir), 'utf8'), id);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(serverIdPath(stateDir)).mode & 0o777, 0o600);
      }
      // And it is stable from then on.
      assert.equal(loadOrCreateServerId(stateDir), id);
    }
  });
});

function inputs(overrides: Partial<ServerInfoInputs> = {}): ServerInfoInputs {
  return {
    serverId: 'srv_00112233aabbccdd',
    hostname: 'build-box',
    platform: 'darwin',
    arch: 'arm64',
    version: '0.5.0',
    startedAt: Date.UTC(2026, 11, 23, 10, 0, 0),
    now: Date.UTC(2026, 11, 23, 10, 1, 30, 900),
    daemon: { version: '0.5.0', provider: 'openai', model: 'gpt-4o-mini', mcpServers: ['github', 'firebase'] },
    agents: IDLE_AGENT_STATE,
    interfaces: { telegram: true, slack: false, dashboard: { enabled: true, terminal: true } },
    plan: { plan: 'free', used: 7, limit: 100 },
    ...overrides,
  };
}

const KEYS = ['agents', 'arch', 'dashboard', 'integrations', 'model', 'name', 'plan', 'platform', 'serverId', 'slack', 'startedAt', 'status', 'telegram', 'uptimeSeconds', 'version'];

describe('the /server data', () => {
  it('has exactly the contract fields, with the right values', () => {
    const info = buildServerInfo(inputs());
    assert.deepEqual(Object.keys(info).sort(), KEYS);
    assert.deepEqual(info, {
      status: 'server_info',
      serverId: 'srv_00112233aabbccdd',
      name: 'build-box',
      platform: 'darwin',
      arch: 'arm64',
      version: '0.5.0',
      startedAt: '2026-12-23T10:00:00.000Z',
      uptimeSeconds: 90,
      model: { provider: 'openai', name: 'gpt-4o-mini' },
      agents: { supervisor: 'idle', machinePeer: 'idle', monitor: 'idle', mcpGuy: 'idle' },
      integrations: ['github', 'firebase'],
      slack: false,
      telegram: true,
      dashboard: { enabled: true, terminal: true },
      plan: { tier: 'free', used: 7, limit: 100 },
    });
  });

  it('cuts a hostname longer than 255 characters and drops control characters', () => {
    assert.equal(buildServerInfo(inputs({ hostname: 'h'.repeat(300) })).name, 'h'.repeat(255));
    assert.equal(buildServerInfo(inputs({ hostname: 'bad' + NL + ESC + '[31mhost' })).name, 'bad[31mhost');
    assert.equal(buildServerInfo(inputs({ hostname: '   ' })).name, 'unknown');
  });

  it('caps every string to its contract length', () => {
    const info = buildServerInfo(inputs({
      platform: 'p'.repeat(40),
      arch: 'a'.repeat(40),
      version: 'v'.repeat(40),
      daemon: { version: '0.5.0', provider: 'anthropic', model: 'm'.repeat(150), mcpServers: [] },
    }));
    assert.equal(info.platform.length, SERVER_INFO_LIMITS.platform);
    assert.equal(info.arch.length, SERVER_INFO_LIMITS.arch);
    assert.equal(info.version.length, SERVER_INFO_LIMITS.version);
    assert.equal(info.model.name.length, SERVER_INFO_LIMITS.model);
    assert.equal(info.model.provider, 'anthropic');
  });

  it('lists integrations by name only: cleaned, capped, no duplicates, no empties', () => {
    const names = ['github', 'github', 'x'.repeat(100), 'two' + NL + 'lines', '', ...Array.from({ length: 60 }, (_, i) => 'srv' + i)];
    const info = buildServerInfo(inputs({ daemon: { version: '0.5.0', provider: 'openai', model: 'm', mcpServers: names } }));
    assert.equal(info.integrations.length, SERVER_INFO_LIMITS.integrations);
    assert.deepEqual(info.integrations.slice(0, 4), ['github', 'x'.repeat(64), 'twolines', 'srv0']);
    for (const name of info.integrations) {
      assert.equal(typeof name, 'string');
      assert.ok(name.length >= 1 && name.length <= 64);
    }
  });

  it('reports no limit for Pro and Team, whatever the summary says', () => {
    assert.equal(buildServerInfo(inputs({ plan: { plan: 'pro', used: 5, limit: 100 } })).plan.limit, null);
    assert.equal(buildServerInfo(inputs({ plan: { plan: 'team', used: 5, limit: null } })).plan.limit, null);
    assert.deepEqual(buildServerInfo(inputs({ plan: { plan: 'free', used: -3, limit: 100 } })).plan, { tier: 'free', used: 0, limit: 100 });
  });

  it('reports tier enterprise with no limit, whatever the summary says', () => {
    assert.deepEqual(buildServerInfo(inputs({ plan: { plan: 'enterprise', used: 42, limit: null } })).plan,
      { tier: 'enterprise', used: 42, limit: null });
    assert.deepEqual(buildServerInfo(inputs({ plan: { plan: 'enterprise', used: 1, limit: 100 } })).plan,
      { tier: 'enterprise', used: 1, limit: null });
    // Any other plan name still falls back to free, as before.
    const unknown = { plan: 'platinum', used: 1, limit: 100 } as unknown as ServerInfoInputs['plan'];
    assert.equal(buildServerInfo(inputs({ plan: unknown })).plan.tier, 'free');
  });

  it('never reports the dashboard terminal on while the dashboard is off; defaults are all off', () => {
    const info = buildServerInfo(inputs({ interfaces: { telegram: false, slack: false, dashboard: { enabled: false, terminal: true } } }));
    assert.deepEqual(info.dashboard, { enabled: false, terminal: false });
    const none = buildServerInfo(inputs({ interfaces: NO_INTERFACES }));
    assert.equal(none.telegram, false);
    assert.equal(none.slack, false);
    assert.deepEqual(none.dashboard, { enabled: false, terminal: false });
  });

  it('never reports negative uptime when the clock moves back', () => {
    const info = buildServerInfo(inputs({ now: Date.UTC(2026, 11, 23, 9, 0, 0) }));
    assert.equal(info.uptimeSeconds, 0);
    assert.equal(Number.isInteger(info.uptimeSeconds), true);
  });

  it('cleanText keeps printable text and falls back when nothing is left', () => {
    assert.equal(cleanText('  ok  ', 10), 'ok');
    assert.equal(cleanText(undefined, 10), 'unknown');
    assert.equal(cleanText(NL, 10, ''), '');
  });
});
