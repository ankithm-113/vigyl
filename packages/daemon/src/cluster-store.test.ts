import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  ClusterStore,
  ClusterStoreError,
  clustersPath,
  containsApiKeyLike,
  isClusterName,
  isKeyEnvName,
  normalizeMemberUrl,
} from './cluster-store';

let dir: string;

/** A key-shaped value made at run time, never written into the source. */
function fakeKey(): string {
  return ['vgk', randomBytes(32).toString('base64url')].join('_');
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-clusters-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('cluster names and key_env', () => {
  it('accepts plain names and refuses empty, long or odd ones', () => {
    assert.equal(isClusterName('web'), true);
    assert.equal(isClusterName('web-1.prod_eu'), true);
    assert.equal(isClusterName(''), false);
    assert.equal(isClusterName('-web'), false);
    assert.equal(isClusterName('a b'), false);
    assert.equal(isClusterName('x'.repeat(65)), false);
  });

  it('key_env must look like an environment variable name, and never like a key', () => {
    assert.equal(isKeyEnvName('WEB1_VIGYL_KEY'), true);
    assert.equal(isKeyEnvName('_K'), true);
    assert.equal(isKeyEnvName('1KEY'), false);
    assert.equal(isKeyEnvName('MY-KEY'), false);
    assert.equal(isKeyEnvName('$KEY'), false);
    assert.equal(isKeyEnvName(''), false);
    assert.equal(isKeyEnvName(fakeKey()), false);
    // A key that happens to have no dash still starts with the prefix.
    assert.equal(isKeyEnvName(['vgk', 'abcdefghijklmnopqrstuvwxyz'].join('_')), false);
  });
});

describe('normalizeMemberUrl', () => {
  it('requires https, allowing http only for loopback', () => {
    assert.equal(normalizeMemberUrl('https://web-1.example.com'), 'https://web-1.example.com');
    assert.equal(normalizeMemberUrl('http://127.0.0.1:8475'), 'http://127.0.0.1:8475');
    assert.equal(normalizeMemberUrl('http://[::1]:8475'), 'http://[::1]:8475');
    assert.throws(() => normalizeMemberUrl('http://web-1.example.com'), ClusterStoreError);
    assert.throws(() => normalizeMemberUrl('http://10.0.0.5:8475'), ClusterStoreError);
    assert.throws(() => normalizeMemberUrl('http://localhost:8475'), ClusterStoreError);
    assert.throws(() => normalizeMemberUrl('ftp://web-1.example.com'), ClusterStoreError);
    assert.throws(() => normalizeMemberUrl('web-1.example.com'), ClusterStoreError);
  });

  it('strips a trailing slash and /v1, keeps a proxy prefix', () => {
    assert.equal(normalizeMemberUrl('https://web-1.example.com/'), 'https://web-1.example.com');
    assert.equal(normalizeMemberUrl('https://web-1.example.com/v1/'), 'https://web-1.example.com');
    assert.equal(normalizeMemberUrl('https://gw.example.com/vigyl/v1'), 'https://gw.example.com/vigyl');
  });

  it('refuses credentials, a query string, a fragment or a key anywhere in the URL', () => {
    assert.throws(() => normalizeMemberUrl('https://user:pw@web-1.example.com'), ClusterStoreError);
    assert.throws(() => normalizeMemberUrl('https://web-1.example.com/?x=1'), ClusterStoreError);
    assert.throws(() => normalizeMemberUrl('https://web-1.example.com/#a'), ClusterStoreError);
    const key = fakeKey();
    assert.throws(
      () => normalizeMemberUrl('https://web-1.example.com/?api_key=' + key),
      (err: Error) => err instanceof ClusterStoreError && !err.message.includes(key),
    );
    assert.throws(() => normalizeMemberUrl('https://web-1.example.com/' + key), ClusterStoreError);
  });
});

describe('ClusterStore', () => {
  it('creates, adds, shows, removes and deletes, writing an owner-only file atomically', () => {
    const store = new ClusterStore(dir);
    assert.deepEqual(store.list(), []);
    store.create('web');
    store.addMember('web', { name: 'web-1', url: 'https://web-1.example.com/v1', key_env: 'WEB1_KEY' });
    store.addMember('web', { name: 'web-2', url: 'http://127.0.0.1:8475', key_env: 'WEB2_KEY' });
    assert.deepEqual(store.get('WEB'), {
      name: 'web',
      members: [
        { name: 'web-1', url: 'https://web-1.example.com', key_env: 'WEB1_KEY' },
        { name: 'web-2', url: 'http://127.0.0.1:8475', key_env: 'WEB2_KEY' },
      ],
    });
    const file = clustersPath(dir);
    assert.equal(file, path.join(dir, '.vigyl', 'clusters.json'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['clusters.json']);
    assert.equal(store.removeMember('web', 'web-1'), true);
    assert.equal(store.removeMember('web', 'web-1'), false);
    assert.equal(store.delete('web'), true);
    assert.equal(store.delete('web'), false);
    assert.deepEqual(store.list(), []);
  });

  it('refuses duplicates, a missing cluster, and two members sharing one key variable', () => {
    const store = new ClusterStore(dir);
    store.create('web');
    assert.throws(() => store.create('Web'), ClusterStoreError);
    assert.throws(() => store.addMember('db', { name: 'a', url: 'https://a.example.com', key_env: 'A_KEY' }), ClusterStoreError);
    store.addMember('web', { name: 'a', url: 'https://a.example.com', key_env: 'A_KEY' });
    assert.throws(() => store.addMember('web', { name: 'A', url: 'https://b.example.com', key_env: 'B_KEY' }), ClusterStoreError);
    assert.throws(() => store.addMember('web', { name: 'b', url: 'https://b.example.com', key_env: 'A_KEY' }), ClusterStoreError);
  });

  it('refuses a raw key as key_env, and never echoes it', () => {
    const store = new ClusterStore(dir);
    store.create('web');
    const key = fakeKey();
    assert.throws(
      () => store.addMember('web', { name: 'a', url: 'https://a.example.com', key_env: key }),
      (err: Error) => err instanceof ClusterStoreError && !err.message.includes(key) && err.message.includes('NAME'),
    );
    assert.throws(() => store.addMember('web', { name: 'a', url: 'http://a.example.com', key_env: 'A_KEY' }), ClusterStoreError);
    assert.equal(fs.readFileSync(clustersPath(dir), 'utf8').includes(key), false);
  });

  it('refuses to read a file that holds a key, without quoting it', () => {
    const key = fakeKey();
    fs.mkdirSync(path.join(dir, '.vigyl'));
    fs.writeFileSync(
      clustersPath(dir),
      JSON.stringify({ clusters: [{ name: 'web', members: [{ name: 'a', url: 'https://a.example.com', key_env: key }] }] }),
    );
    assert.throws(
      () => new ClusterStore(dir).list(),
      (err: Error) => err instanceof ClusterStoreError && !err.message.includes(key) && err.message.includes('revoke'),
    );
    assert.equal(containsApiKeyLike(fs.readFileSync(clustersPath(dir), 'utf8')), true);
  });

  it('refuses a hand-edited file with an http member, an extra field or bad JSON', () => {
    fs.mkdirSync(path.join(dir, '.vigyl'));
    const write = (data: unknown): void => fs.writeFileSync(clustersPath(dir), typeof data === 'string' ? data : JSON.stringify(data));
    write({ clusters: [{ name: 'web', members: [{ name: 'a', url: 'http://a.example.com', key_env: 'A' }] }] });
    assert.throws(() => new ClusterStore(dir).list(), ClusterStoreError);
    write({ clusters: [{ name: 'web', members: [{ name: 'a', url: 'https://a.example.com', key_env: 'A', key: 'x' }] }] });
    assert.throws(() => new ClusterStore(dir).list(), ClusterStoreError);
    write({ clusters: [{ name: 'web', members: [{ name: 'a', url: 'https://a.example.com', key_env: 'A-B' }] }] });
    assert.throws(() => new ClusterStore(dir).list(), ClusterStoreError);
    write('{ not json');
    assert.throws(() => new ClusterStore(dir).list(), ClusterStoreError);
    write({ clusters: [{ name: 'web', members: [{ name: 'a', url: 'https://a.example.com', key_env: 'A' }] }] });
    assert.equal(new ClusterStore(dir).list().length, 1);
  });
});
