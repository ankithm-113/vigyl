import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  API_KEY_PREFIX,
  ApiKeyStore,
  apiKeyUsagePath,
  apiKeysPath,
  hashApiKey,
  isApiKeyId,
  looksLikeApiKey,
} from './api-keys';

// The module object itself (not an import copy), so a mock reaches api-keys.ts.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const cryptoModule = require('node:crypto') as typeof import('node:crypto');

let workspace: string;

/** A well-formed key that was never issued, built at run time. */
function strangerKey(): string {
  return API_KEY_PREFIX + 'Z'.repeat(43);
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-api-keys-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('ApiKeyStore.create', () => {
  it('returns vgk_ + 43 base64url characters once and stores only its SHA-256', () => {
    const store = new ApiKeyStore(workspace);
    const { key, record } = store.create({ name: 'ci', scopes: ['commands:run'] });
    assert.ok(looksLikeApiKey(key));
    assert.ok(key.startsWith(API_KEY_PREFIX));
    assert.equal(key.length, API_KEY_PREFIX.length + 43);
    assert.ok(isApiKeyId(record.id));

    const raw = fs.readFileSync(apiKeysPath(workspace), 'utf8');
    assert.equal(raw.includes(key), false, 'the key itself is never written');
    assert.equal(raw.includes(key.slice(API_KEY_PREFIX.length)), false);
    assert.ok(raw.includes(hashApiKey(key)));
    const stored = JSON.parse(raw) as Array<Record<string, unknown>>;
    assert.deepEqual(Object.keys(stored[0] ?? {}).sort(), ['createdAt', 'expiresAt', 'hash', 'id', 'name', 'scopes']);
  });

  it('writes the file owner-only (0600) in an owner-only directory', { skip: process.platform === 'win32' }, () => {
    new ApiKeyStore(workspace).create({ name: 'ci', scopes: ['status:read'] });
    assert.equal(fs.statSync(apiKeysPath(workspace)).mode & 0o777, 0o600);
    // A second write replaces the file (rename) and keeps the mode.
    new ApiKeyStore(workspace).create({ name: 'ci2', scopes: ['status:read'] });
    assert.equal(fs.statSync(apiKeysPath(workspace)).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(apiKeysPath(workspace))).filter((f) => f.endsWith('.tmp')), []);
  });

  it('gives every key a different value and id', () => {
    const store = new ApiKeyStore(workspace);
    const a = store.create({ name: 'a', scopes: ['status:read'] });
    const b = store.create({ name: 'b', scopes: ['status:read'] });
    assert.notEqual(a.key, b.key);
    assert.notEqual(a.record.id, b.record.id);
  });

  it('accepts only the four scopes: no superscope', () => {
    const store = new ApiKeyStore(workspace);
    for (const bad of ['*', 'commands:approve', 'admin', '']) {
      assert.throws(() => store.create({ name: 'x', scopes: [bad] }), /scope/i, bad);
    }
    assert.throws(() => store.create({ name: 'x', scopes: [] }), /at least one scope/);
    const ok = store.create({ name: 'x', scopes: ['commands:run', 'commands:read', 'status:read', 'metrics:read', 'status:read'] });
    assert.deepEqual(ok.record.scopes, ['commands:run', 'commands:read', 'status:read', 'metrics:read']);
  });

  it('refuses a bad name or expiry', () => {
    const store = new ApiKeyStore(workspace);
    assert.throws(() => store.create({ name: ' ', scopes: ['status:read'] }), /name/);
    assert.throws(() => store.create({ name: 'a' + String.fromCharCode(10) + 'b', scopes: ['status:read'] }), /name/);
    assert.throws(() => store.create({ name: 'x'.repeat(65), scopes: ['status:read'] }), /name/);
    for (const days of [0, -1, 1.5, 4000]) {
      assert.throws(() => store.create({ name: 'x', scopes: ['status:read'], expiresInDays: days }), /Expiry/, String(days));
    }
    assert.equal(fs.existsSync(apiKeysPath(workspace)), false);
  });
});

describe('ApiKeyStore.authenticate', () => {
  it('finds the key it issued, with its scopes', () => {
    const store = new ApiKeyStore(workspace);
    const { key, record } = store.create({ name: 'ci', scopes: ['commands:run', 'status:read'] });
    assert.deepEqual(store.authenticate(key), { id: record.id, name: 'ci', scopes: ['commands:run', 'status:read'] });
  });

  it('refuses a missing, malformed or unknown key the same way (undefined)', () => {
    const store = new ApiKeyStore(workspace);
    const { key } = store.create({ name: 'ci', scopes: ['commands:run'] });
    for (const bad of [undefined, '', 'nope', key + 'x', key.slice(0, -1), strangerKey(), key.toUpperCase()]) {
      assert.equal(store.authenticate(bad), undefined, String(bad));
    }
  });

  it('refuses an expired key', () => {
    const past = new Date(Date.now() - 3 * 86_400_000);
    const { key } = new ApiKeyStore(workspace, { now: () => past }).create({ name: 'old', scopes: ['status:read'], expiresInDays: 1 });
    const store = new ApiKeyStore(workspace);
    assert.equal(store.authenticate(key), undefined);
    assert.equal(store.list()[0]?.expired, true);
    const fresh = new ApiKeyStore(workspace).create({ name: 'new', scopes: ['status:read'], expiresInDays: 30 });
    assert.ok(store.authenticate(fresh.key));
    assert.equal(store.list()[1]?.expired, false);
  });

  it('refuses a revoked key from the next request on, without a restart', () => {
    const server = new ApiKeyStore(workspace);
    const cli = new ApiKeyStore(workspace);
    const { key, record } = cli.create({ name: 'ci', scopes: ['status:read'] });
    assert.ok(server.authenticate(key));
    assert.equal(cli.revoke(record.id), true);
    assert.equal(server.authenticate(key), undefined);
    assert.equal(cli.revoke(record.id), false);
    assert.equal(cli.revoke('not-an-id'), false);
  });

  it('compares in constant time against every stored hash, matched or not', (t) => {
    const store = new ApiKeyStore(workspace);
    const a = store.create({ name: 'a', scopes: ['status:read'] });
    store.create({ name: 'b', scopes: ['status:read'] });
    store.create({ name: 'c', scopes: ['status:read'] });
    const compare = t.mock.method(cryptoModule, 'timingSafeEqual');
    assert.ok(store.authenticate(a.key));
    assert.equal(compare.mock.callCount(), 3, 'does not stop at the first (matching) key');
    assert.equal(store.authenticate(strangerKey()), undefined);
    assert.equal(compare.mock.callCount(), 6);
    // A malformed key still costs the same comparisons.
    assert.equal(store.authenticate('nope'), undefined);
    assert.equal(compare.mock.callCount(), 9);
    for (const call of compare.mock.calls) {
      const [x, y] = call.arguments as [Buffer, Buffer];
      assert.equal(x.length, 32);
      assert.equal(y.length, 32);
    }
  });

  it('skips an invalid entry rather than half-trusting it', () => {
    const store = new ApiKeyStore(workspace);
    const { key } = store.create({ name: 'ok', scopes: ['status:read'] });
    const entries = JSON.parse(fs.readFileSync(apiKeysPath(workspace), 'utf8')) as unknown[];
    entries.push({ id: 'key_AAAAAAAAAAAA', name: 'bad', hash: hashApiKey(strangerKey()), scopes: ['*'], createdAt: new Date().toISOString(), expiresAt: null });
    fs.writeFileSync(apiKeysPath(workspace), JSON.stringify(entries));
    assert.equal(store.list().length, 1);
    assert.equal(store.authenticate(strangerKey()), undefined);
    assert.ok(store.authenticate(key));

    fs.writeFileSync(apiKeysPath(workspace), '{not json');
    assert.deepEqual(store.list(), []);
    assert.equal(store.authenticate(key), undefined);
  });
});

describe('ApiKeyStore.touch', () => {
  it('records last use in its own 0600 file, at most once a minute, and never rewrites the key file', () => {
    let now = Date.now();
    const store = new ApiKeyStore(workspace, { now: () => new Date(now) });
    const { record } = store.create({ name: 'ci', scopes: ['status:read'] });
    const before = fs.readFileSync(apiKeysPath(workspace), 'utf8');
    assert.equal(store.list()[0]?.lastUsedAt, null);

    store.touch(record.id);
    const first = store.list()[0]?.lastUsedAt;
    assert.equal(first, new Date(now).toISOString());
    if (process.platform !== 'win32') assert.equal(fs.statSync(apiKeyUsagePath(workspace)).mode & 0o777, 0o600);

    now += 10_000;
    store.touch(record.id);
    assert.equal(store.list()[0]?.lastUsedAt, first, 'throttled');
    now += 60_000;
    store.touch(record.id);
    assert.equal(store.list()[0]?.lastUsedAt, new Date(now).toISOString());
    assert.equal(fs.readFileSync(apiKeysPath(workspace), 'utf8'), before);
  });

  it('cannot bring back a key the CLI revoked', () => {
    const server = new ApiKeyStore(workspace);
    const cli = new ApiKeyStore(workspace);
    const { key, record } = cli.create({ name: 'ci', scopes: ['status:read'] });
    cli.revoke(record.id);
    server.touch(record.id);
    assert.equal(server.authenticate(key), undefined);
    assert.deepEqual(server.list(), []);
    assert.equal(fs.existsSync(apiKeyUsagePath(workspace)), false, 'nothing written for a key that is gone');
  });
});
