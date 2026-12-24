import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type { Incident } from './incidents';
import { INCIDENT_INDEX_FILENAME, IncidentMemory, canEmbed, stem, tokenize } from './incident-memory';

let stateDir: string;
beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-memory-'));
});
afterEach(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function incident(id: string, title: string, extra: Partial<Incident> = {}): Incident {
  return {
    version: 1,
    id,
    title,
    severity: 'SEV2',
    status: 'resolved',
    startedAt: '2026-12-01T10:00:00.000Z',
    resolvedAt: '2026-12-01T11:00:00.000Z',
    owner: 'x',
    events: [],
    ...extra,
  };
}

async function seeded(memory: IncidentMemory): Promise<void> {
  await memory.add(incident('inc-20261201-000001', 'Postgres connection pool exhausted', {
    service: 'api',
    symptoms: 'too many connections; requests time out',
    rootCause: 'a leaked client in the worker',
    fix: 'raised max_connections and fixed the leak',
  }));
  await memory.add(incident('inc-20261202-000002', 'Disk full on the build runner', { symptoms: 'no space left on device', fix: 'pruned docker images' }));
  await memory.add(incident('inc-20261203-000003', 'TLS certificate expired', { symptoms: 'browsers show a certificate error', fix: 'renewed with certbot' }));
}

describe('incident memory', () => {
  it('tokenizes without stopwords and folds plurals', () => {
    assert.deepEqual(tokenize('Have we seen connection resets before?'), ['connection', 'reset']);
    assert.equal(stem('connections'), 'connection');
    assert.equal(stem('databases'), 'database');
    assert.equal(stem('class'), 'class');
  });

  it('ranks the matching incident first with BM25 and says why', async () => {
    const memory = new IncidentMemory({ stateDir });
    await seeded(memory);
    const matches = await memory.search('too many postgres connections, pool is exhausted');
    assert.equal(matches[0]?.id, 'inc-20261201-000001');
    assert.ok((matches[0]?.score ?? 0) > 0);
    assert.ok((matches[0]?.why ?? '').includes('"connection" (title, symptoms, fix)'), matches[0]?.why);
    assert.match(matches[0]?.fix ?? '', /max_connections/);
    assert.ok(matches.every((match) => match.score > 0));
    assert.ok(matches.length <= 5);
    const disk = await memory.search('no space left on device');
    assert.equal(disk[0]?.id, 'inc-20261202-000002');
    assert.deepEqual(await memory.search('the and of'), []);
  });

  it('a rarer shared term outranks a common one', async () => {
    const memory = new IncidentMemory({ stateDir });
    await memory.add(incident('inc-20261201-00000a', 'api latency high', { symptoms: 'latency' }));
    await memory.add(incident('inc-20261201-00000b', 'api errors', { symptoms: 'errors' }));
    await memory.add(incident('inc-20261201-00000c', 'api redis eviction', { symptoms: 'redis' }));
    const matches = await memory.search('api redis');
    assert.equal(matches[0]?.id, 'inc-20261201-00000c');
  });

  it('is offline by default: a provider that can embed is never asked unless embeddings are on', async () => {
    let calls = 0;
    const provider = {
      async embed(texts: readonly string[]): Promise<number[][]> {
        calls += 1;
        return texts.map(() => [1, 0]);
      },
    };
    assert.ok(canEmbed(provider));
    const off = new IncidentMemory({ stateDir, provider });
    assert.equal(off.usesEmbeddings, false);
    await seeded(off);
    await off.search('postgres connections');
    assert.equal(calls, 0);
    const saved = fs.readFileSync(path.join(stateDir, INCIDENT_INDEX_FILENAME), 'utf8');
    assert.ok(!saved.includes('embedding'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(stateDir, INCIDENT_INDEX_FILENAME)).mode & 0o777, 0o600);

    // The built-in providers have no embed(): switched on, it still stays local.
    const noEmbed = new IncidentMemory({ stateDir, embeddings: true, provider: { name: 'openai', model: 'x', structured: async () => ({}) } });
    assert.equal(noEmbed.usesEmbeddings, false);

    const on = new IncidentMemory({ stateDir, embeddings: true, provider });
    assert.equal(on.usesEmbeddings, true);
    await on.add(incident('inc-20261204-000004', 'Redis eviction storm', { symptoms: 'evicted keys' }));
    assert.ok(calls > 0);
  });

  it('replaces an incident indexed twice and survives a corrupt index file', async () => {
    const memory = new IncidentMemory({ stateDir });
    await memory.add(incident('inc-20261201-000001', 'first title'));
    await memory.add(incident('inc-20261201-000001', 'second title'));
    assert.equal(memory.load().length, 1);
    assert.equal(memory.load()[0]?.title, 'second title');
    fs.writeFileSync(path.join(stateDir, INCIDENT_INDEX_FILENAME), '{oops');
    assert.deepEqual(await memory.search('title'), []);
  });
});
