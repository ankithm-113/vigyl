import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FORMULA, ImpactConfigSchema, estimateFromHub, estimateImpact, formatImpact, seriesPoints, type ImpactHub, type Point } from './impact';
import type { McpTool, McpToolCall } from './mcp-guy';

const FROM = 1_766_000_000;
const STEP = 60;

function series(values: number[], start = FROM, step = STEP): Point[] {
  return values.map((v, i) => ({ t: start + i * step, v }));
}

describe('estimateImpact', () => {
  it('multiplies error rate by traffic by step, with high confidence when both series are complete', () => {
    const to = FROM + 9 * STEP;
    const estimate = estimateImpact({ from: FROM, to, unit: 'fraction', errorRate: series(new Array(10).fill(0.1)), traffic: series(new Array(10).fill(50)) });
    assert.equal(estimate.status, 'estimate');
    assert.equal(estimate.confidence, 'high');
    assert.equal(estimate.affectedRequests, 10 * 0.1 * 50 * 60);
    assert.equal(estimate.formula, FORMULA);
    assert.equal(estimate.pointCount, 10);
    const text = formatImpact(estimate, 'inc-20261224-aaaaaa');
    assert.ok(text.includes('confidence: high'));
    assert.ok(text.includes('error_rate=0.1 traffic=50'));
    assert.ok(text.includes(FORMULA));
  });

  it('reads percentages and gives a peak of users seeing errors', () => {
    const to = FROM + 3 * STEP;
    const estimate = estimateImpact({ from: FROM, to, unit: 'percent', errorRate: series([10, 20, 50, 10]), traffic: series([10, 10, 10, 10]), users: series([100, 100, 100, 100]) });
    assert.equal(estimate.affectedRequests, Math.round((0.1 + 0.2 + 0.5 + 0.1) * 10 * 60));
    assert.equal(estimate.peakUsersAffected, 50);
    assert.match(estimate.formula, /peak users affected/);
  });

  it('is low confidence when a series has gaps, and says where', () => {
    const to = FROM + 19 * STEP;
    const errors = series(new Array(20).fill(0.05));
    const traffic = series(new Array(20).fill(100)).filter((_, i) => i < 5 || i > 14);
    const estimate = estimateImpact({ from: FROM, to, unit: 'fraction', errorRate: errors, traffic });
    assert.equal(estimate.status, 'estimate');
    assert.equal(estimate.confidence, 'low');
    assert.ok(estimate.reasons.some((reason) => reason.includes('traffic series covers')));
    assert.ok(estimate.reasons.some((reason) => reason.includes('had no traffic point')));
    assert.equal(estimate.affectedRequests, Math.round(10 * 0.05 * 100 * 60), 'only paired points count');
  });

  it('says "not enough data" when a series is missing, and invents nothing', () => {
    const missing = estimateImpact({ from: FROM, to: FROM + 600, unit: 'fraction', errorRate: series([0.1, 0.2]) });
    assert.equal(missing.status, 'not_enough_data');
    assert.equal(missing.affectedRequests, undefined);
    assert.equal(missing.confidence, undefined);
    assert.ok(missing.reasons.includes('no traffic data in the window'));
    assert.match(formatImpact(missing, 'inc-20261224-aaaaaa'), /not enough data/);
    const none = estimateImpact({ from: FROM, to: FROM + 600, unit: 'fraction' });
    assert.equal(none.status, 'not_enough_data');
    assert.equal(none.reasons.length, 2);
  });
});

describe('estimateFromHub', () => {
  const tool = (name: string, readOnly = true): McpTool => ({ name, description: '', inputSchema: {}, serverId: 'prometheus', readOnly, destructive: false }) as McpTool;

  it('reads both series read-only through prom_query_range', async () => {
    const calls: McpToolCall[] = [];
    const answer = (values: number[]): string =>
      'data: ' + JSON.stringify({ resultType: 'matrix', series: [{ labels: {}, points: series(values).map((p) => [new Date(p.t * 1000).toISOString(), String(p.v)]) }] });
    const hub: ImpactHub = {
      findTool: (name) => (name === 'prom_query_range' ? tool(name) : undefined),
      callTool: async (call) => {
        calls.push(call);
        return { text: answer(call.args['query'] === 'errors' ? [0.5, 0.5, 0.5] : [2, 2, 2]), isError: false };
      },
    };
    const config = ImpactConfigSchema.parse({ source: 'prometheus', error_rate_query: 'errors', traffic_query: 'traffic' });
    const estimate = await estimateFromHub(hub, config, { from: FROM, to: FROM + 2 * STEP });
    assert.deepEqual(calls.map((call) => call.tool), ['prom_query_range', 'prom_query_range']);
    assert.equal(estimate.affectedRequests, 3 * 0.5 * 2 * 60);
    assert.equal(estimate.confidence, 'high');
  });

  it('never calls a tool the gate would ask about, and then has not enough data', async () => {
    let called = 0;
    const hub: ImpactHub = {
      findTool: (name) => tool(name, false),
      callTool: async () => {
        called += 1;
        return { text: '{}', isError: false };
      },
    };
    const config = ImpactConfigSchema.parse({ source: 'datadog', error_rate_query: 'e', traffic_query: 't' });
    const estimate = await estimateFromHub(hub, config, { from: FROM, to: FROM + 600 });
    assert.equal(called, 0);
    assert.equal(estimate.status, 'not_enough_data');
  });

  it('parses Datadog points and skips nulls', () => {
    const points = seriesPoints({ series: [{ points: [['2026-12-24T00:00:00.000Z', 1], ['2026-12-24T00:01:00.000Z', null]] }] });
    assert.equal(points?.length, 1);
    assert.equal(seriesPoints({ series: [] }), undefined);
  });
});
