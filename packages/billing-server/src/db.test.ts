import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrateLicensePlans, openDatabase } from './db';

// The schema exactly as 0.5.0 and Month 6 Days 1-5 created it, CHECK included.
const OLD_SCHEMA = `
    CREATE TABLE IF NOT EXISTS licenses (
      key_hash TEXT PRIMARY KEY,
      subscription_id TEXT UNIQUE NOT NULL,
      customer_id TEXT,
      email TEXT NOT NULL,
      plan TEXT NOT NULL CHECK(plan IN ('pro','team')),
      seats INTEGER NOT NULL,
      team_id TEXT,
      valid_until TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      email_sent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS stripe_events (
      event_id TEXT PRIMARY KEY,
      type TEXT,
      processed_at TEXT
    );
    -- Customer portal. Only SHA-256 hashes of OAuth states and session ids
    -- are stored, so a copy of this file opens no session; times are epoch ms.
    CREATE TABLE IF NOT EXISTS portal_states (
      state_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS portal_sessions (
      id_hash TEXT PRIMARY KEY,
      emails TEXT NOT NULL,
      csrf TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS portal_resends (
      key_hash TEXT NOT NULL,
      sent_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS portal_resends_key ON portal_resends (key_hash, sent_at);
  `;

const OTHER_TABLES = ['stripe_events', 'portal_states', 'portal_sessions', 'portal_resends'];

function tempPath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'vigyl-billing-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'billing.db');
}

// An old database with rows in every table, nulls and defaults included.
function oldDatabase(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(OLD_SCHEMA);
  const insert = db.prepare(`INSERT INTO licenses (key_hash, subscription_id, customer_id, email, plan, seats,
    team_id, valid_until, active, email_sent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insert.run('hash_a', 'sub_a', 'cus_a', 'a@example.test', 'pro', 3, null, '2027-01-03T12:00:00.000Z', 1, 1,
    '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z');
  insert.run('hash_b', 'sub_b', null, 'b@example.test', 'team', 10, 'team_b', '2026-11-01T00:00:00.000Z', 0, 0, null, null);
  insert.run('hash_c', 'sub_c', 'cus_c', 'c@example.test', 'pro', 1, null, '2027-12-03T12:00:00.000Z', 1, 0,
    '2026-12-03T00:00:00.000Z', null);
  db.prepare("INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until) VALUES ('hash_d', 'sub_d', 'd@example.test', 'team', 10, '2027-02-01')").run();
  // An operator's own index on the licences table must survive the rebuild.
  db.exec('CREATE INDEX licenses_email ON licenses (lower(email))');
  db.prepare('INSERT INTO stripe_events VALUES (?, ?, ?)').run('evt_a', 'checkout.session.completed', '2026-12-01T00:00:00.000Z');
  db.prepare('INSERT INTO portal_states VALUES (?, ?)').run('state_a', 1000);
  db.prepare('INSERT INTO portal_sessions VALUES (?, ?, ?, ?)').run('session_a', '["a@example.test"]', 'csrf_a', 2000);
  db.prepare('INSERT INTO portal_resends VALUES (?, ?)').run('hash_a', 3000);
  db.prepare('INSERT INTO portal_resends VALUES (?, ?)').run('hash_a', 4000);
  assert.throws(() => db.prepare(`INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until)
    VALUES ('x', 'sub_x', 'x@example.test', 'enterprise', 0, '2027-01-01')`).run(), /CHECK/);
  db.close();
}

const dump = (db: DatabaseSync, table: string) =>
  JSON.stringify(db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
const schemaOf = (db: DatabaseSync, name: string) =>
  (db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name) as { sql: string } | undefined)?.sql;
const indexes = (db: DatabaseSync) => (db.prepare(
  "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name").all() as object[]);

test('an old database migrates once: every row and column kept, enterprise accepted, other tables untouched', async t => {
  const path = tempPath(t);
  oldDatabase(path);
  const before = new DatabaseSync(path);
  const licences = dump(before, 'licenses');
  const others = OTHER_TABLES.map(table => dump(before, table));
  const otherSchemas = OTHER_TABLES.map(table => schemaOf(before, table));
  const indexesBefore = indexes(before);
  before.close();

  const logs: unknown[][] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { logs.push(args); });
  const db = openDatabase(path);
  assert.equal(logs.length, 1);
  assert.match(String(logs[0]?.[0]), /Migrated the licenses table/);
  assert.equal(dump(db, 'licenses'), licences);
  assert.deepEqual(OTHER_TABLES.map(table => dump(db, table)), others);
  assert.deepEqual(OTHER_TABLES.map(table => schemaOf(db, table)), otherSchemas);
  // Same indexes by name, table and definition: the operator's one and the portal's.
  // The referral tables are new on this start, so their own indexes are extra.
  const referralTables = ['referral_codes', 'referrals', 'first_invoices', 'msp_orgs', 'msp_validations',
    'msp_rotations', 'plugin_purchases',
    // Part 2 features 109-114.
    'credit_accounts', 'credit_purchases', 'program_applications', 'oss_checks', 'affiliates', 'affiliate_referrals',
    'affiliate_earnings', 'affiliate_payouts', 'payment_fingerprints', 'expert_requests', 'msp_org_health',
    // Part 3 features 180-183.
    'paid_calls', 'agent_reviews', 'savings_claims', 'savings_invoices', 'usage_reports'];
  assert.deepEqual(indexes(db).filter(index => !referralTables.includes((index as { tbl_name: string }).tbl_name)),
    indexesBefore);
  assert.ok(schemaOf(db, 'licenses')?.includes("CHECK(plan IN ('pro','team','enterprise','msp'))"));
  assert.equal(schemaOf(db, 'licenses_migrating'), undefined);
  // Constraints still hold after the rebuild.
  const insert = db.prepare(`INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until)
    VALUES (?, ?, ?, ?, ?, ?)`);
  insert.run('hash_e', 'sub_e', 'e@example.test', 'enterprise', 0, '2027-01-01T00:00:00.000Z');
  assert.throws(() => insert.run('hash_f', 'sub_f', 'f@example.test', 'free', 1, '2027-01-01'), /CHECK/);
  assert.throws(() => insert.run('hash_a', 'sub_g', 'g@example.test', 'pro', 1, '2027-01-01'), /UNIQUE|PRIMARY/);
  assert.throws(() => insert.run('hash_h', 'sub_a', 'h@example.test', 'pro', 1, '2027-01-01'), /UNIQUE/);
  const defaults = db.prepare("SELECT active, email_sent FROM licenses WHERE key_hash = 'hash_e'").get();
  assert.deepEqual({ ...defaults }, { active: 1, email_sent: 0 });
  db.close();

  // A second start changes nothing and logs nothing.
  const again = openDatabase(path);
  assert.equal(logs.length, 1);
  assert.equal(migrateLicensePlans(again), false);
  assert.equal((again.prepare('SELECT count(*) AS n FROM licenses').get() as { n: number }).n, 5);
  assert.deepEqual(OTHER_TABLES.map(table => dump(again, table)), others);
  again.close();
});

test('a new database needs no migration and accepts enterprise from the start', async t => {
  const logs: unknown[][] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { logs.push(args); });
  const db = openDatabase(tempPath(t));
  assert.equal(logs.length, 0);
  assert.equal(migrateLicensePlans(db), false);
  db.prepare(`INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until)
    VALUES ('hash', 'sub', 'e@example.test', 'enterprise', 0, '2027-01-01')`).run();
  db.close();
  const memory = openDatabase(':memory:');
  assert.equal(migrateLicensePlans(memory), false);
  memory.close();
});

test('an Enterprise-era database migrates once more to accept msp, keeping every row', async t => {
  const path = tempPath(t);
  const setup = new DatabaseSync(path);
  setup.exec(OLD_SCHEMA.replace("CHECK(plan IN ('pro','team'))", "CHECK(plan IN ('pro','team','enterprise'))"));
  setup.prepare(`INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until)
    VALUES ('hash_e', 'sub_e', 'e@example.test', 'enterprise', 0, '2027-01-01')`).run();
  assert.throws(() => setup.prepare(`INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until)
    VALUES ('hash_m', 'sub_m', 'm@example.test', 'msp', 10, '2027-01-01')`).run(), /CHECK/);
  const before = dump(setup, 'licenses');
  setup.close();
  const logs: unknown[][] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { logs.push(args); });
  const db = openDatabase(path);
  assert.equal(logs.length, 1);
  assert.equal(dump(db, 'licenses'), before);
  db.prepare(`INSERT INTO licenses (key_hash, subscription_id, email, plan, seats, valid_until)
    VALUES ('hash_m', 'sub_m', 'm@example.test', 'msp', 10, '2027-01-01')`).run();
  assert.equal(migrateLicensePlans(db), false);
  db.close();
});

test('a licences table with an unknown column is refused and left exactly as it was', async t => {
  const path = tempPath(t);
  oldDatabase(path);
  const setup = new DatabaseSync(path);
  setup.exec('ALTER TABLE licenses ADD COLUMN notes TEXT');
  setup.prepare("UPDATE licenses SET notes = 'kept' WHERE key_hash = 'hash_a'").run();
  const before = dump(setup, 'licenses');
  const schema = schemaOf(setup, 'licenses');
  setup.close();
  assert.throws(() => openDatabase(path), /columns this version does not know/);
  const after = new DatabaseSync(path);
  assert.equal(dump(after, 'licenses'), before);
  assert.equal(schemaOf(after, 'licenses'), schema);
  assert.equal(schemaOf(after, 'licenses_migrating'), undefined);
  after.close();
});
