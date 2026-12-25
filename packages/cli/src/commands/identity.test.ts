import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { AgentKeyStore, ApiKeyStore, AuditLog, PassportStore, VigylConfigSchema, agentKeysDir } from '@vigylx/daemon';
import { agentsIdentities, nhiList, nhiRevoke, passportIssue, passportRevoke, passportShow, passportVerify } from './identity';
import { closedTerminal, setPromptTerminal } from '../prompt';

let workspace: string;
/** Built at run time: an env value that must never be printed. */
const ENV_SECRET = ['gh', 'p', '_'].join('') + 'W'.repeat(36);

function options(extra: Record<string, unknown> = {}) {
  return {
    loadConfig: () =>
      VigylConfigSchema.parse({
        workspace_root: workspace,
        telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
        openai: { api_key: ['sk', 'test'].join('-') },
        mcp_servers: [{ name: 'github', command: 'node', env: { GITHUB_TOKEN: ENV_SECRET } }],
      }),
    ...extra,
  };
}

function output(t: TestContext): { read: () => string } {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(process.stdout, 'write', (chunk: unknown) => { lines.push(String(chunk)); return true; });
  return { read: () => lines.join(String.fromCharCode(10)) };
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-identity-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

function privateHalves(): string[] {
  const dir = agentKeysDir(workspace);
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => (JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { jwk: { d: string } }).jwk.d);
}

describe('vigyl agents identities', () => {
  it('lists every agent and the issuer with public keys only', (t) => {
    const printed = output(t);
    assert.equal(agentsIdentities(options()), 0);
    const text = printed.read();
    assert.ok(text.includes('agent:supervisor'));
    assert.ok(text.includes('agent:gateway'));
    assert.ok(text.includes('vigyl:issuer'));
    for (const secret of privateHalves()) assert.ok(!text.includes(secret));
  });
});

describe('vigyl passport', () => {
  it('issues, shows, verifies and revokes; a revoked agent is read-only', (t) => {
    const printed = output(t);
    const out = path.join(workspace, 'portable.json');
    assert.equal(passportIssue('custom.deployer', { risks: 'read,write', autonomy: 'supervised', days: '7', out }, options()), 0);
    assert.equal(passportVerify(out, options()), 0);
    assert.equal(passportVerify('custom.deployer', options()), 0);
    assert.equal(passportShow('agent:custom.deployer', options()), 0);
    assert.equal(passportRevoke('custom.deployer', options()), 0);
    assert.match(printed.read(), /read-only until a new passport/);
    const keys = new AgentKeyStore(workspace);
    assert.equal(new PassportStore(workspace, () => [keys.issuer().publicKey]).state('agent:custom.deployer').status, 'revoked');
    const entries = new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).list({ type: 'agent_identity' });
    assert.deepEqual(entries.map((entry) => entry.detail['step']), ['passport_issued', 'passport_revoked']);
    assert.ok(entries.every((entry) => entry.agent === 'agent:custom.deployer'));
  });

  it('refuses a bad agent, autonomy or days', (t) => {
    output(t);
    assert.equal(passportIssue('not an agent', {}, options()), 1);
    assert.equal(passportIssue('executor', { autonomy: 'yolo' }, options()), 1);
    assert.equal(passportIssue('executor', { days: '9999' }, options()), 1);
  });
});

describe('vigyl nhi', () => {
  it('prints the inventory with no secret in it', (t) => {
    const created = new ApiKeyStore(workspace).create({ name: 'ci', scopes: ['commands:run'] });
    const printed = output(t);
    assert.equal(nhiList({}, options()), 0);
    assert.equal(nhiList({ json: true }, options()), 0);
    const text = printed.read();
    assert.ok(text.includes(created.record.id));
    assert.ok(text.includes('github:GITHUB_TOKEN'));
    assert.ok(!text.includes(created.key));
    assert.ok(!text.includes(ENV_SECRET));
    for (const secret of privateHalves()) assert.ok(!text.includes(secret));
  });

  // Not through output(): it mocks process.stdout.write, and this test awaits a
  // prompt, so the test runner's own report would be written into the mock.
  it('with a closed stdin, revokes nothing', async () => {
    const store = new ApiKeyStore(workspace);
    const created = store.create({ name: 'ci', scopes: ['status:read'] });
    const saved = { log: console.log, error: console.error };
    console.log = () => undefined;
    console.error = () => undefined;
    setPromptTerminal(closedTerminal());
    try {
      assert.equal(await nhiRevoke(created.record.id, {}, options()), 1);
    } finally {
      setPromptTerminal();
      console.log = saved.log;
      console.error = saved.error;
    }
    assert.ok(store.authenticate(created.key), 'still valid after no answer');
  });

  it('revokes a key only once the person says yes', async (t) => {
    output(t);
    const store = new ApiKeyStore(workspace);
    const created = store.create({ name: 'ci', scopes: ['status:read'] });
    assert.equal(await nhiRevoke(created.record.id, {}, options({ confirm: async () => false })), 1);
    assert.ok(store.authenticate(created.key), 'still valid after a no');
    assert.equal(await nhiRevoke(created.record.id, {}, options({ confirm: async () => true })), 0);
    assert.equal(store.authenticate(created.key), undefined);
    const steps = new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).list({ type: 'agent_identity' }).map((entry) => entry.detail['step']);
    assert.deepEqual(steps, ['nhi_revoke_declined', 'nhi_revoked']);
  });
});
