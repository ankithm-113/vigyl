import * as assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOOL_RISKS, akamaiHost, createAkamaiApi, edgeGridAuth, edgeGridTimestamp, registerAkamaiTools } from './index';

const TAB = String.fromCharCode(9);
const CLIENT_TOKEN = fakeSecret('akclient');
const CLIENT_SECRET = fakeSecret('aksecret');
const ACCESS_TOKEN = fakeSecret('akaccess');
const ENV = { AKAMAI_HOST: 'akab-test.luna.akamaiapis.net', AKAMAI_CLIENT_TOKEN: CLIENT_TOKEN, AKAMAI_CLIENT_SECRET: CLIENT_SECRET, AKAMAI_ACCESS_TOKEN: ACCESS_TOKEN };
const NOW = Date.UTC(2026, 11, 24, 9, 30, 5);
const NONCE = 'b1f0c4d2-0000-4000-8000-000000000001';
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = ENV) {
  const fake = await startFake('', replies);
  servers.push(fake);
  const api = createAkamaiApi(env, { baseUrl: fake.baseUrl, now: () => NOW, nonce: () => NONCE });
  const tools = captureTools((server) => registerAkamaiTools(server, api), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

/** EdgeGrid computed again from the spec, separately from the server's code. */
function expectedAuth(method: string, scheme: string, host: string, pathQuery: string, body: string, ts: string, nonce: string, creds: { ct: string; cs: string; at: string }): string {
  const prefix = 'EG1-HMAC-SHA256 client_token=' + creds.ct + ';access_token=' + creds.at + ';timestamp=' + ts + ';nonce=' + nonce + ';';
  const hash = method === 'POST' && body ? createHash('sha256').update(body).digest('base64') : '';
  const key = createHmac('sha256', creds.cs).update(ts).digest('base64');
  const sig = createHmac('sha256', key).update([method, scheme, host, pathQuery, '', hash, prefix].join(TAB)).digest('base64');
  return prefix + 'signature=' + sig;
}

describe('Akamai EdgeGrid signing', () => {
  it('formats the timestamp as EdgeGrid wants', () => {
    assert.equal(edgeGridTimestamp(NOW), '20261224T09:30:05+0000');
  });

  it('matches the spec steps for a GET and a POST', () => {
    const creds = { clientToken: 'ct-sample', clientSecret: 'cs-sample', accessToken: 'at-sample' };
    const ts = edgeGridTimestamp(NOW);
    const get = edgeGridAuth({ method: 'GET', url: 'https://akab-x.luna.akamaiapis.net/papi/v1/properties?contractId=ctr_1&groupId=grp_2', body: '', credentials: creds, timestamp: ts, nonce: NONCE });
    assert.equal(get, expectedAuth('GET', 'https', 'akab-x.luna.akamaiapis.net', '/papi/v1/properties?contractId=ctr_1&groupId=grp_2', '', ts, NONCE, { ct: 'ct-sample', cs: 'cs-sample', at: 'at-sample' }));
    const body = JSON.stringify({ objects: ['https://www.example.com/a'] });
    const post = edgeGridAuth({ method: 'POST', url: 'https://akab-x.luna.akamaiapis.net/ccu/v3/invalidate/url/production', body, credentials: creds, timestamp: ts, nonce: NONCE });
    assert.equal(post, expectedAuth('POST', 'https', 'akab-x.luna.akamaiapis.net', '/ccu/v3/invalidate/url/production', body, ts, NONCE, { ct: 'ct-sample', cs: 'cs-sample', at: 'at-sample' }));
    // A known value for this fixed input, so a change to either implementation is caught.
    assert.equal(get.split('signature=')[1], KNOWN_GET_SIGNATURE);
  });

  it('checks AKAMAI_HOST', () => {
    assert.equal(akamaiHost('https://akab-x.luna.akamaiapis.net/').host, 'akab-x.luna.akamaiapis.net');
    for (const bad of ['evil.example.com', 'akamaiapis.net.evil.com', 'http://akab-x.luna.akamaiapis.net', 'akab x.akamaiapis.net', '']) {
      assert.notEqual(akamaiHost(bad).error, '', bad);
    }
  });
});

const KNOWN_GET_SIGNATURE = 'wReg/lZQjdm7mJmuMq2w2egYDelW2d1MuohJ3wTVhyA=';

describe('Akamai server', () => {
  it('declares risks', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.akamai_purge_url, 'write');
  });

  it('names a missing credential, refuses a bad host, and sends nothing', async () => {
    const { fake, call } = await setup([], { ...ENV, AKAMAI_ACCESS_TOKEN: '' });
    assert.equal(errorText(await call('akamai_groups', {})), 'AKAMAI_ACCESS_TOKEN is not set.');
    assert.equal(fake.requests.length, 0);
    const tools = captureTools((server) => registerAkamaiTools(server, createAkamaiApi({ ...ENV, AKAMAI_HOST: 'evil.example.com' })));
    assert.match(errorText(await tools.get('akamai_groups')!.call({})), /AKAMAI_HOST must be/);
  });

  it('signs each request it sends', async () => {
    const { fake, call } = await setup([
      { body: { properties: { items: [{ propertyId: 'prp_1', propertyName: 'www', latestVersion: 4, productionVersion: 3, stagingVersion: 4 }] } } },
    ]);
    const data = payload(await call('akamai_properties', { contract_id: 'ctr_C-1', group_id: 'grp_42' }));
    assert.equal(data[0].production_version, 3);
    const req = fake.requests[0]!;
    const host = req.headers.host!;
    const ts = edgeGridTimestamp(NOW);
    assert.equal(req.headers.authorization, expectedAuth('GET', 'http', host, '/papi/v1/properties?contractId=ctr_C-1&groupId=grp_42', '', ts, NONCE, { ct: CLIENT_TOKEN, cs: CLIENT_SECRET, at: ACCESS_TOKEN }));
  });

  it('purges URLs with a signed body hash', async () => {
    const { fake, call } = await setup([{ status: 201, body: { httpStatus: 201, purgeId: 'e535', supportId: 's1', estimatedSeconds: 5, detail: 'Request accepted' } }]);
    const urls = ['https://www.example.com/a.css', 'https://www.example.com/b.js?v=2'];
    const data = payload(await call('akamai_purge_url', { urls }));
    assert.equal(data.purge_id, 'e535');
    const req = fake.requests[0]!;
    assert.equal(req.path, '/ccu/v3/invalidate/url/production');
    assert.deepEqual(JSON.parse(req.body), { objects: urls });
    assert.equal(req.headers.authorization, expectedAuth('POST', 'http', req.headers.host!, '/ccu/v3/invalidate/url/production', req.body, edgeGridTimestamp(NOW), NONCE, { ct: CLIENT_TOKEN, cs: CLIENT_SECRET, at: ACCESS_TOKEN }));
  });

  it('validates before sending', async () => {
    const { fake, call } = await setup();
    const many = Array.from({ length: 31 }, (_, i) => 'https://www.example.com/' + i);
    assert.equal((await call('akamai_purge_url', { urls: many })).isError, true);
    assert.equal((await call('akamai_purge_url', { urls: [] })).isError, true);
    assert.equal((await call('akamai_purge_url', { urls: ['www.example.com/x'] })).isError, true);
    assert.equal((await call('akamai_purge_url', { urls: ['https://e.com/'], network: 'all' })).isError, true);
    assert.equal((await call('akamai_properties', { contract_id: '1', group_id: 'grp_1' })).isError, true);
    assert.equal(fake.requests.length, 0);
  });

  it('never puts a credential in a result', () => {
    assert.ok(seen.length > 5);
    for (const text of seen) for (const secret of [CLIENT_TOKEN, CLIENT_SECRET, ACCESS_TOKEN]) assert.ok(!text.includes(secret));
  });
});
