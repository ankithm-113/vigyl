import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { canonicalTable, checkMigration, classifyStatement, formatMigrationReport, type StatementFinding } from './migration';
import { parensBalanced, splitSql } from './split';

const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);

function one(sql: string): StatementFinding {
  const split = splitSql(sql);
  assert.equal(split.statements.length, 1, sql);
  return classifyStatement(split.statements[0]!, 1);
}

describe('the SQL splitter', () => {
  it('splits on top-level semicolons only', () => {
    const sql = "SELECT 'a;b'; " + 'SELECT "we;ird" FROM t; -- c;d' + NL + 'SELECT 3 /* x; y */;';
    const texts = splitSql(sql).statements.map((s) => s.text);
    assert.deepEqual(texts, ["SELECT 'a;b'", 'SELECT "we;ird" FROM t', '-- c;d' + NL + 'SELECT 3 /* x; y */']);
  });

  it('keeps a dollar-quoted function body with semicolons, tags and nested $$ as one statement', () => {
    const body = [
      'CREATE FUNCTION f() RETURNS trigger AS $fn$',
      'BEGIN',
      "  RAISE NOTICE 'x; y';",
      '  EXECUTE $$ UPDATE t SET a = 1; $$;',
      '  RETURN NEW;',
      'END;',
      '$fn$ LANGUAGE plpgsql;',
      'ALTER TABLE t ADD COLUMN b int;',
    ].join(NL);
    const split = splitSql(body);
    assert.equal(split.unterminated, undefined);
    assert.equal(split.statements.length, 2);
    assert.ok(split.statements[0]!.text.endsWith('LANGUAGE plpgsql'));
    assert.equal(split.statements[1]!.line, 8);
    // Nothing inside the body is visible to the keyword checks.
    assert.equal(split.statements[0]!.bare.includes('UPDATE'), false);
  });

  it('treats $1 as a parameter and a$b$ as an identifier, not a dollar quote', () => {
    const split = splitSql('SELECT $1, a$b$ FROM t; SELECT 2');
    assert.equal(split.statements.length, 2);
  });

  it('handles doubled quotes and E-string backslash escapes', () => {
    const sql = "SELECT 'it''s;'; SELECT E'a" + BS + "';b'; SELECT 3";
    assert.equal(splitSql(sql).statements.length, 3);
  });

  it('nested block comments', () => {
    assert.equal(splitSql('SELECT 1 /* a /* b; */ c; */; SELECT 2').statements.length, 2);
  });

  it('a BEGIN ATOMIC body keeps its semicolons, CASE ... END included', () => {
    const sql = 'CREATE FUNCTION g() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END; SELECT 2; END; SELECT 9';
    const split = splitSql(sql);
    assert.equal(split.statements.length, 2);
    assert.equal(split.statements[1]!.text, 'SELECT 9');
  });

  it('reports an unterminated string, comment or dollar body', () => {
    assert.equal(splitSql("SELECT 'open").unterminated, 'string');
    assert.equal(splitSql('SELECT 1 /* open').unterminated, 'comment');
    assert.equal(splitSql('DO $$ BEGIN').unterminated, 'dollar');
  });

  it('skips empty statements and comment-only tails', () => {
    assert.equal(splitSql(';;  ; -- only a comment').statements.length, 0);
  });

  it('checks parentheses', () => {
    assert.equal(parensBalanced('(a (b))'), true);
    assert.equal(parensBalanced('a) (b'), false);
  });
});

describe('lock risk per statement', () => {
  it('CREATE INDEX without CONCURRENTLY blocks writes; with it, it does not', () => {
    const plain = one('CREATE INDEX idx ON public.orders (status)');
    assert.equal(plain.risk, 'high');
    assert.equal(plain.lock, 'SHARE');
    assert.equal(plain.table, 'public.orders');
    const concurrent = one('CREATE UNIQUE INDEX CONCURRENTLY idx ON orders (id)');
    assert.equal(concurrent.risk, 'low');
    assert.equal(concurrent.noTransaction, true);
  });

  it('ADD COLUMN: a volatile default rewrites, a constant one does not', () => {
    assert.equal(one('ALTER TABLE users ADD COLUMN token uuid DEFAULT gen_random_uuid()').risk, 'high');
    assert.equal(one("ALTER TABLE users ADD COLUMN plan text DEFAULT 'free'").risk, 'low');
    assert.equal(one('ALTER TABLE users ADD COLUMN n int NOT NULL').risk, 'medium');
  });

  it('SET NOT NULL, a type change, and constraints without NOT VALID scan under a heavy lock', () => {
    for (const sql of [
      'ALTER TABLE users ALTER COLUMN email SET NOT NULL',
      'ALTER TABLE users ALTER COLUMN id TYPE bigint',
      'ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES users (id)',
      'ALTER TABLE orders ADD CONSTRAINT positive CHECK (total > 0)',
      'ALTER TABLE orders ADD PRIMARY KEY (id)',
    ]) {
      const f = one(sql);
      assert.equal(f.risk, 'high', sql);
      assert.equal(f.scans, true, sql);
      assert.ok(f.advice.length > 0, sql);
    }
    assert.equal(one('ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (u) REFERENCES users (id) NOT VALID').risk, 'low');
    assert.equal(one('ALTER TABLE orders ADD CONSTRAINT c CHECK (total > 0) NOT VALID').risk, 'low');
    assert.equal(one('ALTER TABLE orders VALIDATE CONSTRAINT c').lock, 'SHARE UPDATE EXCLUSIVE');
  });

  it('DROP and RENAME', () => {
    assert.equal(one('DROP TABLE IF EXISTS old_events').risk, 'high');
    assert.equal(one('DROP TABLE IF EXISTS old_events').table, 'public.old_events');
    assert.equal(one('ALTER TABLE users DROP COLUMN legacy').risk, 'high');
    const rename = one('ALTER TABLE users RENAME COLUMN a TO b');
    assert.equal(rename.risk, 'medium');
    assert.equal(rename.lock, 'ACCESS EXCLUSIVE');
    assert.equal(one('DROP INDEX idx').risk, 'medium');
    assert.equal(one('DROP INDEX CONCURRENTLY idx').risk, 'low');
  });

  it('several actions in one ALTER TABLE take the worst', () => {
    const f = one("ALTER TABLE users ADD COLUMN a text DEFAULT 'x', ALTER COLUMN b SET NOT NULL");
    assert.equal(f.risk, 'high');
    assert.equal(f.reasons.length, 2);
  });

  it('quoted names keep their case; unquoted ones are folded', () => {
    assert.equal(canonicalTable('"Billing"."Invoices"'), 'Billing.Invoices');
    assert.equal(canonicalTable('Orders'), 'public.orders');
    assert.equal(one('ALTER TABLE "Odd Name" ADD COLUMN x int').table, 'public.Odd Name');
  });

  it('a keyword inside a string or comment never raises a warning', () => {
    const f = one("INSERT INTO notes (body) VALUES ('ALTER TABLE x SET NOT NULL; DROP TABLE y') -- DROP TABLE z");
    assert.equal(f.risk, 'low');
  });

  it('UPDATE without WHERE is high, with WHERE medium', () => {
    assert.equal(one('UPDATE users SET a = 1').risk, 'high');
    assert.equal(one('UPDATE users SET a = 1 WHERE id = 2').risk, 'medium');
  });
});

describe('the migration report', () => {
  const migration = [
    'BEGIN;',
    'ALTER TABLE orders ADD COLUMN note text;',
    'CREATE INDEX orders_status ON orders (status);',
    'ALTER TABLE small ALTER COLUMN x SET NOT NULL;',
    'COMMIT;',
  ].join(NL);

  it('without a database nothing is called blocking, but risks are still found', () => {
    const report = checkMigration(migration);
    assert.equal(report.statements, 5);
    assert.equal(report.high, 2);
    assert.equal(report.blocking, 0);
    assert.equal(report.sizesKnown, false);
    assert.deepEqual(report.tables, ['public.orders', 'public.small']);
  });

  it('with sizes, a heavy lock on a big table blocks and a small table does not', () => {
    const sizes = new Map([['public.orders', { rows: 5_000_000 }], ['public.small', { rows: 40 }]]);
    const report = checkMigration(migration, { sizes });
    assert.equal(report.blocking, 1);
    const index = report.findings.find((f) => f.kind === 'CREATE INDEX')!;
    assert.equal(index.blocksBigTable, true);
    assert.equal(index.estimatedRows, 5_000_000);
    assert.equal(index.estimatedSeconds, 10);
    const text = formatMigrationReport(report, 'm.sql');
    assert.ok(text.includes('BLOCKS #3 line 3 CREATE INDEX public.orders'), text);
    assert.ok(text.includes('safer: Use CREATE INDEX CONCURRENTLY'), text);
  });

  it('notes a CONCURRENTLY statement inside a transaction file', () => {
    const report = checkMigration('BEGIN; CREATE INDEX CONCURRENTLY i ON t (a); COMMIT;');
    assert.ok(report.problems.some((p) => p.includes('cannot run inside one')));
  });

  it('notes a file cut short', () => {
    assert.ok(checkMigration("UPDATE t SET a = 'x").problems.length > 0);
  });
});
