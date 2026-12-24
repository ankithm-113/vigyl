import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { amzDates, canonicalRequest, signRequest, uriEncode } from './aws-sigv4';
import { awsErrorCode, awsJson, awsPost, parseXml, xmlAll, xmlText, AwsError } from './aws-http';
import { ec2Error, fakeAwsCredentials, startAwsFake } from './aws-fake.helper.test';

/**
 * AWS's published example (General Reference, "Signature Version 4 signing
 * process": GET iam ListUsers on 2015-08-30). The secret is AWS's documented
 * example key, joined at run time so no key-shaped literal is in the source.
 */
const EXAMPLE = {
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: ['wJalrXUtnFEMI', 'K7MDENG+bPxRfiCYEXAMPLEKEY'].join('/'),
};
const EXAMPLE_TIME = Date.UTC(2015, 7, 30, 12, 36, 0);

describe('SigV4', () => {
  it('reproduces the AWS documented signature for IAM ListUsers', () => {
    const headers = signRequest({
      method: 'GET',
      url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: '',
      region: 'us-east-1',
      service: 'iam',
      credentials: EXAMPLE,
      now: EXAMPLE_TIME,
    });
    assert.equal(headers['x-amz-date'], '20150830T123600Z');
    assert.equal(
      headers.Authorization,
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, ' +
        'SignedHeaders=content-type;host;x-amz-date, ' +
        'Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
    );
  });

  it('signs a session token and sorts and encodes the query', () => {
    const headers = signRequest({
      method: 'POST', url: 'https://ec2.eu-west-1.amazonaws.com/?z=1&a=b%20c', headers: {}, body: 'x',
      region: 'eu-west-1', service: 'ec2', credentials: { ...EXAMPLE, sessionToken: 'session-value' }, now: EXAMPLE_TIME,
    });
    assert.equal(headers['x-amz-security-token'], 'session-value');
    assert.ok(headers.Authorization!.includes('SignedHeaders=host;x-amz-date;x-amz-security-token,'));
    const { text } = canonicalRequest('POST', new URL('https://h/?z=1&a=b%20c'), { host: 'h' }, 'p');
    assert.equal(text.split(String.fromCharCode(10))[2], 'a=b%20c&z=1');
  });

  it('encodes RFC 3986 style and formats dates', () => {
    assert.equal(uriEncode('a b/c~*'), 'a%20b%2Fc~%2A');
    assert.deepEqual(amzDates(EXAMPLE_TIME), { amzDate: '20150830T123600Z', dateStamp: '20150830' });
  });
});

describe('AWS HTTP', () => {
  it('sends a signed JSON call; the secret never leaves in the request', async () => {
    const creds = fakeAwsCredentials();
    const fake = await startAwsFake(() => ({ json: { ok: 1 } }));
    try {
      const reply = await awsJson<{ ok: number }>(
        { service: 'ce', region: 'us-east-1', url: fake.url }, { credentials: async () => creds }, 'Svc.Op', { a: 1 },
      );
      assert.deepEqual(reply, { ok: 1 });
      const req = fake.seen[0]!;
      assert.equal(req.target, 'Svc.Op');
      assert.match(String(req.headers.authorization), new RegExp('^AWS4-HMAC-SHA256 Credential=' + creds.accessKeyId + '/'));
      assert.ok(!JSON.stringify(req.headers).includes(creds.secretAccessKey));
      assert.ok(!req.body.includes(creds.secretAccessKey));
    } finally {
      await fake.close();
    }
  });

  it('relays only the AWS error code, never its message', async () => {
    const fake = await startAwsFake(() => ({ status: 400, json: { __type: 'com.amazon#AccessDeniedException', message: 'arn:aws:iam::123456789012:user/x' } }));
    try {
      await assert.rejects(
        awsJson({ service: 'ce', region: 'us-east-1', url: fake.url }, { credentials: async () => fakeAwsCredentials() }, 'T', {}),
        (error: Error) => error instanceof AwsError && error.message.includes('AccessDeniedException') && !error.message.includes('123456789012'),
      );
    } finally {
      await fake.close();
    }
    assert.equal(awsErrorCode(ec2Error('DryRunOperation')), 'DryRunOperation');
    assert.equal(awsErrorCode('<Code>bad code!</Code>'), '');
  });

  it('does not follow redirects, and caps the body', async () => {
    const redirect = (async () => new Response('', { status: 302, headers: { location: 'https://elsewhere' } })) as typeof fetch;
    await assert.rejects(
      awsPost({ service: 'ec2', region: 'us-east-1', url: 'https://ec2.us-east-1.amazonaws.com' }, { credentials: async () => fakeAwsCredentials(), fetcher: redirect }, {}, ''),
      /redirect/,
    );
    const big = (async () => new Response('x'.repeat(2000), { status: 200 })) as typeof fetch;
    await assert.rejects(
      awsPost({ service: 'ec2', region: 'us-east-1', url: 'https://ec2.us-east-1.amazonaws.com' }, { credentials: async () => fakeAwsCredentials(), fetcher: big, maxBytes: 100 }, {}, ''),
      /too large/,
    );
  });

  it('parses EC2-style XML and refuses DTDs', () => {
    const xml = parseXml('<?xml version="1.0"?><R xmlns="x"><set><item><id>a&amp;b</id></item><item><id>c</id></item></set><e/></R>');
    assert.deepEqual(xmlAll(xml, ['set', 'item']).map((i) => xmlText(i, 'id')), ['a&b', 'c']);
    assert.throws(() => parseXml('<!DOCTYPE x [<!ENTITY a "b">]><R>&a;</R>'));
    assert.throws(() => parseXml('<R><a></R>'));
  });
});
