import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema, ConfigError } from '@vigylx/daemon';
import { licenseActivate, licenseStatus } from './license';

const KEY = 'fixture-license_ab12';
const GOOD = { valid: true, plan: 'pro', validUntil: '2099-01-01T00:00:00Z' };
let workspace: string;
let stateDir: string;

function options(fetch: typeof globalThis.fetch = async () => Response.json(GOOD)) {
  return {
    loadConfig: () => VigylConfigSchema.parse({
      workspace_root: workspace,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
      billing: { url: 'https://billing.example' },
    }),
    fetch,
  };
}
function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(String.fromCharCode(10));
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-license-'));
  stateDir = path.join(workspace, '.vigyl');
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl license', () => {
  it('applies billing defaults and rejects unknown or invalid billing fields', () => {
    const base = {
      workspace_root: workspace,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
    };
    assert.deepEqual(VigylConfigSchema.parse(base).billing, {
      url: 'https://billing.vigyl.dev', free_command_limit: 100, upgrade_url: 'https://vigyl.dev/pricing',
    });
    for (const billing of [
      { url: 'not a URL' },
      { free_command_limit: 0 },
      { free_command_limit: 1.5 },
      { extra: true },
    ]) {
      assert.equal(VigylConfigSchema.safeParse({ ...base, billing }).success, false);
    }
  });

  it('shows free 0/100 on a fresh workspace', async (t) => {
    const printed = output(t);
    assert.equal(await licenseStatus(options()), 0);
    assert.match(printed(), /Plan: FREE/);
    assert.ok(printed().includes('Usage: 0/100 commands this month'));
    assert.match(printed(), /Resets in [0-9]+ days/);
    assert.ok(printed().includes('vigyl.dev/pricing'));
  });

  it('persists the key and status on success and masks the key in status', async (t) => {
    const printed = output(t);
    assert.equal(await licenseActivate(KEY, options()), 0);
    assert.match(printed(), /Activated PRO plan/);
    assert.ok(fs.readFileSync(path.join(stateDir, 'license.key'), 'utf8') === KEY);
    assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'license.json'), 'utf8')).plan, 'pro');
    if (process.platform !== 'win32') {
      for (const name of ['license.key', 'license.json']) {
        assert.equal(fs.statSync(path.join(stateDir, name)).mode & 0o777, 0o600);
      }
    }
    assert.equal(await licenseStatus(options()), 0);
    assert.match(printed(), /Plan: PRO/);
    assert.match(printed(), /0, unlimited/);
    assert.match(printed(), /Valid until: 2099-01-01/);
    assert.ok(printed().includes('*'.repeat(KEY.length - 4) + 'ab12'));
    assert.ok(!printed().includes(KEY));
  });

  it('rejects malformed keys without fetch or files', async (t) => {
    const printed = output(t);
    let calls = 0;
    const fake: typeof fetch = async () => { calls++; return Response.json(GOOD); };
    assert.equal(await licenseActivate('bad key!', options(fake)), 1);
    assert.equal(calls, 0);
    assert.match(printed(), /Invalid license key format/);
    assert.equal(fs.existsSync(stateDir), false);
  });

  it('returns exit code 1 and writes nothing for an invalid key', async (t) => {
    const printed = output(t);
    assert.equal(await licenseActivate(KEY, options(async () => Response.json({ ...GOOD, valid: false }))), 1);
    assert.match(printed(), /Invalid or expired license key/);
    assert.equal(fs.existsSync(stateDir), false);
    assert.ok(!printed().includes(KEY));
  });

  it('reports network errors without leaking the key', async (t) => {
    const printed = output(t);
    assert.equal(await licenseActivate(KEY, options(async () => { throw new Error(KEY); })), 1);
    assert.match(printed(), /Could not reach billing server/);
    assert.ok(!printed().includes(KEY));
  });

  it('handles config errors like device commands', async (t) => {
    const printed = output(t);
    const broken = { loadConfig: () => { throw new ConfigError('No config found'); } };
    assert.equal(await licenseStatus(broken), 1);
    assert.equal(await licenseActivate(KEY, broken), 1);
    assert.match(printed(), /No config found/);
  });
});
