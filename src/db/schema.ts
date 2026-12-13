/**
 * Local SQLite database constants and baseline schema statements.
 *
 * Adding future migrations:
 * 1. Increment `LATEST_SCHEMA_VERSION`.
 * 2. Append a new `Migration` entry to `MIGRATIONS` in `src/db/migrations.ts`
 *    with `version: N` (strictly ascending) and additive/safe SQL statements
 *    (e.g., `ALTER TABLE ... ADD COLUMN ...` or `CREATE TABLE IF NOT EXISTS ...`).
 * 3. Never modify previously released migrations or drop user tables to fix versions.
 */

export const DATABASE_NAME = "budgetbuddy.db";
export const LATEST_SCHEMA_VERSION = 4;

export const V1_SCHEMA_STATEMENTS = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cached_profiles (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  avatar_url TEXT,
  created_at TEXT,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (account_id, id)
);

CREATE INDEX IF NOT EXISTS idx_cached_profiles_account_email
  ON cached_profiles (account_id, email);

CREATE TABLE IF NOT EXISTS cached_groups (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (account_id, id)
);

CREATE INDEX IF NOT EXISTS idx_cached_groups_account_created_at
  ON cached_groups (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cached_group_members (
  account_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  joined_at TEXT,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (account_id, group_id, user_id),
  FOREIGN KEY (account_id, group_id)
    REFERENCES cached_groups (account_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cached_group_members_account_user
  ON cached_group_members (account_id, user_id);

CREATE INDEX IF NOT EXISTS idx_cached_group_members_account_group
  ON cached_group_members (account_id, group_id);

CREATE TABLE IF NOT EXISTS cached_expenses (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  title TEXT NOT NULL,
  amount REAL NOT NULL,
  paid_by TEXT NOT NULL,
  notes TEXT,
  created_at TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, group_id)
    REFERENCES cached_groups (account_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cached_expenses_account_group_created
  ON cached_expenses (account_id, group_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cached_expenses_account_paid_by
  ON cached_expenses (account_id, paid_by);

CREATE TABLE IF NOT EXISTS cached_expense_splits (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL,
  expense_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  amount_owed REAL NOT NULL,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, expense_id)
    REFERENCES cached_expenses (account_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cached_expense_splits_account_expense
  ON cached_expense_splits (account_id, expense_id);

CREATE INDEX IF NOT EXISTS idx_cached_expense_splits_account_user
  ON cached_expense_splits (account_id, user_id);

CREATE TABLE IF NOT EXISTS cached_settlements (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  payer_id TEXT NOT NULL,
  receiver_id TEXT NOT NULL,
  amount REAL NOT NULL,
  settled_at TEXT NOT NULL,
  status TEXT NOT NULL,
  confirmed_at TEXT,
  confirmed_by TEXT,
  notes TEXT,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, group_id)
    REFERENCES cached_groups (account_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_cached_settlements_account_group_settled
  ON cached_settlements (account_id, group_id, settled_at DESC);

CREATE INDEX IF NOT EXISTS idx_cached_settlements_account_status
  ON cached_settlements (account_id, status);

CREATE INDEX IF NOT EXISTS idx_cached_settlements_account_parties
  ON cached_settlements (account_id, payer_id, receiver_id);

CREATE TABLE IF NOT EXISTS sync_metadata (
  account_id TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  last_synced_at TEXT NOT NULL,
  PRIMARY KEY (account_id, entity_key)
);
`;
