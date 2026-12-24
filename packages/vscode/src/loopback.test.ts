import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_API_PORT, loopbackUrl } from './loopback';

describe('loopbackUrl', () => {
  it('accepts this machine only, and normalises it', () => {
    const cases: Array<[string, string]> = [
      ['http://127.0.0.1:8475', 'http://127.0.0.1:8475'],
      ['http://127.0.0.1', 'http://127.0.0.1:8475'],
      ['http://127.0.0.1:9000/', 'http://127.0.0.1:9000'],
      ['http://localhost:8475', 'http://127.0.0.1:8475'],
      ['http://LOCALHOST:8475', 'http://127.0.0.1:8475'],
      ['http://[::1]:8475', 'http://[::1]:8475'],
      ['https://127.0.0.2:8443', 'https://127.0.0.2:8443'],
      ['  http://127.0.0.1:8475  ', 'http://127.0.0.1:8475'],
    ];
    for (const [input, url] of cases) {
      const result = loopbackUrl(input, DEFAULT_API_PORT);
      assert.ok(result.ok, input);
      assert.equal(result.url, url, input);
    }
  });

  it('refuses anything that could leave the machine or smuggle a path', () => {
    for (const input of [
      'http://10.0.0.5:8475',
      'http://192.168.1.2:8475',
      'http://0.0.0.0:8475',
      'http://vigyl.example.com:8475',
      'http://127.0.0.1.example.com:8475',
      'http://localhost.example.com',
      'http://127.0.0.256:8475',
      'http://[::ffff:10.0.0.1]:8475',
      'http://user:pass@127.0.0.1:8475',
      'http://127.0.0.1:8475/v1',
      'http://127.0.0.1:8475/?x=1',
      'http://127.0.0.1:8475/#a',
      'ftp://127.0.0.1:8475',
      'file:///etc/passwd',
      'javascript:alert(1)',
      '127.0.0.1:8475',
      '',
      '   ',
    ]) {
      assert.equal(loopbackUrl(input, DEFAULT_API_PORT).ok, false, input);
    }
    assert.equal(loopbackUrl(undefined, DEFAULT_API_PORT).ok, false);
    assert.equal(loopbackUrl(8475, DEFAULT_API_PORT).ok, false);
  });
});
