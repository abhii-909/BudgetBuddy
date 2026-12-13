import type { SQLiteDatabase } from "expo-sqlite";
import { LATEST_SCHEMA_VERSION, V1_SCHEMA_STATEMENTS } from "./schema";
import type { SchemaMigrationRecord } from "./types";

export type DatabaseMigration = {
  version: number;
  name: string;
  up: (db: SQLiteDatabase) => Promise<void>;
};

/**
 * Ordered list of schema migrations.
 * Future migrations should be appended with strictly increasing version numbers.
 */
export const MIGRATIONS: DatabaseMigration[] = [
  {
    version: 1,
    name: "initial_offline_cache_schema",
    up: async (db) => {
      await db.execAsync(V1_SCHEMA_STATEMENTS);
    }
  },
  {
    version: 2,
    name: "add_pending_expense_sync_metadata",
    up: async (db) => {
      await db.execAsync(`
        ALTER TABLE cached_expenses ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'synced';
        ALTER TABLE cached_expenses ADD COLUMN local_id TEXT;
        ALTER TABLE cached_expenses ADD COLUMN server_id TEXT;
        ALTER TABLE cached_expenses ADD COLUMN created_offline_at TEXT;
        ALTER TABLE cached_expenses ADD COLUMN sync_error TEXT;

        CREATE INDEX IF NOT EXISTS idx_cached_expenses_account_sync_status
          ON cached_expenses (account_id, sync_status);

        ALTER TABLE cached_expense_splits ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'synced';
        ALTER TABLE cached_expense_splits ADD COLUMN local_id TEXT;
      `);
    }
  },
  {
    version: 3,
    name: "add_sync_hardening_indexes",
    up: async (db) => {
      await db.execAsync(`
        CREATE INDEX IF NOT EXISTS idx_cached_expenses_account_local_id
          ON cached_expenses (account_id, local_id)
          WHERE local_id IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_cached_expense_splits_account_sync_status
          ON cached_expense_splits (account_id, sync_status);
      `);
    }
  },
  {
    version: 4,
    name: "add_pending_push_dispatches_queue",
    up: async (db) => {
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS pending_push_dispatches (
          account_id TEXT NOT NULL,
          expense_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'failed', 'completed')),
          attempt_count INTEGER NOT NULL DEFAULT 0,
          next_retry_at TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (account_id, expense_id)
        );

        CREATE INDEX IF NOT EXISTS idx_pending_push_dispatches_account_status_retry
          ON pending_push_dispatches (account_id, status, next_retry_at);
      `);
    }
  }
];

export async function getUserSchemaVersion(db: SQLiteDatabase): Promise<number> {
  const row = await db.getFirstAsync<{ user_version: number }>("PRAGMA user_version;");
  return row?.user_version ?? 0;
}

export async function getAppliedMigrations(
  db: SQLiteDatabase
): Promise<SchemaMigrationRecord[]> {
  try {
    return await db.getAllAsync<SchemaMigrationRecord>(
      "SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC;"
    );
  } catch {
    return [];
  }
}

/**
 * Runs pending versioned migrations safely inside transactions.
 * Existing data is preserved across upgrades and repeated initializations are idempotent.
 */
export async function runMigrations(db: SQLiteDatabase): Promise<number> {
  const currentVersion = await getUserSchemaVersion(db);

  if (currentVersion >= LATEST_SCHEMA_VERSION) {
    return currentVersion;
  }

  const pendingMigrations = MIGRATIONS.filter((m) => m.version > currentVersion).sort(
    (a, b) => a.version - b.version
  );

  let activeVersion = currentVersion;

  for (const migration of pendingMigrations) {
    const appliedAt = new Date().toISOString();

    await db.withTransactionAsync(async () => {
      await migration.up(db);
      await db.runAsync(
        "INSERT OR REPLACE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?);",
        [migration.version, migration.name, appliedAt]
      );
      await db.execAsync(`PRAGMA user_version = ${migration.version};`);
    });

    activeVersion = migration.version;

    if (__DEV__) {
      console.log(
        `[SQLite] Applied migration v${migration.version} (${migration.name})`
      );
    }
  }

  return activeVersion;
}
