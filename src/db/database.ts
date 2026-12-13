import { openDatabaseAsync, type SQLiteDatabase } from "expo-sqlite";
import { Platform } from "react-native";
import { getUserSchemaVersion, runMigrations } from "./migrations";
import { DATABASE_NAME } from "./schema";
import type { DatabaseInitState } from "./types";

let sharedDb: SQLiteDatabase | null = null;
let initPromise: Promise<SQLiteDatabase> | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();

let initState: DatabaseInitState = {
  initialized: false,
  schemaVersion: 0,
  error: null
};

async function configureConnection(db: SQLiteDatabase): Promise<void> {
  // Enable foreign-key constraint enforcement on every connection
  await db.execAsync("PRAGMA foreign_keys = ON;");

  // WAL improves concurrency and crash resilience on Android/iOS
  if (Platform.OS !== "web") {
    try {
      await db.execAsync("PRAGMA journal_mode = WAL;");
    } catch (err) {
      if (__DEV__) {
        console.warn("[SQLite] Could not set WAL journal mode:", err);
      }
    }
  }
}

/**
 * Initializes the shared SQLite database connection and applies pending migrations.
 * Safe to call repeatedly; concurrent calls share the same initialization promise.
 */
export async function initDatabase(): Promise<SQLiteDatabase | null> {
  if (sharedDb && initState.initialized) {
    return sharedDb;
  }

  if (!initPromise) {
    initPromise = (async () => {
      const start = Date.now();
      const db = await openDatabaseAsync(DATABASE_NAME);

      try {
        await configureConnection(db);
        const version = await runMigrations(db);
        const verifiedVersion = await getUserSchemaVersion(db);

        // Recover stale `syncing` rows from any prior interrupted app session before DB consumers run.
        await db.withTransactionAsync(async () => {
          await db.runAsync(
            `UPDATE cached_expense_splits
             SET sync_status = 'pending'
             WHERE sync_status = 'syncing'
               AND EXISTS (
                 SELECT 1 FROM cached_expenses e
                 WHERE e.account_id = cached_expense_splits.account_id
                   AND e.id = cached_expense_splits.expense_id
                   AND e.sync_status = 'syncing'
                   AND e.server_id IS NULL
               );`
          );
          await db.runAsync(
            `UPDATE cached_expenses
             SET sync_status = 'pending'
             WHERE sync_status = 'syncing' AND server_id IS NULL;`
          );
          await db.runAsync(
            `UPDATE pending_push_dispatches
             SET status = 'pending',
                 updated_at = ?
             WHERE status = 'processing';`,
            [new Date().toISOString()]
          );
        });

        sharedDb = db;
        initState = {
          initialized: true,
          schemaVersion: verifiedVersion || version,
          error: null
        };

        if (__DEV__) {
          console.log(
            `[SQLite] Database ready (v${initState.schemaVersion}) in ${Date.now() - start}ms`
          );
        }

        return db;
      } catch (err) {
        await db.closeAsync().catch(() => {});
        throw err;
      }
    })();
  }

  try {
    return await initPromise;
  } catch (err: any) {
    const message = err?.message || "Failed to initialize SQLite database.";
    initState = {
      initialized: false,
      schemaVersion: 0,
      error: message
    };
    initPromise = null;
    sharedDb = null;
    console.error("[SQLite] Initialization failed:", err);
    return null;
  }
}

/**
 * Returns the initialized shared SQLite database, throwing if initialization failed.
 */
export async function getDatabase(): Promise<SQLiteDatabase> {
  const db = await initDatabase();
  if (!db) {
    throw new Error(initState.error || "SQLite database is unavailable.");
  }
  return db;
}

export function getDatabaseInitState(): DatabaseInitState {
  return { ...initState };
}

export function isDatabaseAvailable(): boolean {
  return initState.initialized && sharedDb !== null;
}

/**
 * Awaits database initialization readiness safely without re-trying after a failed init.
 * Joins any in-flight initialization started by RootLayout before callers query SQLite.
 */
export async function ensureDatabaseReady(): Promise<boolean> {
  if (sharedDb && initState.initialized) {
    return true;
  }
  if (initPromise) {
    const db = await initDatabase();
    return Boolean(db && initState.initialized);
  }
  if (initState.error) {
    return false;
  }
  const db = await initDatabase();
  return Boolean(db && initState.initialized);
}

/**
 * Serializes write transactions onto a sequential queue to prevent interleaved
 * async statements when using `withTransactionAsync`.
 */
export async function runInTransaction<T>(
  task: (db: SQLiteDatabase) => Promise<T>
): Promise<T> {
  const db = await getDatabase();

  const run = async (): Promise<T> => {
    let result!: T;
    await db.withTransactionAsync(async () => {
      result = await task(db);
    });
    return result;
  };

  const next = writeQueue.then(run, run);
  writeQueue = next.then(
    () => undefined,
    () => undefined
  );

  return next;
}

export async function closeDatabase(): Promise<void> {
  const dbToClose = sharedDb;
  sharedDb = null;
  initPromise = null;
  initState = {
    initialized: false,
    schemaVersion: 0,
    error: null
  };

  if (dbToClose) {
    await dbToClose.closeAsync();
  }
}
