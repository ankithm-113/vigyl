import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { MAX_ROWS, guardReadOnlySql, stripSql, wrapForReadOnly } from './sql-guard';

const LF = String.fromCharCode(10);
const BACKSLASH = String.fromCharCode(92);

function rejected(sql: string, reason: RegExp): void {
  const result = guardReadOnlySql(sql);
  assert.equal(result.ok, false, sql);
  if (!result.ok) assert.match(result.reason, reason, sql);
}

function accepted(sql: string): void {
  assert.deepEqual(guardReadOnlySql(sql), { ok: true }, sql);
}

describe('guardReadOnlySql: what the guide let through', () => {
  it('rejects a write hidden in a WITH clause', () => {
    rejected('WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x', /DELETE/);
    rejected('with gone as (update accounts set balance = 0 returning id) select count(*) from gone', /UPDATE/);
    rejected('WITH n AS (INSERT INTO audit VALUES (1) RETURNING 1) SELECT * FROM n', /INSERT/);
    rejected('WITH m AS (MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE) SELECT 1', /MERGE/);
  });

  it('rejects a second statement after the SELECT', () => {
    rejected('SELECT 1; DROP TABLE users', /one statement/);
    rejected('select 1;delete from users;', /one statement/);
  });

  it('rejects SELECT INTO (it creates a table) and row locks', () => {
    rejected('SELECT * INTO backup FROM users', /INTO/);
    rejected('SELECT * FROM jobs FOR UPDATE', /Row locks/);
    rejected('SELECT * FROM jobs FOR NO KEY UPDATE', /Row locks|UPDATE/);
    rejected('SELECT * FROM jobs FOR SHARE', /Row locks/);
    rejected('SELECT * FROM jobs FOR KEY SHARE', /Row locks/);
  });

  it('rejects side-effecting and file-reading functions, however they are written', () => {
    rejected('SELECT pg_terminate_backend(123)', /pg_terminate_backend/);
    rejected('SELECT pg_catalog.pg_sleep(5)', /pg_sleep/);
    rejected('SELECT "pg_sleep"(5)', /pg_sleep/);
    rejected('SELECT set_config($$search_path$$, $$x$$, false)', /set_config/);
    rejected("SELECT pg_read_file('/etc/passwd')", /pg_read_file/);
    rejected("SELECT nextval('orders_id_seq')", /nextval/);
    rejected("SELECT * FROM dblink('host=evil', 'select 1') AS t(x int)", /dblink/);
  });

  it('rejects anything that is not a SELECT or WITH', () => {
    rejected('DELETE FROM users', /Only SELECT/);
    rejected('TRUNCATE users', /Only SELECT/);
    rejected('EXPLAIN ANALYZE DELETE FROM users', /Only SELECT/);
    rejected('-- just a comment', /Only SELECT/);
    rejected('', /empty/);
    rejected('   ', /empty/);
  });

  it('rejects unterminated quotes and comments, and very long input', () => {
    rejected("SELECT 'open", /unterminated/);
    rejected('SELECT "open', /unterminated/);
    rejected('SELECT 1 /* open', /unterminated/);
    rejected('SELECT $tag$ open', /unterminated/);
    rejected('SELECT ' + 'x,'.repeat(20_000) + '1', /too long/);
  });
});

describe('guardReadOnlySql: ordinary reads still work', () => {
  it('accepts plain SELECT and WITH queries, with or without a trailing semicolon', () => {
    accepted('SELECT count(*) FROM users');
    accepted("select id, email from users where created_at > now() - interval '1 day';");
    accepted('WITH recent AS (SELECT * FROM orders WHERE total > 100) SELECT count(*) FROM recent');
    accepted('SELECT * FROM users ORDER BY id LIMIT 10');
  });

  it('ignores keywords inside strings, comments, quoted identifiers and dollar quotes', () => {
    accepted("SELECT 'drop table users; delete from x' AS note");
    accepted("SELECT 'it''s fine' AS note");
    accepted('SELECT 1 -- delete everything' + LF);
    accepted('SELECT 1 /* update /* nested */ insert */');
    accepted('SELECT "delete", "update" FROM audit_columns');
    accepted('SELECT $$ delete from users $$ AS note, $body$ insert $body$ AS other');
    accepted("SELECT E'it" + BACKSLASH + "'s a delete' AS note");
  });

  it('treats a parameter like $1 as code, not as the start of a dollar quote', () => {
    accepted('SELECT * FROM users WHERE id = $1');
  });

  it('does not reject a column merely named like a statement', () => {
    accepted('SELECT comment, analyze_count FROM posts');
  });
});

describe('stripSql', () => {
  it('blanks literals and comments and reports quoted identifiers', () => {
    const quoted: string[] = [];
    const code = stripSql('SELECT "My""Col", ' + "'x;y'" + ' -- z' + LF + 'FROM t', quoted);
    assert.ok(code !== null && !code.includes('x;y') && !code.includes('z'));
    assert.deepEqual(quoted, ['My"Col']);
  });
});

describe('wrapForReadOnly', () => {
  it('wraps the query as a capped subquery and drops a trailing semicolon', () => {
    const wrapped = wrapForReadOnly('SELECT id FROM users;');
    assert.equal(wrapped, 'SELECT * FROM (' + LF + 'SELECT id FROM users' + LF + ') AS vigyl_q LIMIT ' + MAX_ROWS);
  });

  it('keeps a trailing line comment from swallowing the closing parenthesis', () => {
    const wrapped = wrapForReadOnly('SELECT 1 -- note');
    const lines = wrapped.split(LF);
    assert.equal(lines.at(-1), ') AS vigyl_q LIMIT ' + MAX_ROWS);
  });
});
