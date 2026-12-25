/**
 * Part 3, feature 165: generative panels. The model picks from a closed menu
 * and parameters outside a template are refused; queries are built here;
 * every number carries its source; saved files are checked again on read.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import type { z } from 'zod/v4';
import type { LlmProvider, StructuredRequest, StructuredResponse } from './llm';
import {
  PanelService,
  PanelStore,
  panelQuery,
  readingFromToolJson,
  renderPanelsBody,
  resolvePanel,
  sourceLabel,
  validatePanelDef,
  validatePanelPlan,
  type PanelFetchers,
} from './panels';

function fakeModel(plan: unknown, seen: string[] = []): LlmProvider {
  return {
    name: 'openai',
    model: 'fake',
    async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<StructuredResponse<z.infer<S>>> {
      seen.push(req.system + '|' + req.user);
      return { parsed: req.schema.parse(plan) as z.infer<S>, stopReason: 'stop', totalTokens: 1 };
    },
  };
}

const FETCHERS: PanelFetchers = {
  health: async () => ({ cpuPercent: 41.234, memoryPercent: 70, diskPercent: 55 }),
  uptime: () => [{ name: 'checkout api', upPercent24h: 99.5, last: { up: true } }],
  incidents: () => [
    { id: 'i1', title: 'Checkout errors', severity: 'SEV2', status: 'investigating', service: 'checkout' },
    { id: 'i2', title: 'Old', severity: 'SEV3', status: 'resolved', service: 'checkout' },
  ],
  deploys: () => [{ at: Date.UTC(2026, 11, 24, 10, 0), what: 'deploy checkout', status: 'success' }],
  prometheus: async () => ({ latest: 2.346, series: [1, 2, 2.346] }),
};

describe('templates and parameters', () => {
  it('accepts a template with its own parameters', () => {
    const out = validatePanelDef({ title: 'Errors', type: 'stat', template: 'prometheus.error_rate', params: { service: 'checkout', window: '5m' } });
    assert.ok(out.ok);
    assert.equal(sourceLabel(out.panel), 'prometheus: error_rate(service=checkout, window=5m)');
    assert.match(panelQuery(out.panel) ?? '', new RegExp('service="checkout"'));
  });

  it('refuses parameters outside the template', () => {
    const cases: Array<[unknown, string]> = [
      [{ type: 'stat', template: 'prometheus.raw', params: { query: 'up' } }, 'unknown template'],
      [{ type: 'stat', template: 'prometheus.error_rate', params: { service: 'checkout', window: '5m', query: 'sum(x)' } }, 'takes no parameter'],
      [{ type: 'stat', template: 'prometheus.error_rate', params: { service: 'checkout' } }, 'needs window'],
      [{ type: 'stat', template: 'prometheus.error_rate', params: { service: 'checkout', window: '7d' } }, 'window must be'],
      [{ type: 'stat', template: 'prometheus.error_rate', params: { service: 'checkout"}) or vector(1', window: '5m' } }, 'service must be'],
      [{ type: 'stat', template: 'health.cpu', params: { service: 'checkout' } }, 'takes no parameter'],
      [{ type: 'timeseries', template: 'health.cpu', params: {} }, 'cannot be drawn as'],
      [{ type: 'pie', template: 'health.cpu', params: {} }, 'unknown panel type'],
      [{ type: 'stat', template: '__proto__', params: {} }, 'unknown template'],
      [{ type: 'stat', template: 'toString', params: {} }, 'unknown template'],
    ];
    for (const [raw, reason] of cases) {
      const out = validatePanelDef(raw);
      assert.equal(out.ok, false, JSON.stringify(raw));
      assert.match(out.ok ? '' : out.reason, new RegExp(reason), JSON.stringify(raw));
    }
  });

  it('holds services to panels.services when that list is set', () => {
    const raw = { type: 'stat', template: 'datadog.cpu', params: { service: 'payments', window: '1h' } };
    assert.equal(validatePanelDef(raw).ok, true);
    const out = validatePanelDef(raw, { services: ['checkout'] });
    assert.equal(out.ok, false);
  });

  it('drops the bad panels of a plan and refuses a plan with none left', () => {
    const plan = {
      title: 'Checkout health',
      panels: [
        { title: 'Errors', type: 'stat', template: 'prometheus.error_rate', paramsJson: '{"service":"checkout","window":"5m"}' },
        { title: 'Raw', type: 'stat', template: 'prometheus.query', paramsJson: '{"promql":"up"}' },
        { title: 'Bad json', type: 'stat', template: 'health.cpu', paramsJson: '{' },
      ],
    };
    const out = validatePanelPlan(plan, 'show me checkout health');
    assert.equal(out.spec?.panels.length, 1);
    assert.equal(out.refused.length, 2);
    const none = validatePanelPlan({ title: 'x', panels: [plan.panels[1] as never] }, 'x');
    assert.equal(none.spec, undefined);
  });
});

describe('resolving', () => {
  it('labels every value with its source', async () => {
    const def = validatePanelDef({ title: 'Open', type: 'table', template: 'incidents.service', params: { service: 'checkout' } });
    assert.ok(def.ok);
    const out = await resolvePanel(def.panel, FETCHERS);
    assert.equal(out.status, 'ok');
    assert.equal(out.values.length, 1);
    for (const v of out.values) assert.equal(v.source, 'incidents: service(service=checkout)');
    const cpu = validatePanelDef({ type: 'stat', template: 'health.cpu', params: {} });
    assert.ok(cpu.ok);
    const reading = await resolvePanel(cpu.panel, FETCHERS);
    assert.equal(reading.values[0]?.value, 41.23);
    assert.equal(reading.values[0]?.source, 'health: cpu');
  });

  it('sends only the built query to Prometheus, and says when a source is missing', async () => {
    const queries: string[] = [];
    const def = validatePanelDef({ type: 'timeseries', template: 'prometheus.latency_p95', params: { service: 'checkout', window: '15m' } });
    assert.ok(def.ok);
    const out = await resolvePanel(def.panel, { prometheus: async (q) => (queries.push(q), { latest: 0.2, series: [0.1, 0.2] }) });
    assert.equal(queries.length, 1);
    assert.equal(out.query, queries[0]);
    assert.match(queries[0] ?? '', new RegExp('^histogram_quantile[(]0.95'));
    const missing = await resolvePanel(def.panel, {});
    assert.equal(missing.status, 'unavailable');
    assert.match(missing.reason ?? '', new RegExp('not configured'));
  });

  it('reads the latest point from a tool result', () => {
    assert.deepEqual(readingFromToolJson({ result: [{ metric: {}, value: [1700000000, '3.5'] }] }), { latest: 3.5, series: [3.5] });
    assert.deepEqual(readingFromToolJson({ series: [{ points: [[1, 1], [2, 4]] }] }), { latest: 4, series: [1, 4] });
    assert.deepEqual(readingFromToolJson({ nothing: 'here' }), {});
  });
});

describe('the service and the store', () => {
  it('plans, saves 0600 and shows again; a hand-edited file outside the menu is refused', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-panels-'));
    const seen: string[] = [];
    const plan = {
      title: 'Checkout health',
      panels: [
        { title: 'Error rate', type: 'stat', template: 'prometheus.error_rate', paramsJson: '{"service":"checkout","window":"5m"}' },
        { title: 'Open incidents', type: 'stat', template: 'incidents.service', paramsJson: '{"service":"checkout"}' },
      ],
    };
    const service = new PanelService({ stateDir: dir, provider: fakeModel(plan, seen), fetchers: FETCHERS });
    const out = await service.create('show me checkout health');
    assert.equal(out.status, 'panel');
    assert.ok(out.status === 'panel');
    assert.match(seen[0] ?? '', new RegExp('never write a query'));
    assert.match(out.text, new RegExp('2.35 % .prometheus: error_rate'));
    const file = path.join(dir, 'panels', out.spec.id + '.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const again = await service.show(out.spec.id);
    assert.equal(again.status, 'panel');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as { panels: Array<{ template: string; params: Record<string, string> }> };
    saved.panels[0] = { template: 'prometheus.error_rate', params: { service: 'x"} or up{', window: '5m' } } as never;
    fs.writeFileSync(file, JSON.stringify(saved));
    assert.equal(new PanelStore(dir).get(out.spec.id), undefined);
  });

  it('draws escaped HTML with the source under every number and no script', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-panels-'));
    const plan = { title: '<script>x</script>', panels: [{ title: '<b>cpu</b>', type: 'stat', template: 'health.cpu', paramsJson: '{}' }] };
    const service = new PanelService({ stateDir: dir, provider: fakeModel(plan), fetchers: FETCHERS });
    const out = await service.create('cpu');
    assert.ok(out.status === 'panel');
    const html = renderPanelsBody(out.spec, out.resolved);
    assert.equal(html.includes('<script>'), false);
    assert.equal(html.includes('<b>cpu</b>'), false);
    assert.match(html, new RegExp('source: health: cpu'));
  });
});
