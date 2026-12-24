import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { API_KEY_PREFIX, ApiKeyStore, VigylConfigSchema, apiKeysPath, hashApiKey } from '@vigylx/daemon';
import { apiBaseUrl, apiCurlExamples, apiKeyCreate, apiKeyList, apiKeyRevoke, apiStatus } from './api';

let workspace: string;

function options(api: Record<string, unknown> = {}) {
  return {
    loadConfig: () =>
      VigylConfigSchema.parse({
        workspace_root: workspace,
        telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
        openai: { api_key: 'sk-test' },
        api,
      }),
  };
}

function output(t: TestContext): { read: () => string; clear: () => void } {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return { read: () => lines.join(String.fromCharCode(10)), clear: () => { lines.length = 0; } };
}

/** The key printed by create, found by its prefix. */
function printedKey(text: string): string {
  const match = new RegExp(API_KEY_PREFIX + '[A-Za-z0-9_-]{43}').exec(text);
  assert.ok(match, 'a key was printed');
  return match[0];
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-api-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl api-key', () => {
  it('create prints the key exactly once, stores only its hash, and reminds that the server is off', (t) => {
    const printed = output(t);
    assert.equal(apiKeyCreate('github actions', { scope: ['commands:run', 'commands:read'], expires: '30' }, options()), 0);
    const text = printed.read();
    const key = printedKey(text);
    assert.equal(text.split(key).length - 1, 1, 'shown once');
    const raw = fs.readFileSync(apiKeysPath(workspace), 'utf8');
    assert.equal(raw.includes(key), false);
    assert.ok(raw.includes(hashApiKey(key)));
    assert.ok(new ApiKeyStore(workspace).authenticate(key));
    assert.ok(text.includes('commands:run, commands:read'));
    assert.ok(text.includes('http://127.0.0.1:8475/v1/commands'));
    assert.ok(text.includes('Authorization: Bearer $VIGYL_API_KEY'));
    assert.ok(text.includes('"api": { "enabled": true }'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(apiKeysPath(workspace)).mode & 0o777, 0o600);
    const [summary] = new ApiKeyStore(workspace).list();
    assert.ok(summary?.expiresAt !== null && summary?.expiresAt !== undefined);
  });

  it('create refuses no scope, an unknown scope (no *), and a bad expiry, writing nothing', (t) => {
    const printed = output(t);
    assert.equal(apiKeyCreate('ci', {}, options()), 1);
    assert.equal(apiKeyCreate('ci', { scope: ['*'] }, options()), 1);
    assert.equal(apiKeyCreate('ci', { scope: ['commands:approve'] }, options()), 1);
    for (const expires of ['0', '-3', 'ten', '1.5', '99999']) {
      assert.equal(apiKeyCreate('ci', { scope: ['status:read'], expires }, options()), 1, expires);
    }
    assert.equal(fs.existsSync(apiKeysPath(workspace)), false);
    assert.equal(printed.read().includes(API_KEY_PREFIX), false);
  });

  it('list shows id, name, scopes and last used, never a key or a hash', (t) => {
    const printed = output(t);
    assert.equal(apiKeyCreate('ci', { scope: ['status:read'] }, options()), 0);
    const key = printedKey(printed.read());
    printed.clear();
    assert.equal(apiKeyList(options()), 0);
    const text = printed.read();
    const [summary] = new ApiKeyStore(workspace).list();
    assert.ok(summary);
    assert.ok(text.includes(summary.id));
    assert.ok(text.includes('status:read'));
    assert.ok(text.includes('last used never'));
    assert.equal(text.includes(key), false);
    assert.equal(text.includes(hashApiKey(key)), false);
    assert.equal(text.includes(API_KEY_PREFIX), false);
  });

  it('list says when there are none', (t) => {
    const printed = output(t);
    assert.equal(apiKeyList(options()), 0);
    assert.ok(printed.read().includes('No API keys.'));
  });

  it('revoke removes the key, and an unknown id fails', (t) => {
    const printed = output(t);
    apiKeyCreate('ci', { scope: ['status:read'] }, options());
    const key = printedKey(printed.read());
    const [summary] = new ApiKeyStore(workspace).list();
    assert.ok(summary);
    assert.equal(apiKeyRevoke(summary.id, options()), 0);
    assert.equal(new ApiKeyStore(workspace).authenticate(key), undefined);
    assert.equal(apiKeyRevoke(summary.id, options()), 1);
    assert.equal(apiKeyRevoke('nonsense', options()), 1);
  });
});

describe('vigyl api status', () => {
  it('shows off, the address and the key count; warns for a network address', (t) => {
    const printed = output(t);
    apiKeyCreate('ci', { scope: ['status:read'] }, options());
    printed.clear();
    assert.equal(apiStatus(options()), 0);
    let text = printed.read();
    assert.ok(text.includes('no (api.enabled)'));
    assert.ok(text.includes('127.0.0.1:8475'));
    assert.ok(text.includes('1 active'));
    assert.equal(text.includes('TLS'), false);
    printed.clear();
    assert.equal(apiStatus(options({ enabled: true, host: '0.0.0.0' })), 0);
    text = printed.read();
    assert.ok(text.includes('yes'));
    assert.ok(text.includes('TLS'));
  });

  it('builds the base URL and curl examples without the key inline', () => {
    const config = VigylConfigSchema.parse({
      workspace_root: os.tmpdir(), telegram: { bot_token: '1:test', allowed_chat_ids: [1] }, openai: { api_key: 'sk-test' }, api: { host: '0.0.0.0' },
    });
    assert.equal(apiBaseUrl(config), 'http://YOUR-SERVER-ADDRESS:8475/v1');
    for (const line of apiCurlExamples('http://h:1/v1')) assert.equal(line.includes(API_KEY_PREFIX), false);
  });
});
