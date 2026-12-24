import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { MONGO_MAX_TIME_MS, TOOL_RISKS, createMongoApi, isCollectionName, refusedOperator, registerMongoTools, type MongoApi } from './index';

const NL = String.fromCharCode(10);

function fakeApi(): { api: MongoApi; calls: Array<{ op: string; args: unknown[] }>; matching: { n: number } } {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const matching = { n: 4 };
  const api: MongoApi = {
    collections: async () => ['users'],
    find: async (...args) => {
      calls.push({ op: 'find', args });
      return [{ name: 'a' }];
    },
    count: async (...args) => {
      calls.push({ op: 'count', args });
      return matching.n;
    },
    aggregate: async (...args) => {
      calls.push({ op: 'aggregate', args });
      return [];
    },
    deleteMany: async (...args) => {
      calls.push({ op: 'deleteMany', args });
      return matching.n;
    },
  };
  return { api, calls, matching };
}

interface Tool {
  call: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

function toolsFor(api: MongoApi): Map<string, Tool> {
  const out = new Map<string, Tool>();
  registerMongoTools({ registerTool: (name: string, _c: unknown, call: Tool['call']) => out.set(name, { call }) } as never, api);
  return out;
}

const text = (r: { content: Array<{ text: string }> }): string => r.content.map((p) => p.text).join(NL);
function body(r: { content: Array<{ text: string }> }): Record<string, unknown> {
  const t = text(r);
  return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)) as Record<string, unknown>;
}

describe('MongoDB', () => {
  it('tags', () => {
    assert.equal(TOOL_RISKS.mongo_find, 'read');
    assert.equal(TOOL_RISKS.mongo_delete_preview, 'read');
    assert.equal(TOOL_RISKS.mongo_delete_many, 'destructive');
  });

  it('find passes a limit and maxTimeMS', async () => {
    const { api, calls } = fakeApi();
    await toolsFor(api).get('mongo_find')!.call({ collection: 'users', filter: { plan: 'pro' }, limit: 5 });
    const options = calls[0]!.args[2] as { limit: number; maxTimeMS: number };
    assert.equal(options.limit, 5);
    assert.equal(options.maxTimeMS, MONGO_MAX_TIME_MS);
  });

  it('refuses JavaScript operators and writing stages anywhere', async () => {
    const { api, calls } = fakeApi();
    const tools = toolsFor(api);
    assert.equal((await tools.get('mongo_find')!.call({ collection: 'users', filter: { $and: [{ $where: 'this.a > 1' }] } })).isError, true);
    assert.equal((await tools.get('mongo_aggregate')!.call({ collection: 'users', pipeline: [{ $match: {} }, { $out: 'copy' }] })).isError, true);
    assert.equal((await tools.get('mongo_aggregate')!.call({ collection: 'users', pipeline: [{ $group: { _id: 1, x: { $accumulator: {} } } }] })).isError, true);
    assert.equal((await tools.get('mongo_find')!.call({ collection: 'system.users' })).isError, true);
    assert.equal(calls.length, 0);
    assert.equal(refusedOperator({ a: { $merge: 1 } }), undefined);
    assert.equal(refusedOperator({ a: { $merge: 1 } }, true), '$merge');
    assert.equal(isCollectionName('orders.archive'), true);
  });

  it('aggregation gets a $limit appended', async () => {
    const { api, calls } = fakeApi();
    await toolsFor(api).get('mongo_aggregate')!.call({ collection: 'users', pipeline: [{ $match: { a: 1 } }], limit: 7 });
    assert.deepEqual((calls[0]!.args[1] as object[]).at(-1), { $limit: 7 });
  });

  it('a delete needs a preview of the same filter, and stops if more match now', async () => {
    const { api, calls, matching } = fakeApi();
    const tools = toolsFor(api);
    assert.equal((await tools.get('mongo_delete_preview')!.call({ collection: 'users', filter: {} })).isError, true);
    const preview = body(await tools.get('mongo_delete_preview')!.call({ collection: 'users', filter: { stale: true } }));
    assert.equal(preview.preview_summary, 'delete 4 documents from users');
    const other = await tools.get('mongo_delete_many')!.call({ collection: 'users', filter: { stale: false }, preview_id: preview.preview_id, preview_summary: preview.preview_summary });
    assert.equal(other.isError, true);

    const again = body(await tools.get('mongo_delete_preview')!.call({ collection: 'users', filter: { stale: true } }));
    matching.n = 40;
    const grown = await tools.get('mongo_delete_many')!.call({ collection: 'users', filter: { stale: true }, preview_id: again.preview_id, preview_summary: again.preview_summary });
    assert.equal(grown.isError, true);
    assert.equal(calls.some((c) => c.op === 'deleteMany'), false);

    matching.n = 4;
    const third = body(await tools.get('mongo_delete_preview')!.call({ collection: 'users', filter: { stale: true } }));
    const ok = await tools.get('mongo_delete_many')!.call({ collection: 'users', filter: { stale: true }, preview_id: third.preview_id, preview_summary: third.preview_summary });
    assert.equal(ok.isError, undefined, text(ok));
    assert.equal(calls.filter((c) => c.op === 'deleteMany').length, 1);
  });

  it('a missing URL is a clear message, not a crash', async () => {
    const tools = toolsFor(createMongoApi({}));
    const result = await tools.get('mongo_collections')!.call({});
    assert.equal(result.isError, true);
    assert.ok(text(result).includes('MONGODB_URL is not set'));
  });
});
