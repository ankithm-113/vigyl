import type { DatabaseSync } from 'node:sqlite';

// Part 3 features 180-183: their tables. Called from openDatabase(), so
// paid_calls always exists when creditTotal() reads it.
export function ensureEconomyTables(db: DatabaseSync): void {
  db.exec(`
    -- Part 3 feature 181: one row per paid call. charged rows count against
    -- the credit account (creditTotal); a call whose capability failed is refunded.
    CREATE TABLE IF NOT EXISTS paid_calls (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      product TEXT NOT NULL,
      credits INTEGER NOT NULL CHECK(credits > 0),
      status TEXT NOT NULL CHECK(status IN ('charged','refunded')),
      called_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS paid_calls_account ON paid_calls (account_id, status);
    -- Part 3 feature 182: one review per licence per listing; shown without who wrote it.
    CREATE TABLE IF NOT EXISTS agent_reviews (
      listing TEXT NOT NULL,
      holder_ref TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
      text TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (listing, holder_ref)
    );
    -- Part 3 feature 183: a savings claim from bills the customer supplied.
    -- lines is the line-by-line calculation as JSON. An invoice row exists
    -- only after the customer confirmed the exact figure.
    CREATE TABLE IF NOT EXISTS savings_claims (
      id TEXT PRIMARY KEY,
      holder_ref TEXT NOT NULL,
      period TEXT NOT NULL,
      currency TEXT NOT NULL,
      source TEXT NOT NULL,
      lines TEXT NOT NULL,
      saved_cents INTEGER NOT NULL,
      share_bps INTEGER NOT NULL,
      fee_cents INTEGER NOT NULL CHECK(fee_cents >= 0),
      status TEXT NOT NULL CHECK(status IN ('awaiting_confirmation','confirmed','disputed')),
      created_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS savings_claims_holder ON savings_claims (holder_ref, period);
    CREATE TABLE IF NOT EXISTS savings_invoices (
      claim_id TEXT PRIMARY KEY,
      holder_ref TEXT NOT NULL,
      fee_cents INTEGER NOT NULL CHECK(fee_cents > 0),
      currency TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('ready','sent')),
      created_at TEXT NOT NULL
    );
    -- Part 3 feature 180: the latest signed usage report per licence, workspace and month.
    CREATE TABLE IF NOT EXISTS usage_reports (
      holder_ref TEXT NOT NULL,
      workspace TEXT NOT NULL,
      period TEXT NOT NULL,
      report TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY (holder_ref, workspace, period)
    );
  `);
}
