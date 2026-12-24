import * as assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake, urlRecorder } from '../shared/fake-http.helper.test';
import type { FakeRoute, FakeServer } from '../shared/fake-http.helper.test';
import { FENCE_CLOSE } from '../shared/untrusted';
import { MAX_NRQL_LENGTH, MAX_ROWS, TOOL_RISKS, createNewRelicApi, isNrql, registerNewRelicTools } from './index';

const KEY = fakeSecret('newrelic');
const ENV = { NEW_RELIC_API_KEY: KEY, NEW_RELIC_ACCOUNT_ID: '1234567' };
const NOW = Date.parse('2026-12-24T12:00:00Z');
const NL = String.fromCharCode(10);
const seen: string[] = [];
const servers: FakeServer[] = [];
after(async () => { for (const s of servers) await s.close(); });

async function setup(replies: FakeRoute[] = [], env: Record<string, string> = ENV, timeoutMs?: number) {
  const fake = await startFake('', replies);
  servers.push(fake);
  const api = createNewRelicApi(env, { baseUrl: fake.baseUrl, timeoutMs });
  const tools = captureTools((server) => registerNewRelicTools(server, api, env, () => NOW), seen);
  return { fake, tools, call: (name: string, args: unknown) => tools.get(name)!.call(args) };
}

describe('New Relic server', () => {
  it('picks the NerdGraph host by region and refuses any other region', async () => {
    for (const [region, url] of [[undefined, 'https://api.newrelic.com/graphql'], ['us', 'https://api.newrelic.com/graphql'],
      ['EU', 'https://api.eu.newrelic.com/graphql']] as const) {
      const rec = urlRecorder();
      await createNewRelicApi({ ...ENV, NEW_RELIC_REGION: region }, { fetcher: rec.fetcher })('POST', '/graphql', { body: {} });
      assert.equal(rec.urls[0], url, String(region));
    }
    for (const region of ['gov', 'eu.evil.example', 'https://api.newrelic.com']) {
      assert.throws(() => createNewRelicApi({ ...ENV, NEW_RELIC_REGION: region }), /NEW_RELIC_REGION must be us or eu/);
    }
  });

  it('has only read tools', async () => {
    const { tools } = await setup();
    checkRisks(tools, TOOL_RISKS);
    assert.ok(Object.values(TOOL_RISKS).every((r) => r === 'read'));
  });

  it('sends the key as API-Key and NRQL as a variable, capping rows', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({ count: i }));
    const { fake, call } = await setup([{ body: { data: { actor: { account: { nrql: { results: rows } } } } } }]);
    const data = payload(await call('nr_nrql', { query: "SELECT count(*) FROM Transaction WHERE appName = 'api' FACET name" }));
    const req = fake.requests[0]!;
    assert.equal(req.method, 'POST');
    assert.equal(req.path, '/graphql');
    assert.ok(req.headers['api-key'] === KEY, 'API-Key header missing');
    assert.equal(req.headers.authorization, undefined);
    const body = JSON.parse(req.body);
    assert.equal(body.variables.accountId, 1234567);
    assert.equal(body.variables.nrql, "SELECT count(*) FROM Transaction WHERE appName = 'api' FACET name");
    assert.ok(!body.query.includes('Transaction'), 'NRQL must not be spliced into the GraphQL text');
    assert.equal(data.rowCount, 150);
    assert.equal(data.rowsShown, MAX_ROWS);
    assert.equal(data.rows.length, MAX_ROWS);
  });

  it('limits NRQL length and shape before any request', async () => {
    const { fake, call } = await setup();
    const bad = ['', 'DELETE FROM Transaction', 'mutation { x }', 'SELECT ' + 'a'.repeat(MAX_NRQL_LENGTH), 'SELECT 1' + NL + 'FROM x', 'SELECTcount(*)'];
    for (const query of bad) assert.equal((await call('nr_nrql', { query })).isError, true, query.slice(0, 30));
    assert.match(errorText(await call('nr_nrql', { query: 'x' })), /starting with SELECT, FROM or SHOW/);
    assert.equal(fake.requests.length, 0);
    assert.ok(isNrql('  from Log select count(*)') && isNrql('SHOW EVENT TYPES') && !isNrql('SELEC x'));
  });

  it('names a missing key or account, and refuses a non-numeric account', async () => {
    const a = await setup([], { NEW_RELIC_ACCOUNT_ID: '1' });
    assert.equal(errorText(await a.call('nr_nrql', { query: 'SELECT 1' })), 'NEW_RELIC_API_KEY is not set.');
    const b = await setup([], { NEW_RELIC_API_KEY: KEY });
    assert.equal(errorText(await b.call('nr_alert_incidents', {})), 'NEW_RELIC_ACCOUNT_ID is not set.');
    const c = await setup([], { NEW_RELIC_API_KEY: KEY, NEW_RELIC_ACCOUNT_ID: '12) { x' });
    assert.match(errorText(await c.call('nr_alert_incidents', {})), /not a number/);
    assert.equal(a.fake.requests.length + b.fake.requests.length + c.fake.requests.length, 0);
  });

  it('lists open alert issues over the last 7 days', async () => {
    const issues = [{ issueId: 'i-1', title: ['High error rate ' + FENCE_CLOSE], priority: 'CRITICAL', state: 'ACTIVATED', activatedAt: NOW - 60_000,
      createdAt: NOW - 120_000, conditionName: ['Errors > 5%'], policyName: ['API'], entityNames: ['api-prod'], totalIncidents: 2 }];
    const { fake, call } = await setup([{ body: { data: { actor: { account: { aiIssues: { issues: { issues } } } } } } }]);
    const result = await call('nr_alert_incidents', { limit: 5 });
    assert.equal(result.content[0]!.text.split(FENCE_CLOSE).length, 2);
    const data = payload(result);
    const body = JSON.parse(fake.requests[0]!.body);
    assert.deepEqual(body.variables.timeWindow, { startTime: NOW - 7 * 24 * 3600_000, endTime: NOW });
    assert.match(body.query, /states: \[ACTIVATED, CREATED\]/);
    assert.equal(data[0].id, 'i-1');
    assert.equal(data[0].activated, new Date(NOW - 60_000).toISOString());
    assert.deepEqual(data[0].entities, ['api-prod']);
  });

  it('relays GraphQL errors fenced and refuses redirects, 401 and timeouts', async () => {
    const { call } = await setup([
      { body: { data: null, errors: [{ message: 'NRQL Syntax Error: ' + KEY }] } },
      { status: 308, raw: '', headers: { Location: 'https://evil.example' } },
      { status: 401, body: {} },
      'hang',
    ], ENV, 100);
    const text = errorText(await call('nr_nrql', { query: 'SELECT x FROM y' }));
    assert.match(text, /rejected the query/);
    assert.ok(text.includes('NRQL Syntax Error'));
    assert.ok(text.includes('[redacted]'));
    assert.match(errorText(await call('nr_nrql', { query: 'SELECT 1' })), /not followed/);
    assert.match(errorText(await call('nr_nrql', { query: 'SELECT 1' })), /HTTP 401.*NEW_RELIC_API_KEY/);
    assert.match(errorText(await call('nr_nrql', { query: 'SELECT 1' })), /did not answer/);
  });

  it('never puts the key in any result', () => {
    assert.ok(seen.length > 10);
    for (const text of seen) assert.ok(!text.includes(KEY));
  });
});
