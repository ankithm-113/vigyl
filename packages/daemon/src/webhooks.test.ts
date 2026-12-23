import * as assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  WebhookStore,
  isWebhookId,
  parseWebhookSignature,
  parseWebhookTimestamp,
  signWebhookPayload,
  validWebhookName,
  verifyWebhookSignature,
  webhooksPath,
} from './webhooks';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-webhooks-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('WebhookStore', () => {
  it('creates a webhook with a 22-character id and a whsec_ secret of 48 hex characters', () => {
    const record = new WebhookStore(workspace).create('zapier deploys');
    assert.equal(isWebhookId(record.id), true);
    assert.match(record.secret, new RegExp('^whsec_[0-9a-f]{48}$'));
    assert.equal(record.name, 'zapier deploys');
    assert.equal(record.allowDestructive, false);
    assert.equal(record.enabled, true);
    assert.ok(!Number.isNaN(Date.parse(record.createdAt)));
  });

  it('defaults the name and refuses names that are too long or hold control characters', () => {
    const store = new WebhookStore(workspace);
    assert.equal(store.create().name, 'webhook');
    assert.throws(() => store.create('x'.repeat(65)));
    assert.throws(() => store.create('a' + String.fromCharCode(10) + 'b'));
    assert.equal(validWebhookName('x'.repeat(64)), true);
  });

  it('writes the file owner-only and atomically, leaving no temp file behind', { skip: process.platform === 'win32' }, () => {
    const store = new WebhookStore(workspace);
    store.create('one');
    store.create('two');
    const file = webhooksPath(workspace);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0);
    const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
    // Atomic: a rename replaces the file, so its inode changes on each write.
    const before = fs.statSync(file).ino;
    store.create('three');
    assert.notEqual(fs.statSync(file).ino, before);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 3);
  });

  it('repairs a file someone made world-readable on the next write', { skip: process.platform === 'win32' }, () => {
    const store = new WebhookStore(workspace);
    store.create('one');
    fs.chmodSync(webhooksPath(workspace), 0o644);
    store.create('two');
    assert.equal(fs.statSync(webhooksPath(workspace)).mode & 0o777, 0o600);
  });

  it('lists without secrets, and find returns the secret for the server', () => {
    const store = new WebhookStore(workspace);
    const record = store.create('one');
    const listed = store.list();
    assert.equal(listed.length, 1);
    assert.equal('secret' in listed[0]!, false);
    assert.ok(!JSON.stringify(listed).includes(record.secret));
    assert.equal(store.find(record.id)?.secret, record.secret);
    assert.equal(store.find('not an id'), undefined);
  });

  it('enables, disables, toggles allowDestructive and deletes', () => {
    const store = new WebhookStore(workspace);
    const record = store.create('one');
    assert.equal(store.setEnabled(record.id, false)?.enabled, false);
    assert.equal(store.find(record.id)?.enabled, false);
    assert.equal(store.setAllowDestructive(record.id, true)?.allowDestructive, true);
    assert.equal(store.find(record.id)?.allowDestructive, true);
    assert.equal(store.setEnabled('A'.repeat(22), true), undefined);
    assert.equal(store.delete(record.id), true);
    assert.equal(store.delete(record.id), false);
    assert.deepEqual(store.list(), []);
  });

  it('skips malformed entries and survives a corrupt file', () => {
    const store = new WebhookStore(workspace);
    const good = store.create('good');
    const file = webhooksPath(workspace);
    const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
    entries.push({ id: 'short', name: 'bad', secret: 'x', allowDestructive: true, enabled: true, createdAt: '' });
    fs.writeFileSync(file, JSON.stringify(entries));
    assert.deepEqual(store.list().map((entry) => entry.id), [good.id]);
    fs.writeFileSync(file, '{not json');
    assert.deepEqual(store.list(), []);
  });

  it('sees changes another process wrote, without a restart', () => {
    const daemonSide = new WebhookStore(workspace);
    const cliSide = new WebhookStore(workspace);
    const record = cliSide.create('one');
    assert.equal(daemonSide.find(record.id)?.enabled, true);
    cliSide.setEnabled(record.id, false);
    assert.equal(daemonSide.find(record.id)?.enabled, false);
  });
});

describe('webhook signatures', () => {
  const secret = 'whsec_' + 'ab'.repeat(24);

  it('is sha256=<hex HMAC-SHA256(secret, timestamp + "." + body)>', () => {
    const body = '{"command":"show disk usage"}';
    const expected = createHmac('sha256', secret).update('1700000000.' + body).digest('hex');
    assert.equal(signWebhookPayload(secret, '1700000000', body), 'sha256=' + expected);
  });

  it('verifies a good signature and refuses a changed body, timestamp or secret', () => {
    const body = '{"command":"uptime"}';
    const signature = parseWebhookSignature(signWebhookPayload(secret, '100', body))!;
    assert.equal(verifyWebhookSignature(secret, '100', body, signature), true);
    assert.equal(verifyWebhookSignature(secret, '101', body, signature), false);
    assert.equal(verifyWebhookSignature(secret, '100', body + ' ', signature), false);
    assert.equal(verifyWebhookSignature('whsec_' + 'cd'.repeat(24), '100', body, signature), false);
  });

  it('parses only sha256=<64 hex> and digit-only timestamps', () => {
    assert.equal(parseWebhookSignature('sha256=' + 'a'.repeat(64))?.length, 32);
    assert.equal(parseWebhookSignature('sha256=' + 'A'.repeat(64))?.length, 32);
    for (const bad of [undefined, '', 'a'.repeat(64), 'sha256=' + 'a'.repeat(63), 'sha256=' + 'g'.repeat(64), 'sha1=' + 'a'.repeat(40)]) {
      assert.equal(parseWebhookSignature(bad), undefined, String(bad));
    }
    assert.equal(parseWebhookTimestamp('1700000000'), 1700000000);
    for (const bad of [undefined, '', '-1', '1.5', '1e9', ' 1', '1'.repeat(13)]) {
      assert.equal(parseWebhookTimestamp(bad), undefined, String(bad));
    }
  });
});
