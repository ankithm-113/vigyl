import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';

import { captureTools, checkRisks, errorText, fakeSecret, payload, startFake } from '../shared/fake-http.helper.test';
import { fakeAwsCredentials, startAwsFake } from '../shared/aws-fake.helper.test';
import { ServiceError } from '../shared/http-json';
import { TOOL_RISKS, createCostDeps, rankIncreases, registerCostTools, utcDay, type CostDeps } from './index';

const NOW = Date.UTC(2026, 11, 20, 15, 0, 0);
const now = (): number => NOW;

function ceGroup(service: string, value: string) {
  return { Keys: [service], Metrics: { UnblendedCost: { Amount: value, Unit: 'USD' } } };
}

function serviceAccountJson(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return JSON.stringify({
    type: 'service_account',
    client_email: 'cost-reader@demo-project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
}

describe('cost server', () => {
  it('tags every tool read', () => {
    const tools = captureTools((server) => registerCostTools(server, createCostDeps({}, { now })));
    checkRisks(tools, TOOL_RISKS);
    for (const risk of Object.values(TOOL_RISKS)) assert.equal(risk, 'read');
    assert.ok(tools.get('cost_aws_by_service')!.config.description.includes('$0.01 per request'));
  });

  it('cost_aws_by_service: signed Cost Explorer call, follows pages, sums by service', async () => {
    let page = 0;
    const fake = await startAwsFake(() => {
      page += 1;
      return page === 1
        ? { json: { ResultsByTime: [{ Groups: [ceGroup('Amazon EC2', '10.5'), ceGroup('Amazon S3', '1')] }], NextPageToken: 'p2' } }
        : { json: { ResultsByTime: [{ Groups: [ceGroup('Amazon EC2', '4.5'), ceGroup('AWS Lambda', '2.25')], Estimated: true }] } };
    });
    try {
      const deps = createCostDeps({}, { now, awsCredentials: async () => fakeAwsCredentials(), endpoints: { ce: fake.url } });
      const tools = captureTools((server) => registerCostTools(server, deps));
      const data = payload(await tools.get('cost_aws_by_service')!.call({ days: 30 }));
      assert.deepEqual(data.window, { start: '2026-11-20', end: '2026-12-20', days: 30 });
      assert.equal(data.total, 18.25);
      assert.deepEqual(data.services, [
        { service: 'Amazon EC2', cost: 15 }, { service: 'AWS Lambda', cost: 2.25 }, { service: 'Amazon S3', cost: 1 },
      ]);
      assert.equal(data.estimated, true);
      assert.equal(fake.seen.length, 2);
      assert.equal(fake.seen[0]!.target, 'AWSInsightsIndexService.GetCostAndUsage');
      assert.deepEqual((fake.seen[0]!.json as { TimePeriod: unknown }).TimePeriod, { Start: '2026-11-20', End: '2026-12-20' });
      assert.equal((fake.seen[1]!.json as { NextPageToken: string }).NextPageToken, 'p2');
      assert.match(String(fake.seen[0]!.headers.authorization), new RegExp('/us-east-1/ce/aws4_request'));
    } finally {
      await fake.close();
    }
  });

  it('cost_aws_daily: one row per day with its top five services', async () => {
    const groups = ['A', 'B', 'C', 'D', 'E', 'F'].map((s, i) => ceGroup(s, String(i + 1)));
    const fake = await startAwsFake(() => ({ json: { ResultsByTime: [{ TimePeriod: { Start: '2026-12-19' }, Groups: groups }] } }));
    try {
      const deps = createCostDeps({}, { now, awsCredentials: async () => fakeAwsCredentials(), endpoints: { ce: fake.url } });
      const data = payload(await captureTools((s) => registerCostTools(s, deps)).get('cost_aws_daily')!.call({ days: 1 }));
      assert.equal(data.days[0].day, '2026-12-19');
      assert.equal(data.days[0].total, 21);
      assert.deepEqual(data.days[0].top.map((t: { service: string }) => t.service), ['F', 'E', 'D', 'C', 'B']);
      assert.equal((fake.seen[0]!.json as { Granularity: string }).Granularity, 'DAILY');
    } finally {
      await fake.close();
    }
  });

  it('refuses more than 90 days without calling AWS', async () => {
    const deps = createCostDeps({}, { now, awsCredentials: async () => { throw new Error('called'); } });
    const tools = captureTools((s) => registerCostTools(s, deps));
    assert.match(errorText(await tools.get('cost_aws_by_service')!.call({ days: 91 })), /1 to 90/);
  });

  it('cost_gcp without a billing export says how to set it up', async () => {
    const tools = captureTools((s) => registerCostTools(s, createCostDeps({}, { now })));
    const text = errorText(await tools.get('cost_gcp')!.call({}));
    assert.match(text, /GCP_BILLING_DATASET and GCP_BILLING_TABLE/);
    assert.match(text, /Billing export/);
  });

  it('cost_gcp rejects a table name that could change the query', async () => {
    const env = { GCP_PROJECT: 'demo-project', GCP_BILLING_DATASET: 'billing', GCP_BILLING_TABLE: 'x` WHERE 1=1 --' };
    const text = errorText(await captureTools((s) => registerCostTools(s, createCostDeps(env, { now }))).get('cost_gcp')!.call({}));
    assert.match(text, /GCP_BILLING_TABLE must be letters/);
  });

  it('cost_gcp runs a parameterised query with a bytes-billed cap', async () => {
    const token = fakeSecret('gcp-token');
    const tokens = await startFake('', [{ body: { access_token: token, expires_in: 3600, token_type: 'Bearer' } }]);
    const bq = await startFake('', [{
      body: { jobComplete: true, rows: [{ f: [{ v: 'Compute Engine' }, { v: '12.345' }, { v: 'EUR' }] }, { f: [{ v: 'BigQuery' }, { v: '1' }, { v: 'EUR' }] }] },
    }]);
    try {
      const env = {
        GCP_PROJECT: 'demo-project', GCP_BILLING_DATASET: 'billing_export', GCP_BILLING_TABLE: 'gcp_billing_export_v1_ABC',
        GCP_SERVICE_ACCOUNT_JSON: serviceAccountJson(), GCP_BILLING_MAX_BYTES: '50000000',
      };
      const deps = createCostDeps(env, { now, endpoints: { gcpToken: tokens.baseUrl + '/token', bigquery: bq.baseUrl } });
      const data = payload(await captureTools((s) => registerCostTools(s, deps)).get('cost_gcp')!.call({ days: 10 }));
      assert.equal(data.currency, 'EUR');
      assert.deepEqual(data.services[0], { service: 'Compute Engine', cost: 12.35 });
      const req = bq.requests[0]!;
      assert.equal(req.path, '/bigquery/v2/projects/demo-project/queries');
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      const body = JSON.parse(req.body) as { query: string; maximumBytesBilled: string; queryParameters: Array<{ name: string; parameterValue: { value: string } }> };
      assert.equal(body.maximumBytesBilled, '50000000');
      assert.ok(body.query.includes('`demo-project.billing_export.gcp_billing_export_v1_ABC`'));
      assert.ok(body.query.includes('@start_days') && !body.query.includes(' 10 '));
      assert.deepEqual(body.queryParameters.map((p) => [p.name, p.parameterValue.value]), [['start_days', '10'], ['end_days', '0']]);
    } finally {
      await tokens.close();
      await bq.close();
    }
  });

  it('cost_azure queries Cost Management at subscription scope and reads columns by name', async () => {
    const sub = '11111111-2222-3333-4444-555555555555';
    const login = await startFake('', [{ body: { access_token: fakeSecret('az'), expires_in: '3600', token_type: 'Bearer' } }]);
    const mgmt = await startFake('', [{
      body: { properties: { columns: [{ name: 'Cost' }, { name: 'ServiceName' }, { name: 'Currency' }], rows: [[7.5, 'Storage', 'USD'], [20, 'Virtual Machines', 'USD']] } },
    }]);
    try {
      const env = {
        AZURE_TENANT_ID: '66666666-7777-8888-9999-000000000000', AZURE_CLIENT_ID: '12345678-1234-1234-1234-123456789012',
        AZURE_CLIENT_SECRET: fakeSecret('azsecret'), AZURE_SUBSCRIPTION_ID: sub,
      };
      const deps = createCostDeps(env, { now, endpoints: { azureLogin: login.baseUrl, azureManagement: mgmt.baseUrl } });
      const data = payload(await captureTools((s) => registerCostTools(s, deps)).get('cost_azure')!.call({ days: 7 }));
      assert.deepEqual(data.services, [{ service: 'Virtual Machines', cost: 20 }, { service: 'Storage', cost: 7.5 }]);
      const req = mgmt.requests[0]!;
      assert.equal(req.method, 'POST');
      assert.equal(req.path, '/subscriptions/' + sub + '/providers/Microsoft.CostManagement/query');
      const body = JSON.parse(req.body) as { timePeriod: { from: string; to: string } };
      assert.deepEqual(body.timePeriod, { from: '2026-12-13T00:00:00Z', to: '2026-12-19T23:59:59Z' });
    } finally {
      await login.close();
      await mgmt.close();
    }
  });

  it('rankIncreases ranks rises and drops falls', () => {
    const rows = rankIncreases('aws', [{ service: 'EC2', cost: 100 }, { service: 'S3', cost: 10 }], [
      { service: 'EC2', cost: 150 }, { service: 'S3', cost: 5 }, { service: 'NAT Gateway', cost: 80 },
    ]);
    assert.deepEqual(rows.map((r) => [r.service, r.change, r.changePercent]), [['NAT Gateway', 80, null], ['EC2', 50, 50]]);
  });

  it('cost_why_spike compares two 7-day windows across providers and reports a failing one', async () => {
    const calls: string[] = [];
    const deps: CostDeps = {
      configured: { aws: true, gcp: true, azure: false },
      now,
      async aws(start) {
        calls.push('aws ' + start);
        return start === '2026-12-06'
          ? { currency: 'USD', services: [{ service: 'EC2', cost: 70 }] }
          : { currency: 'USD', services: [{ service: 'EC2', cost: 140 }, { service: 'NAT Gateway', cost: 30 }] };
      },
      async awsDaily() { return []; },
      async gcp() { throw new ServiceError('GCP cost needs a BigQuery billing export.'); },
      async azure() { throw new Error('not configured, must not be called'); },
    };
    const data = payload(await captureTools((s) => registerCostTools(s, deps)).get('cost_why_spike')!.call({}));
    assert.deepEqual(data.windows.recent, { start: utcDay(NOW, -7), end: '2026-12-20' });
    assert.deepEqual(data.windows.previous, { start: '2026-12-06', end: '2026-12-13' });
    assert.deepEqual(data.increases.map((r: { service: string; change: number }) => [r.service, r.change]), [['EC2', 70], ['NAT Gateway', 30]]);
    assert.equal(data.providers[0].change, 100);
    assert.match(data.providers[1].error, /billing export/);
    assert.equal(calls.length, 2);
  });
});
