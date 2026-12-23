import { DatabaseSync } from 'node:sqlite';

export type PaidPlan = 'pro' | 'team';

export interface License {
  key_hash: string;
  subscription_id: string;
  customer_id: string | null;
  email: string;
  plan: PaidPlan;
  seats: number;
  team_id: string | null;
  valid_until: string;
  active: number;
  email_sent: number;
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`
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
  `);
  return db;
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
