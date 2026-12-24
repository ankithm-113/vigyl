import * as assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { TOKEN_LIFETIME_SECONDS, TOOL_RISKS, createAppStoreApi, loadAscKey, registerAppStoreTools, signAscJwt } from './index';

const NL = String.fromCharCode(10);
const BACKSLASH = String.fromCharCode(92);
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const ENV = { ASC_KEY_ID: 'AB12CD34EF', ASC_ISSUER_ID: '57246542-96fe-1a63-e053-0824d011072a', ASC_PRIVATE_KEY: PEM, ASC_APP_ID: '1234567890' };
const NOW = Date.UTC(2026, 11, 24, 10, 0, 0);
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = ENV) {
  const fake = await startFake('/v1', replies);
  servers.push(fake);
  const api = createAppStoreApi(env, { baseUrl: fake.baseUrl, now: () => NOW });
  const tools = captureTools((server) => registerAppStoreTools(server, api), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('App Store Connect JWT', () => {
  it('is ES256 with a raw r||s signature that verifies with the public key', () => {
    const loaded = loadAscKey(ENV);
    assert.equal(loaded.error, '');
    const jwt = signAscJwt(loaded.key!, NOW);
    const [h, c, s] = jwt.split('.');
    assert.deepEqual(decode(h!), { alg: 'ES256', kid: 'AB12CD34EF', typ: 'JWT' });
    const claims = decode(c!);
    assert.equal(claims.aud, 'appstoreconnect-v1');
    assert.equal(claims.iss, ENV.ASC_ISSUER_ID);
    assert.equal((claims.exp as number) - (claims.iat as number), TOKEN_LIFETIME_SECONDS);
    assert.ok(TOKEN_LIFETIME_SECONDS <= 1200);
    const signature = Buffer.from(s!, 'base64url');
    assert.equal(signature.length, 64);
    assert.ok(verify('sha256', Buffer.from(h + '.' + c), { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature));
  });

  it('accepts a one-line key with literal backslash-n pairs and refuses wrong keys, naming variables only', () => {
    assert.equal(loadAscKey({ ...ENV, ASC_PRIVATE_KEY: PEM.trim().split(NL).join(BACKSLASH + 'n') }).error, '');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    assert.match(loadAscKey({ ...ENV, ASC_PRIVATE_KEY: rsa }).error, /EC P-256/);
    assert.match(loadAscKey({ ...ENV, ASC_PRIVATE_KEY: 'garbage' }).error, /^ASC_PRIVATE_KEY is not a PEM/);
    assert.match(loadAscKey({ ...ENV, ASC_KEY_ID: 'short' }).error, /ASC_KEY_ID/);
    assert.match(loadAscKey({ ...ENV, ASC_ISSUER_ID: 'x' }).error, /ASC_ISSUER_ID/);
    assert.match(loadAscKey({ ASC_KEY_ID: ENV.ASC_KEY_ID, ASC_ISSUER_ID: ENV.ASC_ISSUER_ID }).error, /ASC_PRIVATE_KEY or ASC_PRIVATE_KEY_FILE/);
    assert.equal(loadAscKey({ ASC_KEY_ID: ENV.ASC_KEY_ID, ASC_ISSUER_ID: ENV.ASC_ISSUER_ID, ASC_PRIVATE_KEY_FILE: '/k.p8' }, () => PEM).error, '');
  });
});

describe('App Store Connect server', () => {
  it('uses the fixed host and declares risks', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.asc_pause_phased_release, 'write');
    const rec = urlRecorder();
    await createAppStoreApi(ENV, { fetcher: rec.fetcher }).call('GET', '/builds');
    assert.equal(rec.urls[0], 'https://api.appstoreconnect.apple.com/v1/builds');
  });

  it('names missing settings and sends nothing', async () => {
    const { fake, call } = await setup([], { ...ENV, ASC_APP_ID: '' });
    assert.equal(errorText(await call('asc_builds', {})), 'ASC_APP_ID is not set.');
    assert.equal(fake.requests.length, 0);
  });

  it('lists builds with a bearer JWT', async () => {
    const { fake, call } = await setup([{ body: { data: [{ id: 'b1', attributes: { version: '42', uploadedDate: '2026-12-20T00:00:00Z', processingState: 'VALID', expired: false } }] } }]);
    const builds = payload(await call('asc_builds', { limit: 5 }));
    assert.equal(builds[0].processing_state, 'VALID');
    const req = fake.requests[0]!;
    assert.equal(req.query.get('filter[app]'), '1234567890');
    const jwt = String(req.headers.authorization).slice('Bearer '.length);
    assert.equal(decode(jwt.split('.')[0]!).alg, 'ES256');
  });

  it('flags a rejected version and says crash rate is not available', async () => {
    const { fake, call } = await setup([{ body: { data: [
      { id: 'v2', attributes: { versionString: '2.1', appStoreState: 'REJECTED', platform: 'IOS' } },
      { id: 'v1', attributes: { versionString: '2.0', appStoreState: 'READY_FOR_SALE', platform: 'IOS' } },
    ] } }]);
    const res = payload(await call('asc_review_state', {}));
    assert.equal(fake.requests[0]!.path, '/v1/apps/1234567890/appStoreVersions');
    assert.equal(res.versions[0].needs_attention, true);
    assert.equal(res.versions[1].needs_attention, false);
    assert.match(res.crash_rate, /not available/);
  });

  it('reads and pauses a phased release', async () => {
    const phased = { id: 'pr-1', attributes: { phasedReleaseState: 'ACTIVE', currentDayNumber: 3, totalPauseDuration: 0 } };
    const { fake, call } = await setup([{ body: { data: phased } }, { body: { data: { ...phased, attributes: { ...phased.attributes, phasedReleaseState: 'PAUSED' } } } }]);
    assert.equal(payload(await call('asc_phased_release', { version_id: 'v2' })).phased_release.current_day, 3);
    assert.equal(payload(await call('asc_pause_phased_release', { phased_release_id: 'pr-1' })).state, 'PAUSED');
    assert.equal(fake.requests[1]!.method, 'PATCH');
    assert.equal(fake.requests[1]!.path, '/v1/appStoreVersionPhasedReleases/pr-1');
    assert.deepEqual(JSON.parse(fake.requests[1]!.body), {
      data: { type: 'appStoreVersionPhasedReleases', id: 'pr-1', attributes: { phasedReleaseState: 'PAUSED' } },
    });
  });

  it('validates ids before sending', async () => {
    const { fake, call } = await setup();
    for (const id of ['', '../apps', 'a/b', 'x'.repeat(65)]) {
      assert.equal((await call('asc_pause_phased_release', { phased_release_id: id })).isError, true, id);
      assert.equal((await call('asc_phased_release', { version_id: id })).isError, true, id);
    }
    assert.equal((await call('asc_builds', { limit: 51 })).isError, true);
    assert.equal(fake.requests.length, 0);
  });

  it('never puts the key or a token in a result', () => {
    assert.ok(seen.length > 5);
    const keyBody = PEM.split(NL)[1]!;
    for (const text of seen) assert.ok(!text.includes(keyBody) && !text.includes('eyJ'));
  });
});
