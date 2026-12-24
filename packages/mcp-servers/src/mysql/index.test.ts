import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { TOOL_RISKS, createMysqlPool, describeMysqlError, registerMysqlTools, type MyPool } from './index';

const NL = String.fromCharCode(10);

/** A fake mysql2 pool: records statements and refuses writes inside START TRANSACTION READ ONLY with errno 1792. */
function fakePool(answer: (sql: string) => unknown = () => []): { pool: MyPool; log: string[] } {
  const log: string[] = [];
  const pool: MyPool = {
    getConnection: async () => {
      let readOnly = false;
      return {
        query: async (sql: string) => {
          log.push(sql);
          if (sql === 'START TRANSACTION READ ONLY') readOnly = true;
          if (sql === 'ROLLBACK' || sql === 'COMMIT') readOnly = false;
          if (readOnly && new RegExp('^(insert|update|delete|replace)', 'i').test(sql)) throw Object.assign(new Error('ro'), { errno: 1792 });
          return [answer(sql), undefined] as [unknown, unknown];
        },
        release: () => log.push('(released)'),
      };
    },
    end: async () => undefined,
  };
  return { pool, log };
}

interface Tool {
  call: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

function toolsFor(pool: MyPool, now?: () => number): Map<string, Tool> {
  const out = new Map<string, Tool>();
  registerMysqlTools({ registerTool: (name: string, _c: unknown, call: Tool['call']) => out.set(name, { call }) } as never, async () => pool, now);
  return out;
}

const text = (r: { content: Array<{ text: string }> }): string => r.content.map((p) => p.text).join(NL);
function body(r: { content: Array<{ text: string }> }): Record<string, unknown> {
  const t = text(r);
  return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)) as Record<string, unknown>;
}

describe('MySQL', () => {
  it('tags', () => {
    assert.equal(TOOL_RISKS.mysql_query, 'read');
    assert.equal(TOOL_RISKS.mysql_write_preview, 'read');
    assert.equal(TOOL_RISKS.mysql_write, 'destructive');
  });

  it('reads in a READ ONLY transaction with a time limit, wrapped for the row cap, rolled back', async () => {
    const { pool, log } = fakePool((sql) => (sql.startsWith('SELECT * FROM') ? Array.from({ length: 30 }, (_, i) => ({ i })) : []));
    const result = await toolsFor(pool).get('mysql_query')!.call({ sql: 'SELECT i FROM t', limit: 10 });
    assert.equal(result.isError, undefined, text(result));
    assert.deepEqual(log.slice(0, 2), ['SET SESSION MAX_EXECUTION_TIME = 10000', 'START TRANSACTION READ ONLY']);
    assert.equal(log[2], 'SELECT * FROM (SELECT i FROM t' + NL + ') AS vigyl_q LIMIT 11');
    assert.equal(log[3], 'ROLLBACK');
    assert.equal(body(result).truncated, true);
  });

  it('refuses DDL and writes before they reach the server (DDL would commit implicitly)', async () => {
    const { pool, log } = fakePool();
    const tools = toolsFor(pool);
    for (const sql of ['DROP TABLE t', 'SELECT 1; DROP TABLE t', 'UPDATE t SET a = 1']) assert.equal((await tools.get('mysql_query')!.call({ sql })).isError, true, sql);
    for (const sql of ['ALTER TABLE t ADD c int', 'CREATE TABLE x (a int)', 'TRUNCATE t', "SELECT * FROM t INTO OUTFILE '/tmp/x'"]) {
      assert.equal((await tools.get('mysql_write_preview')!.call({ sql })).isError, true, sql);
    }
    assert.equal(log.length, 0);
  });

  it('preview rolls back; write needs the same SQL, id and summary; more rows than previewed rolls back', async () => {
    let rows = 2;
    const { pool, log } = fakePool((sql) => (sql.startsWith('UPDATE') ? { affectedRows: rows } : []));
    const tools = toolsFor(pool);
    const sql = 'UPDATE accounts SET plan = 1 WHERE id IN (1, 2)';
    const preview = body(await tools.get('mysql_write_preview')!.call({ sql }));
    assert.equal(preview.preview_summary, '1 statement: #1 UPDATE 2 rows');
    assert.ok(log.includes('ROLLBACK'));
    assert.equal(log.includes('COMMIT'), false);

    const wrong = await tools.get('mysql_write')!.call({ sql: sql + ' AND 1', preview_id: preview.preview_id, preview_summary: preview.preview_summary });
    assert.equal(wrong.isError, true);

    const second = body(await tools.get('mysql_write_preview')!.call({ sql }));
    rows = 50;
    log.length = 0;
    const grown = await tools.get('mysql_write')!.call({ sql, preview_id: second.preview_id, preview_summary: second.preview_summary });
    assert.equal(grown.isError, true);
    assert.ok(log.includes('ROLLBACK') && !log.includes('COMMIT'));

    rows = 2;
    const third = body(await tools.get('mysql_write_preview')!.call({ sql }));
    log.length = 0;
    const ok = await tools.get('mysql_write')!.call({ sql, preview_id: third.preview_id, preview_summary: third.preview_summary });
    assert.equal(ok.isError, undefined, text(ok));
    assert.ok(log.includes('COMMIT'));
  });

  it('errors are our own sentences', () => {
    assert.equal(describeMysqlError({ errno: 1146, message: 'Table db.secret_name does not exist' }), 'That table does not exist.');
    assert.equal(describeMysqlError(new Error('host 10.0.0.5 user root')), 'The MySQL query failed.');
  });

  it('refuses a missing or non-mysql URL with a clear message', async () => {
    await assert.rejects(createMysqlPool({}), new RegExp('MYSQL_URL is not set'));
    await assert.rejects(createMysqlPool({ MYSQL_URL: 'postgres://x' }), new RegExp('mysql://'));
  });
});
