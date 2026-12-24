import * as assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, payload, startFake } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { SCOPES, TOOL_RISKS, createPlayApi, isPackageName, isTrackName, loadPlayAccount, registerPlayTools, signPlayJwt } from './index';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const KEY_JSON = JSON.stringify({ type: 'service_account', client_email: 'vigyl@demo-project.iam.gserviceaccount.com', private_key: PEM, private_key_id: 'abc123' });
const ENV = { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: KEY_JSON, PLAY_PACKAGE_NAME: 'com.example.app' };
const ACCESS = ['ya29', 'fake', String(process.pid), 'z'.repeat(10)].join('-');
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = ENV) {
  const token = await startFake('/token', [{ body: { access_token: ACCESS, expires_in: 3600, token_type: 'Bearer' } }]);
  const fake = await startFake('', replies);
  servers.push(token, fake);
  const api = createPlayApi(env, {
    now: () => NOW,
    endpoints: { token: token.baseUrl, publisher: fake.baseUrl + '/androidpublisher/v3', reporting: fake.baseUrl + '/v1beta1' },
  });
  const tools = captureTools((server) => registerPlayTools(server, api, () => NOW), seen);
  return { token, fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

const APP = '/androidpublisher/v3/applications/com.example.app';
const staged = { name: '42 (2.1)', versionCodes: ['42'], status: 'inProgress', userFraction: 0.1 };
const done = { name: '41 (2.0)', versionCodes: ['41'], status: 'completed' };

describe('Google Play sign-in', () => {
  it('signs an RS256 JWT for both scopes that verifies with the public key', () => {
    const loaded = loadPlayAccount(ENV);
    assert.equal(loaded.error, '');
    const jwt = signPlayJwt(loaded.account!, NOW);
    const [h, c, s] = jwt.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(h!, 'base64url').toString()), { alg: 'RS256', typ: 'JWT', kid: 'abc123' });
    const claims = JSON.parse(Buffer.from(c!, 'base64url').toString());
    assert.equal(claims.scope, SCOPES);
    assert.equal(claims.aud, 'https://oauth2.googleapis.com/token');
    assert.ok(verify('RSA-SHA256', Buffer.from(h + '.' + c), publicKey, Buffer.from(s!, 'base64url')));
  });

  it('refuses keys that are not service-account RSA keys, naming the variable only', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    assert.match(loadPlayAccount({ GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify({ type: 'service_account', client_email: 'a@b', private_key: ec }) }).error, /^GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is not/);
    assert.match(loadPlayAccount({}).error, /is not set/);
    assert.equal(loadPlayAccount({ GOOGLE_PLAY_SERVICE_ACCOUNT_FILE: '/k.json' }, () => KEY_JSON).error, '');
  });

  it('validates package and track names', () => {
    for (const ok of ['com.example.app', 'io.vigyl.demo_2']) assert.ok(isPackageName(ok), ok);
    for (const bad of ['app', 'com..x', 'com.1x', 'com.x/../y', '']) assert.ok(!isPackageName(bad), bad);
    for (const ok of ['production', 'beta', 'wear:production', 'closed-qa']) assert.ok(isTrackName(ok), ok);
    for (const bad of ['', '../x', 'a b', 'x/y']) assert.ok(!isTrackName(bad), bad);
  });
});

describe('Google Play server', () => {
  it('declares risks', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.equal(TOOL_RISKS.play_halt_rollout, 'destructive');
    assert.equal(TOOL_RISKS.play_update_rollout, 'write');
  });

  it('names missing settings and sends nothing', async () => {
    const { token, fake, call } = await setup([], { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: KEY_JSON });
    assert.equal(errorText(await call('play_tracks', {})), 'PLAY_PACKAGE_NAME is not set.');
    assert.equal(token.requests.length + fake.requests.length, 0);
  });

  it('lists tracks inside an edit and deletes the edit', async () => {
    const { token, fake, call } = await setup([
      { body: { id: 'e1' } },
      { body: { tracks: [{ track: 'production', releases: [staged, done] }] } },
      { status: 204, raw: '' },
    ]);
    const data = payload(await call('play_tracks', {}));
    assert.equal(data.tracks[0].releases[0].rollout_percent, 10);
    assert.equal(data.tracks[0].releases[1].rollout_percent, 100);
    assert.deepEqual(fake.requests.map((r) => [r.method, r.path]), [
      ['POST', APP + '/edits'], ['GET', APP + '/edits/e1/tracks'], ['DELETE', APP + '/edits/e1'],
    ]);
    assert.equal(fake.requests[0]!.headers.authorization, 'Bearer ' + ACCESS);
    assert.equal(new URLSearchParams(token.requests[0]!.body).get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  });

  it('summarises reviews without names or texts', async () => {
    const review = (stars: number) => ({ reviewId: 'r' + stars, authorName: 'Pat Doe', comments: [{ userComment: { starRating: stars, text: 'words' } }] });
    const { call } = await setup([{ body: { reviews: [review(5), review(4), review(1)] } }]);
    const result = await call('play_reviews_summary', {});
    const data = payload(result);
    assert.equal(data.reviews, 3);
    assert.equal(data.average_stars, 3.33);
    assert.equal(data.stars['1'], 1);
    assert.ok(!JSON.stringify(result).includes('Pat Doe') && !JSON.stringify(result).includes('words'));
  });

  it('reads the crash rate, and says when it is not available', async () => {
    const { fake, call } = await setup([
      { body: { rows: [{ startTime: { year: 2026, month: 12, day: 22 }, metrics: [{ metric: 'crashRate', decimalValue: { value: '0.0123' } }, { metric: 'distinctUsers', decimalValue: { value: '5000' } }] }] } },
      { status: 403, body: { error: { message: 'denied' } } },
    ]);
    const data = payload(await call('play_crash_rate', { days: 3 }));
    assert.equal(data.days[0].date, '2026-12-22');
    assert.equal(data.days[0].crash_rate, 0.0123);
    assert.equal(fake.requests[0]!.path, '/v1beta1/apps/com.example.app/crashRateMetricSet:query');
    const body = JSON.parse(fake.requests[0]!.body);
    assert.equal(body.timelineSpec.aggregationPeriod, 'DAILY');
    assert.deepEqual(body.timelineSpec.endTime, { year: 2026, month: 12, day: 23, timeZone: { id: 'America/Los_Angeles' } });
    const missing = payload(await call('play_crash_rate', {}));
    assert.equal(missing.available, false);
    assert.match(missing.reason, /not available/);
  });

  it('changes the rollout percent and commits', async () => {
    const { fake, call } = await setup([
      { body: { id: 'e2' } },
      { body: { track: 'production', releases: [staged, done] } },
      (req) => ({ body: JSON.parse(req.body) }),
      { body: { id: 'e2' } },
    ]);
    const data = payload(await call('play_update_rollout', { percent: 50 }));
    assert.equal(data.before.rollout_percent, 10);
    assert.equal(data.after.rollout_percent, 50);
    const put = fake.requests[2]!;
    assert.equal(put.method, 'PUT');
    assert.equal(put.path, APP + '/edits/e2/tracks/production');
    assert.deepEqual(JSON.parse(put.body).releases[0], { ...staged, userFraction: 0.5 });
    assert.equal(fake.requests[3]!.path, APP + '/edits/e2:commit');
    assert.equal(fake.requests.length, 4);
  });

  it('completes at 100 percent and halts a rollout', async () => {
    const { fake, call } = await setup([
      { body: { id: 'e3' } }, { body: { releases: [staged] } }, (req) => ({ body: JSON.parse(req.body) }), { body: {} },
      { body: { id: 'e4' } }, { body: { releases: [staged] } }, (req) => ({ body: JSON.parse(req.body) }), { body: {} },
    ]);
    assert.equal(payload(await call('play_update_rollout', { percent: 100 })).after.status, 'completed');
    assert.equal(JSON.parse(fake.requests[2]!.body).releases[0].userFraction, undefined);
    assert.equal(payload(await call('play_halt_rollout', {})).after.status, 'halted');
    assert.equal(JSON.parse(fake.requests[6]!.body).releases[0].status, 'halted');
  });

  it('deletes the edit when there is no staged rollout', async () => {
    const { fake, call } = await setup([{ body: { id: 'e5' } }, { body: { releases: [done] } }, { status: 204, raw: '' }]);
    assert.match(errorText(await call('play_halt_rollout', { track: 'beta' })), /no staged rollout/);
    assert.deepEqual(fake.requests.map((r) => r.method), ['POST', 'GET', 'DELETE']);
  });

  it('validates before sending', async () => {
    const { token, fake, call } = await setup();
    for (const percent of [0, 101, 150, -1]) assert.equal((await call('play_update_rollout', { percent })).isError, true, String(percent));
    assert.equal((await call('play_halt_rollout', { track: '../edits' })).isError, true);
    assert.equal((await call('play_crash_rate', { days: 31 })).isError, true);
    assert.equal(token.requests.length + fake.requests.length, 0);
  });

  it('never puts the key or the access token in a result', () => {
    assert.ok(seen.length > 8);
    const keyLine = PEM.split(String.fromCharCode(10))[1]!;
    for (const text of seen) assert.ok(!text.includes(ACCESS) && !text.includes(keyLine));
  });
});
