'use strict';
const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const payload = require('../extension/payload.js');

const NL = String.fromCharCode(10);

describe('buildPayload', () => {
  it('sends only the selected text, the client and a stripped source', () => {
    const body = payload.buildPayload('  Error: ECONNREFUSED 127.0.0.1:5432  ', 'https://ci.example.com/acme/app/-/jobs/42?token=abc&x=1#L10');
    assert.deepEqual(Object.keys(body).sort(), ['client', 'source', 'text']);
    assert.equal(body.text, 'Error: ECONNREFUSED 127.0.0.1:5432');
    assert.equal(body.client, 'browser');
    assert.equal(body.source, 'https://ci.example.com/acme/app/-/jobs/42');
  });

  it('never carries cookies, HTML, headers or the query string', () => {
    const body = payload.buildPayload('build failed', 'https://user:pass@ci.example.com/run?session=s3cr3t');
    const json = JSON.stringify(body);
    for (const word of ['cookie', 'Cookie', 'html', 'headers', 'session', 's3cr3t', 'user:pass', 'pass@', '?']) {
      assert.equal(json.includes(word), false, word + ' must not be in the payload');
    }
    assert.equal(body.source, 'https://ci.example.com/run');
  });

  it('drops non-http sources and empty selections', () => {
    assert.equal(payload.buildPayload('x', 'file:///etc/passwd').source, undefined);
    assert.equal(payload.buildPayload('x', 'chrome://settings').source, undefined);
    assert.equal(payload.buildPayload('x', 'not a url').source, undefined);
    assert.equal(payload.buildPayload('   ', 'https://a.example/'), undefined);
    assert.equal(payload.buildPayload(undefined, 'https://a.example/'), undefined);
  });

  it('caps the text, keeping the end (where the error usually is), and strips control bytes', () => {
    const long = 'a'.repeat(payload.MAX_TEXT_CHARS) + 'THE END';
    const body = payload.buildPayload(long, '');
    assert.equal(body.text.length, payload.MAX_TEXT_CHARS);
    assert.ok(body.text.endsWith('THE END'));
    const withControl = payload.buildPayload('one' + String.fromCharCode(27) + '[31m two' + NL + 'three', '');
    assert.equal(withControl.text, 'one[31m two' + NL + 'three');
  });
});

describe('the loopback rule', () => {
  it('accepts only http on 127.0.0.1 or [::1]', () => {
    assert.equal(payload.isLoopbackEndpoint('http://127.0.0.1:8475/v1/commands/explain'), true);
    assert.equal(payload.isLoopbackEndpoint('http://[::1]:8475/v1/commands/explain'), true);
    for (const url of [
      'https://127.0.0.1:8475/',
      'http://localhost:8475/',
      'http://127.0.0.2:8475/',
      'http://example.com/',
      'http://127.0.0.1.example.com/',
      'http://user:pw@127.0.0.1:8475/',
      'not a url',
    ]) {
      assert.equal(payload.isLoopbackEndpoint(url), false, url);
    }
  });

  it('builds the endpoint on 127.0.0.1 whatever port is stored', () => {
    assert.equal(payload.endpointFor(9000), 'http://127.0.0.1:9000/v1/commands/explain');
    assert.equal(payload.endpointFor('evil.example.com'), 'http://127.0.0.1:8475/v1/commands/explain');
    assert.equal(payload.endpointFor(70000), 'http://127.0.0.1:8475/v1/commands/explain');
  });
});

describe('sendForDiagnosis', () => {
  it('posts with credentials omitted, no referrer, a bearer key and only the payload', async () => {
    const calls = [];
    const fake = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ explanation: 'The database is not listening.' }) };
    };
    const body = payload.buildPayload('connection refused', 'https://ci.example.com/x?y=1');
    const result = await payload.sendForDiagnosis(fake, { apiKey: 'test-key-value', port: 8475 }, body);
    assert.deepEqual(result, { ok: true, text: 'The database is not listening.' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:8475/v1/commands/explain');
    assert.equal(calls[0].init.credentials, 'omit');
    assert.equal(calls[0].init.referrerPolicy, 'no-referrer');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key-value');
    assert.equal(Object.keys(calls[0].init.headers).some((h) => h.toLowerCase() === 'cookie'), false);
    assert.deepEqual(JSON.parse(calls[0].init.body), { text: 'connection refused', client: 'browser', source: 'https://ci.example.com/x' });
  });

  it('sends nothing without a key or a selection', async () => {
    let called = false;
    const fake = async () => {
      called = true;
      return { ok: true, json: async () => ({}) };
    };
    assert.equal((await payload.sendForDiagnosis(fake, {}, payload.buildPayload('x', ''))).ok, false);
    assert.equal((await payload.sendForDiagnosis(fake, { apiKey: 'k' }, undefined)).ok, false);
    assert.equal(called, false);
  });

  it('reports an error answer and an unreachable daemon plainly', async () => {
    const denied = async () => ({ ok: false, status: 403, json: async () => ({ message: 'This key does not have the scope.' }) });
    assert.deepEqual(await payload.sendForDiagnosis(denied, { apiKey: 'k' }, payload.buildPayload('x', '')), { ok: false, text: 'This key does not have the scope.' });
    const down = async () => {
      throw new Error('ECONNREFUSED');
    };
    assert.match((await payload.sendForDiagnosis(down, { apiKey: 'k' }, payload.buildPayload('x', ''))).text, /Could not reach/);
  });
});
