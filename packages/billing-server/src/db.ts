import { DatabaseSync } from 'node:sqlite';
import type { PaidPlan } from './config';

export type { PaidPlan };

export interface License {
  key_hash: string;
  subscription_id: string;
  customer_id: string | null;
  email: string;
  plan: PaidPlan;
  // 0 means unlimited (Enterprise); PRO and TEAM always store 1 or more.
  // For an msp licence it is the number of client orgs it may run.
  seats: number;
  team_id: string | null;
  valid_until: string;
  active: number;
  email_sent: number;
}

// Every column of the licences table, in order. A migration copies exactly
// these, so a table holding any other column is refused rather than trimmed.
const LICENSE_COLUMNS = ['key_hash', 'subscription_id', 'customer_id', 'email', 'plan', 'seats', 'team_id',
  'valid_until', 'active', 'email_sent', 'created_at', 'updated_at'] as const;

function licensesTable(name: string, ifNotExists = false): string {
  return `CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${name} (
      key_hash TEXT PRIMARY KEY,
      subscription_id TEXT UNIQUE NOT NULL,
      customer_id TEXT,
      email TEXT NOT NULL,
      plan TEXT NOT NULL CHECK(plan IN ('pro','team','enterprise','msp')),
      seats INTEGER NOT NULL,
      team_id TEXT,
      valid_until TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      email_sent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT,
      updated_at TEXT
    )`;
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(licensesTable('licenses', true) + `;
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
    -- Referrals (Month 7). New tables only, so an older database gains them
    -- on start and nothing existing changes. One code per subscription.
    CREATE TABLE IF NOT EXISTS referral_codes (
      code TEXT PRIMARY KEY,
      subscription_id TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL
    );
    -- One row per referred subscription: it can be attached to one code only.
    -- qualified_at is set when its first invoice is paid with an amount above
    -- zero; attempted_at when a credit was first sent to Stripe.
    CREATE TABLE IF NOT EXISTS referrals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL,
      referrer_subscription_id TEXT NOT NULL,
      referred_subscription_id TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','credited','not_credited')),
      reason TEXT CHECK(reason IS NULL OR reason IN ('cap','refund','self','cancelled','unpaid')),
      created_at TEXT NOT NULL,
      qualified_at TEXT,
      attempted_at TEXT,
      credited_at TEXT,
      amount INTEGER,
      currency TEXT,
      balance_transaction_id TEXT
    );
    CREATE INDEX IF NOT EXISTS referrals_referrer ON referrals (referrer_subscription_id, status, credited_at);
    -- The first invoice of each subscription, as invoice.paid reported it.
    -- Stripe does not order events, so this may arrive before the checkout
    -- that creates the referral row; the row then reads it from here.
    CREATE TABLE IF NOT EXISTS first_invoices (
      subscription_id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL,
      amount_paid INTEGER NOT NULL,
      paid_at TEXT NOT NULL
    );
    -- MSP mode (Month 16). A client org belongs to one msp licence. Its key is
    -- derived from the org id and key_version like a subscription's, so only
    -- the hash is stored and a rotation is a new version.
    CREATE TABLE IF NOT EXISTS msp_orgs (
      id TEXT PRIMARY KEY,
      msp_subscription_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      logo_url TEXT,
      accent_color TEXT,
      seats INTEGER NOT NULL CHECK(seats >= 1),
      key_hash TEXT UNIQUE NOT NULL,
      key_version INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS msp_orgs_owner ON msp_orgs (msp_subscription_id, active, created_at);
    -- Counts only: successful validations of a client key per UTC day.
    CREATE TABLE IF NOT EXISTS msp_validations (
      org_id TEXT NOT NULL,
      day TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (org_id, day)
    );
    CREATE TABLE IF NOT EXISTS msp_rotations (
      org_id TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS msp_rotations_org ON msp_rotations (org_id, at);
    -- Paid plugins (Month 16). One row per paid Checkout Session. licence_ref
    -- is sub:<subscription id> or org:<client org id>. The author and share
    -- are copied from the registry at the sale, so a later registry change
    -- never rewrites what is owed. No payment is ever made from this table.
    CREATE TABLE IF NOT EXISTS plugin_purchases (
      session_id TEXT PRIMARY KEY,
      plugin TEXT NOT NULL,
      licence_ref TEXT NOT NULL,
      author TEXT NOT NULL,
      share_bps INTEGER NOT NULL CHECK(share_bps BETWEEN 0 AND 10000),
      amount INTEGER NOT NULL CHECK(amount >= 0),
      currency TEXT NOT NULL,
      purchased_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS plugin_purchases_ref ON plugin_purchases (licence_ref, plugin);
  `);
  try {
    if (migrateLicensePlans(db)) console.log('Migrated the licenses table to accept the enterprise and msp plans');
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function licensesSql(db: DatabaseSync): string | undefined {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'licenses'").get() as
    { sql: string } | undefined;
  return row?.sql;
}

/**
 * Databases made before Month 6 Day 6 have CHECK(plan IN ('pro','team')),
 * which refuses an Enterprise licence, and those made before Month 16 refuse
 * an msp licence. SQLite cannot alter a CHECK, so the
 * table is rebuilt: inside one transaction, a new table with the current
 * definition gets every row, the old one is dropped, the new one renamed, and
 * the old table's own indexes and triggers are recreated. Any failure rolls
 * the whole thing back and the server does not start. Returns true only when
 * it changed something: a second start finds 'msp' and does nothing.
 */
export function migrateLicensePlans(db: DatabaseSync): boolean {
  const before = licensesSql(db);
  if (before === undefined || before.includes("'msp'")) return false;
  return transaction(db, () => {
    // Another process may have finished the same migration first.
    if (licensesSql(db)?.includes("'msp'")) return false;
    const columns = (db.prepare('PRAGMA table_info(licenses)').all() as { name: string }[]).map(column => column.name);
    const unknown = columns.filter(column => !(LICENSE_COLUMNS as readonly string[]).includes(column));
    if (unknown.length) throw new Error('Not migrating the licenses table: it has columns this version does not know');
    // Automatic indexes (PRIMARY KEY, UNIQUE) have no sql and come back with the new table.
    const extras = db.prepare(`SELECT sql FROM sqlite_master
      WHERE tbl_name = 'licenses' AND type IN ('index', 'trigger') AND sql IS NOT NULL`).all() as { sql: string }[];
    const count = () => (db.prepare('SELECT count(*) AS n FROM licenses').get() as { n: number }).n;
    const rows = count();
    db.exec(licensesTable('licenses_migrating'));
    const list = columns.map(column => '"' + column + '"').join(', ');
    db.exec('INSERT INTO licenses_migrating (' + list + ') SELECT ' + list + ' FROM licenses');
    const copied = (db.prepare('SELECT count(*) AS n FROM licenses_migrating').get() as { n: number }).n;
    if (copied !== rows) throw new Error('Licenses migration copied ' + copied + ' of ' + rows + ' rows');
    db.exec('DROP TABLE licenses');
    db.exec('ALTER TABLE licenses_migrating RENAME TO licenses');
    for (const { sql } of extras) db.exec(sql);
    if (count() !== rows) throw new Error('Licenses migration lost rows');
    return true;
  });
}

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function bySubscription(db: DatabaseSync, id: string): License | undefined {
  return db.prepare('SELECT * FROM licenses WHERE subscription_id = ?').get(id) as License | undefined;
}

export function byHash(db: DatabaseSync, hash: string): License | undefined {
  return db.prepare('SELECT * FROM licenses WHERE key_hash = ?').get(hash) as License | undefined;
}
