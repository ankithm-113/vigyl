import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { signingKey, sha256Hex, canonicalRequest } from '../shared/aws-sigv4';
import { createHmac } from 'node:crypto';
import { TOOL_RISKS, createCloudFrontApi, invalidationBatch, isInvalidationPath, registerCloudFrontTools } from './index';

const NL = String.fromCharCode(10);
const KEY_ID = ['AKIA', 'FAKE', String(process.pid).padStart(8, '0')].join('');
const SECRET = fakeSecret('awssecret');
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = []) {
  const fake = await startFake('/2020-05-31', replies);
  servers.push(fake);
  const api = createCloudFrontApi({}, { baseUrl: fake.baseUrl, credentials: async () => ({ accessKeyId: KEY_ID, secretAccessKey: SECRET }), now: () => NOW });
  let n = 0;
  const tools = captureTools((server) => registerCloudFrontTools(server, api, () => 'ref-' + ++n), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const xml = (body: string) => ({ raw: '<?xml version="1.0"?>' + body, headers: { 'content-type': 'text/xml' } });
const INVALIDATION = '<Invalidation><Id>I2J0I21PCUYOIK</Id><Status>InProgress</Status><CreateTime>2026-12-24T12:00:00Z</CreateTime></Invalidation>';

describe('CloudFront server', () => {
  it('declares risks', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.cfront_invalidate_all, 'destructive');
    assert.equal(TOOL_RISKS.cfront_invalidate, 'write');
  });

  it('signs for us-east-1/cloudfront, and the signature checks out', async () => {
    const { fake, call } = await setup([xml('<DistributionList><IsTruncated>false</IsTruncated><Items><DistributionSummary><Id>E1ABC</Id>' +
      '<DomainName>d111.cloudfront.net</DomainName><Status>Deployed</Status><Enabled>true</Enabled><Aliases><Quantity>1</Quantity>' +
      '<Items><CNAME>www.example.com</CNAME></Items></Aliases></DistributionSummary></Items></DistributionList>')]);
    const data = payload(await call('cfront_distributions', {}));
    assert.deepEqual(data.distributions[0].aliases, ['www.example.com']);
    assert.equal(data.distributions[0].enabled, true);
    const req = fake.requests[0]!;
    const auth = String(req.headers.authorization);
    assert.ok(auth.startsWith('AWS4-HMAC-SHA256 Credential=' + KEY_ID + '/20261224/us-east-1/cloudfront/aws4_request, SignedHeaders=host;x-amz-date, Signature='));
    // Recompute the signature from the request as the fake received it.
    const url = new URL('http://' + req.headers.host + req.path + '?' + req.query.toString());
    const amzDate = String(req.headers['x-amz-date']);
    const canonical = canonicalRequest('GET', url, { host: String(req.headers.host), 'x-amz-date': amzDate }, sha256Hex(''));
    const toSign = ['AWS4-HMAC-SHA256', amzDate, '20261224/us-east-1/cloudfront/aws4_request', sha256Hex(canonical.text)].join(NL);
    const expected = createHmac('sha256', signingKey(SECRET, '20261224', 'us-east-1', 'cloudfront')).update(toSign).digest('hex');
    assert.equal(auth.split('Signature=')[1], expected);
  });

  it('invalidates listed paths with a unique caller reference each time', async () => {
    const { fake, call } = await setup([{ status: 201, ...xml(INVALIDATION) }, { status: 201, ...xml(INVALIDATION) }]);
    const data = payload(await call('cfront_invalidate', { distribution_id: 'E1ABC', paths: ['/index.html', '/assets/*', '/index.html'] }));
    assert.equal(data.invalidation.status, 'InProgress');
    assert.equal(data.paths, 2);
    await call('cfront_invalidate_all', { distribution_id: 'E1ABC' });
    assert.equal(fake.requests[0]!.path, '/2020-05-31/distribution/E1ABC/invalidation');
    assert.equal(fake.requests[0]!.body, invalidationBatch(['/index.html', '/assets/*'], 'ref-1'));
    assert.ok(fake.requests[1]!.body.includes('<Path>/*</Path>') && fake.requests[1]!.body.includes('ref-2'));
    assert.equal(fake.requests[0]!.headers['content-type'], 'application/xml');
  });

  it('refuses a bare /*, 31 paths and bad paths before sending', async () => {
    const { fake, call } = await setup();
    assert.match(errorText(await call('cfront_invalidate', { distribution_id: 'E1ABC', paths: ['/a', '/*'] })), /cfront_invalidate_all/);
    const many = Array.from({ length: 31 }, (_, i) => '/p' + i);
    assert.equal((await call('cfront_invalidate', { distribution_id: 'E1ABC', paths: many })).isError, true);
    for (const p of ['a.html', '/a b', '/*/x', '']) assert.equal(isInvalidationPath(p), false, p);
    assert.equal((await call('cfront_invalidate_all', { distribution_id: 'e1/../x' })).isError, true);
    assert.equal(fake.requests.length, 0);
  });

  it('escapes paths in the XML body', () => {
    assert.ok(invalidationBatch(['/a&b<c>'], 'r').includes('<Path>/a&amp;b&lt;c&gt;</Path>'));
  });

  it('relays only the AWS error code, and refuses redirects', async () => {
    const { call } = await setup([
      { status: 403, raw: '<ErrorResponse><Error><Code>AccessDenied</Code><Message>User arn:aws:iam::123456789012:user/x is not authorized</Message></Error></ErrorResponse>' },
      { status: 301, raw: '', headers: { Location: 'https://evil.example' } },
    ]);
    const text = errorText(await call('cfront_distributions', {}));
    assert.match(text, /AccessDenied/);
    assert.ok(!text.includes('123456789012'));
    assert.match(errorText(await call('cfront_distributions', {})), /not followed/);
  });

  it('never puts a credential in a result', () => {
    assert.ok(seen.length > 4);
    for (const text of seen) assert.ok(!text.includes(SECRET) && !text.includes(KEY_ID));
  });
});
