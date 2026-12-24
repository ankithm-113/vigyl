import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema, WebhookStore, webhooksPath } from '@vigylx/daemon';
import {
  curlExample,
  webhookAllowDestructive,
  webhookCreate,
  webhookDelete,
  webhookDisable,
  webhookEnable,
  webhookList,
  webhookUrl,
} from './webhook';

let workspace: string;

function options(webhooks: Record<string, unknown> = {}) {
  return {
    loadConfig: () =>
      VigylConfigSchema.parse({
        workspace_root: workspace,
        telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
        openai: { api_key: 'sk-test' },
        webhooks,
      }),
  };
}

function output(t: TestContext): { read: () => string; clear: () => void } {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return { read: () => lines.join(String.fromCharCode(10)), clear: () => { lines.length = 0; } };
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-webhook-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl webhook', () => {
  it('create prints the URL, the secret exactly once, the curl example and the off reminder', (t) => {
    const printed = output(t);
    assert.equal(webhookCreate('zapier', options()), 0);
    const [record] = new WebhookStore(workspace).list();
    assert.ok(record);
    const secret = new WebhookStore(workspace).find(record.id)!.secret;
    const text = printed.read();
    assert.equal(count(text, secret), 1);
    assert.ok(text.includes('http://127.0.0.1:8474/webhook/' + record.id));
    assert.ok(text.includes('openssl dgst -sha256 -hmac'));
    assert.ok(text.includes('X-Vigyl-Signature: sha256=$SIG'));
    assert.ok(text.includes('webhooks'));
    assert.ok(text.includes('enabled'));
    assert.ok(text.includes('tunnel'));
    assert.ok(text.includes('Code by Zapier'));
    assert.ok(text.includes('allow-destructive ' + record.id + ' on'));
    // Windows has no POSIX modes (a fresh file reads as 0o666); the store's own tests skip this there too.
    if (process.platform !== 'win32') assert.equal(fs.statSync(webhooksPath(workspace)).mode & 0o777, 0o600);
  });

  it('create uses the configured host and port and drops the reminder when enabled', (t) => {
    const printed = output(t);
    assert.equal(webhookCreate(undefined, options({ enabled: true, host: '203.0.113.7', port: 9000 })), 0);
    const [record] = new WebhookStore(workspace).list();
    const text = printed.read();
    assert.ok(text.includes('http://203.0.113.7:9000/webhook/' + record!.id));
    assert.ok(!text.includes('The webhook server is off'));
    assert.ok(text.includes('plain HTTP'));
    assert.equal(record!.name, 'webhook');
  });

  it('create --source github makes a CI webhook and prints GitHub setup instead of the curl example', (t) => {
    const printed = output(t);
    assert.equal(webhookCreate('ci', { ...options(), source: 'github' }), 0);
    const [record] = new WebhookStore(workspace).list();
    assert.equal(record!.source, 'github');
    const text = printed.read();
    assert.ok(text.includes('Workflow runs'));
    assert.ok(text.includes('docs/CI-HEAL.md'));
    assert.ok(!text.includes('X-Vigyl-Signature: sha256=$SIG'));
  });

  it('create refuses an unknown --source without writing anything', (t) => {
    output(t);
    assert.equal(webhookCreate('ci', { ...options(), source: 'jenkins' }), 1);
    assert.equal(fs.existsSync(webhooksPath(workspace)), false);
  });

  it('create refuses a bad name without writing anything', (t) => {
    output(t);
    assert.equal(webhookCreate('x'.repeat(65), options()), 1);
    assert.equal(fs.existsSync(webhooksPath(workspace)), false);
  });

  it('list shows id, name, enabled, allowDestructive and created, never the secret', (t) => {
    const store = new WebhookStore(workspace);
    const one = store.create('one');
    const two = store.create('two');
    store.setEnabled(two.id, false);
    store.setAllowDestructive(two.id, true);
    const printed = output(t);
    assert.equal(webhookList(options()), 0);
    const text = printed.read();
    for (const record of [one, two]) {
      assert.ok(text.includes(record.id));
      assert.ok(text.includes(record.name));
      assert.ok(text.includes(record.createdAt));
      assert.ok(!text.includes(record.secret));
    }
    assert.ok(!text.includes('whsec_'));
    assert.ok(text.includes('disabled'));
    assert.ok(text.includes('destructive allowed'));
  });

  it('allow-destructive on warns plainly; off turns it back', (t) => {
    const record = new WebhookStore(workspace).create('one');
    const printed = output(t);
    assert.equal(webhookAllowDestructive(record.id, 'on', options()), 0);
    assert.ok(printed.read().includes('anyone holding this secret can then run destructive commands without your approval'));
    assert.equal(new WebhookStore(workspace).find(record.id)?.allowDestructive, true);
    assert.equal(webhookAllowDestructive(record.id, 'off', options()), 0);
    assert.equal(new WebhookStore(workspace).find(record.id)?.allowDestructive, false);
    assert.equal(webhookAllowDestructive(record.id, 'yes', options()), 1);
  });

  it('enable, disable and delete; unknown ids fail', (t) => {
    const record = new WebhookStore(workspace).create('one');
    output(t);
    assert.equal(webhookDisable(record.id, options()), 0);
    assert.equal(new WebhookStore(workspace).find(record.id)?.enabled, false);
    assert.equal(webhookEnable(record.id, options()), 0);
    assert.equal(new WebhookStore(workspace).find(record.id)?.enabled, true);
    assert.equal(webhookDelete(record.id, options()), 0);
    assert.equal(webhookDelete(record.id, options()), 1);
    assert.equal(webhookEnable('B'.repeat(22), options()), 1);
    assert.equal(webhookDisable('not an id', options()), 1);
  });

  it('builds URLs for any-address and IPv6 hosts', () => {
    const id = 'C'.repeat(22);
    const config = (host: string) => ({ webhooks: { enabled: true, host, port: 8474 } });
    assert.equal(webhookUrl(config('0.0.0.0'), id), 'http://YOUR-SERVER-ADDRESS:8474/webhook/' + id);
    assert.equal(webhookUrl(config('fd00::5'), id), 'http://[fd00::5]:8474/webhook/' + id);
    assert.ok(curlExample('http://x/webhook/' + id).every((line) => !line.includes('whsec_')));
  });
});
