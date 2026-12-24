import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createSelfHostedApi, isPrivateAddress, privateHttpAllowed, selfHostedUrl } from './self-hosted';

describe('self-hosted base URLs', () => {
  it('knows the private ranges and refuses names', () => {
    for (const host of ['10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.1.10', '100.64.1.1', '127.0.0.1', '169.254.3.4', '[::1]', '[fd00::5]', '[fe80::1]']) {
      assert.equal(isPrivateAddress(host), true, host);
    }
    for (const host of ['8.8.8.8', '172.32.0.1', '192.169.0.1', 'pihole.local', 'localhost', '[2001:db8::1]', 'example.com']) {
      assert.equal(isPrivateAddress(host), false, host);
    }
  });

  it('accepts https and strips the trailing slash', () => {
    assert.deepEqual(selfHostedUrl('X_URL', 'https://pve.example.com:8006/', false, 'X_ALLOW'), { base: 'https://pve.example.com:8006', error: '' });
  });

  it('refuses plain http without the opt-in, and to a public or named host with it', () => {
    assert.match(selfHostedUrl('X_URL', 'http://192.168.1.2', false, 'X_ALLOW').error, /X_ALLOW=true/);
    assert.equal(selfHostedUrl('X_URL', 'http://192.168.1.2', true, 'X_ALLOW').base, 'http://192.168.1.2');
    assert.match(selfHostedUrl('X_URL', 'http://203.0.113.4', true, 'X_ALLOW').error, /not a private IP/);
    assert.match(selfHostedUrl('X_URL', 'http://pihole.lan', true, 'X_ALLOW').error, /not a private IP/);
  });

  it('refuses credentials, queries, other schemes and garbage, naming only the variable', () => {
    const secretish = ['pw', String(process.pid)].join('');
    const bad = ['https://u:' + secretish + '@h.example', 'https://h.example/?k=' + secretish, 'ftp://h.example', 'not a url', ''];
    for (const raw of bad) {
      const { base, error } = selfHostedUrl('X_URL', raw, true, 'X_ALLOW');
      assert.equal(base, '');
      assert.ok(error.startsWith('X_URL'), error);
      assert.ok(!error.includes(secretish));
    }
  });

  it('reads the opt-in as the word true only', () => {
    assert.equal(privateHttpAllowed({ A: 'true' }, 'A'), true);
    assert.equal(privateHttpAllowed({ A: 'TRUE ' }, 'A'), true);
    for (const value of ['1', 'yes', '', undefined]) assert.equal(privateHttpAllowed({ A: value }, 'A'), false);
  });

  it('a bad URL fails every call without sending', async () => {
    let sent = 0;
    const api = createSelfHostedApi({
      vendor: 'Thing',
      url: selfHostedUrl('X_URL', 'http://8.8.8.8', true, 'X_ALLOW'),
      credentials: [],
      headers: {},
      authHint: '',
      hooks: { fetcher: (async () => { sent += 1; return new Response('{}'); }) as typeof fetch },
    });
    await assert.rejects(api('GET', '/x'), /X_URL uses plain http/);
    assert.equal(sent, 0);
  });
});
