import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  IntegrationHealthStore,
  MAX_ERROR_CHARS,
  cleanReason,
  configuredSecrets,
  createIntegrationHealthStore,
  integrationsPath,
  missingEnvNames,
  probeMcpServer,
  referencedEnvNames,
} from './integrations';
import { addRedactedValue } from './logger';
import { McpHub, type McpClientLike, type McpServerConfig } from './mcp-guy';

const dirs: string[] = [];
function tempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-integrations-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const SECRET = 'example-value-for-test-only';

function fakeClient(answer: (name: string) => unknown, tools = ['probe_read']): McpClientLike {
  return {
    listTools: async () => ({ tools: tools.map((name) => ({ name, annotations: { readOnlyHint: true } })) }),
    callTool: async ({ name }) => answer(name),
    close: async () => undefined,
  };
}

describe('referenced env names', () => {
  it('lists only ${NAME} values, once each, and never values', () => {
    const config = { env: { A: '${API_TOKEN}', B: 'literal', C: '${API_TOKEN}', D: '${bad name}', E: '${SITE}' } };
    assert.deepEqual(referencedEnvNames(config), ['API_TOKEN', 'SITE']);
    assert.deepEqual(missingEnvNames(config, { API_TOKEN: 'set', SITE: '  ' }), ['SITE']);
    assert.deepEqual(missingEnvNames({}, {}), []);
  });

  it('collects configured values to scrub, expanded from the environment', () => {
    const config = { env: { T: '${API_TOKEN}', U: 'short', V: 'a-literal-value' } };
    assert.deepEqual(configuredSecrets(config, { API_TOKEN: SECRET }), [SECRET, 'a-literal-value']);
  });
});

describe('cleanReason', () => {
  it('makes one printable line, removes known values and caps the length', () => {
    const nl = String.fromCharCode(10);
    const esc = String.fromCharCode(27);
    const out = cleanReason('HTTP 401' + nl + esc + '[31m token ' + SECRET + ' rejected', [SECRET]);
    assert.ok(!out.includes(SECRET));
    assert.ok(!out.includes(nl) && !out.includes(esc));
    assert.ok(out.startsWith('HTTP 401'));
    assert.equal(cleanReason('x'.repeat(500)).length, MAX_ERROR_CHARS);
    assert.equal(cleanReason('   '), 'failed (no reason given)');
  });
});

describe('IntegrationHealthStore', () => {
  it('records success and failure per server in .vigyl/integrations.json, owner-only', () => {
    const workspace = tempWorkspace();
    const store = new IntegrationHealthStore(integrationsPath(workspace), () => [SECRET]);
    store.record('vercel', { ok: true }, new Date('2026-12-24T10:00:00Z'));
    store.record('vercel', { ok: false, error: 'HTTP 401 for ' + SECRET }, new Date('2026-12-24T10:05:00Z'));
    store.record('github', { ok: true }, new Date('2026-12-24T10:06:00Z'));

    const file = path.join(workspace, '.vigyl', 'integrations.json');
    // Windows has no POSIX modes (it reports 0o666), as in the other tests.
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(SECRET));
    const records = store.read();
    assert.equal(records.vercel?.lastSuccess, '2026-12-24T10:00:00.000Z');
    assert.equal(records.vercel?.lastError?.at, '2026-12-24T10:05:00.000Z');
    assert.equal(records.vercel?.lastError?.message, 'HTTP 401 for [redacted]');
    assert.equal(records.github?.lastError, undefined);
  });

  it('reads a missing or broken file as empty', () => {
    const workspace = tempWorkspace();
    const store = new IntegrationHealthStore(integrationsPath(workspace));
    assert.deepEqual(store.read(), {});
    fs.mkdirSync(path.join(workspace, '.vigyl'));
    fs.writeFileSync(integrationsPath(workspace), '{not json');
    assert.deepEqual(store.read(), {});
  });
});

describe('the hub records each call', () => {
  const server: McpServerConfig = { name: 'probe', command: 'unused', env: { T: '${PROBE_TOKEN}' } };

  it('writes a success, a tool error and a thrown failure', async () => {
    const workspace = tempWorkspace();
    process.env.PROBE_TOKEN = SECRET;
    try {
      const health = createIntegrationHealthStore(workspace, [server]);
      const hub = new McpHub([server], {
        health,
        factory: async () =>
          fakeClient((name) => {
            if (name === 'probe_read') return { content: [{ type: 'text', text: 'fine' }] };
            if (name === 'probe_fail') return { content: [{ type: 'text', text: 'HTTP 403 using ' + SECRET }], isError: true };
            throw new Error('connection reset');
          }, ['probe_read', 'probe_fail', 'probe_throw']),
      });
      await hub.init();

      await hub.callTool('probe_read', {});
      assert.ok(health.read().probe?.lastSuccess);
      assert.equal(health.read().probe?.lastError, undefined);

      await hub.callTool('probe_fail', {});
      assert.equal(health.read().probe?.lastError?.message, 'HTTP 403 using [redacted]');

      await assert.rejects(hub.callTool('probe_throw', {}), /connection reset/);
      assert.equal(health.read().probe?.lastError?.message, 'connection reset');
      await hub.close();
    } finally {
      delete process.env.PROBE_TOKEN;
    }
  });

  it('a resolved vault value a server echoes back never leaves the hub', async () => {
    // The value a ${vault:...} ref resolved to is registered for redaction;
    // if a server puts it in a tool result, the hub must scrub it before the
    // result reaches the model, the app or a log (Month 15, vault refs).
    const resolved = 'vault-value-' + 'x'.repeat(12);
    addRedactedValue(resolved);
    const hub = new McpHub([server], {
      factory: async () => fakeClient(() => ({ content: [{ type: 'text', text: 'connected with ' + resolved }] })),
    });
    await hub.init();
    const result = await hub.callTool('probe_read', {});
    assert.equal(result.content[0]?.text?.includes(resolved), false);
    await hub.close();
  });

  it('a health store that cannot write never breaks the call', async () => {
    const hub = new McpHub([server], {
      health: { record: () => { throw new Error('disk full'); } },
      factory: async () => fakeClient(() => ({ content: [{ type: 'text', text: 'fine' }] })),
    });
    await hub.init();
    const result = await hub.callTool('probe_read', {});
    assert.equal(result.content[0]?.text, 'fine');
    await hub.close();
  });
});

describe('probeMcpServer', () => {
  const server: McpServerConfig = { name: 'probe', command: 'unused' };

  it('reports the tool count of a server that answers', async () => {
    let closed = false;
    const client = { ...fakeClient(() => null, ['a', 'b']), close: async () => { closed = true; } };
    const result = await probeMcpServer(server, { factory: async () => client });
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.tools, 2);
    assert.ok(closed);
  });

  it('reports a server that fails to start, scrubbed', async () => {
    const result = await probeMcpServer(
      { ...server, env: { T: '${PROBE_TOKEN}' } },
      { env: { PROBE_TOKEN: SECRET }, factory: async () => { throw new Error('bad token ' + SECRET); } },
    );
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.error, 'bad token [redacted]');
  });

  it('gives up on a server that never answers', async () => {
    const result = await probeMcpServer(server, { timeoutMs: 30, factory: () => new Promise(() => undefined) });
    assert.equal(result.ok, false);
    assert.match(!result.ok ? result.error : '', /no answer within 30 ms/);
  });
});
