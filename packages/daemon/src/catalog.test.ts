import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildCatalog, catalogPath, findCycles, impact, loadCatalog, renderGraph, type Catalog } from './catalog';

const NL = String.fromCharCode(10);

function svc(name: string, tier: number, depends_on: string[] = [], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name, tier, depends_on, ...extra };
}

function ok(raw: unknown): { catalog: Catalog; problems: string[] } {
  const result = buildCatalog(raw);
  if (!result.ok) throw new Error(result.reason);
  return { catalog: result.catalog, problems: result.problems.map((p) => p.kind + ': ' + p.message) };
}

const SHOP = {
  services: [
    svc('web', 1, ['api'], { owner: 'frontend' }),
    svc('mobile-bff', 2, ['api']),
    svc('api', 1, ['postgres', 'redis'], { owner: 'backend', runbooks: ['pg-pool'], mcp: { k8s_deployment: 'api', k8s_namespace: 'prod' } }),
    svc('worker', 3, ['postgres', 'redis']),
    svc('postgres', 1),
    svc('redis', 2),
  ],
};

describe('catalog validation', () => {
  it('accepts a good catalog with every field', () => {
    const { catalog, problems } = ok(SHOP);
    assert.equal(catalog.services.size, 6);
    assert.deepEqual(problems, []);
    assert.deepEqual(catalog.services.get('api')?.mcp, { k8s_deployment: 'api', k8s_namespace: 'prod' });
    assert.deepEqual(catalog.services.get('postgres')?.depends_on, []);
  });

  it('refuses unknown keys, bad tiers, bad names and duplicates', () => {
    assert.equal(buildCatalog({ services: [svc('a', 5)] }).ok, false);
    assert.equal(buildCatalog({ services: [svc('A b', 1)] }).ok, false);
    assert.equal(buildCatalog({ services: [{ ...svc('a', 1), approve: true }] }).ok, false);
    assert.equal(buildCatalog({ services: [], extra: 1 }).ok, false);
    const dup = buildCatalog({ services: [svc('a', 1), svc('a', 2)] });
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.match(dup.reason, /listed twice/);
  });

  it('reports unknown dependencies, self-dependencies and unknown runbooks, and keeps the catalog', () => {
    const result = buildCatalog({ services: [svc('a', 1, ['ghost', 'a'], { runbooks: ['nope'] })] }, new Set(['pg-pool']));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const kinds = result.problems.map((p) => p.kind).sort();
    assert.deepEqual(kinds, ['self_dependency', 'unknown_dependency', 'unknown_runbook']);
  });

  it('finds a cycle once, however it is entered', () => {
    const { catalog, problems } = ok({ services: [svc('a', 1, ['b']), svc('b', 1, ['c']), svc('c', 1, ['a']), svc('d', 2, ['a'])] });
    assert.deepEqual(findCycles(catalog), [['a', 'b', 'c', 'a']]);
    assert.equal(problems.filter((p) => p.startsWith('cycle')).length, 1);
  });
});

describe('impact', () => {
  it('lists what depends on a service, transitively, nearest first', () => {
    const { catalog } = ok(SHOP);
    const hit = impact(catalog, 'postgres');
    assert.deepEqual(hit.map((e) => [e.name, e.depth, e.via]), [
      ['api', 1, 'postgres'],
      ['worker', 1, 'postgres'],
      ['mobile-bff', 2, 'api'],
      ['web', 2, 'api'],
    ]);
    assert.deepEqual(impact(catalog, 'web'), []);
  });

  it('terminates on a cycle', () => {
    const { catalog } = ok({ services: [svc('a', 1, ['b']), svc('b', 1, ['a'])] });
    assert.deepEqual(impact(catalog, 'a').map((e) => e.name), ['b']);
  });
});

describe('renderGraph', () => {
  it('draws an ASCII tree from every root and marks repeats and cycles', () => {
    const { catalog } = ok(SHOP);
    const text = renderGraph(catalog);
    const lines = text.split(NL);
    assert.equal(lines[0], 'mobile-bff (tier 2)');
    assert.ok(lines.includes('`-- api (tier 1, backend)'));
    assert.ok(lines.includes('    |-- postgres (tier 1)'));
    assert.ok(text.includes('api (tier 1, backend)  (see above)'), 'a subtree is drawn once');
    for (const ch of text) assert.ok(ch.charCodeAt(0) < 128 || ch === String.fromCharCode(10), 'ASCII only');

    const loop = ok({ services: [svc('a', 1, ['b']), svc('b', 1, ['a'])] }).catalog;
    assert.match(renderGraph(loop), /[(]cycle[)]/);
  });
});

describe('loadCatalog', () => {
  it('reads <workspace>/.vigyl/catalog.json and says when it is missing or not JSON', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cat-'));
    try {
      const missing = loadCatalog(ws);
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.missing, true);
      fs.mkdirSync(path.dirname(catalogPath(ws)), { recursive: true });
      fs.writeFileSync(catalogPath(ws), '{ not json');
      const bad = loadCatalog(ws);
      assert.equal(bad.ok, false);
      if (!bad.ok) assert.match(bad.reason, /not valid JSON/);
      fs.writeFileSync(catalogPath(ws), JSON.stringify(SHOP));
      assert.equal(loadCatalog(ws).ok, true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
