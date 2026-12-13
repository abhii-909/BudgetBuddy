import type { SQLiteDatabase } from "expo-sqlite";
import { getDatabase, runInTransaction } from "../database";
import type { PendingPushDispatchRow } from "../types";
import { assertAccountId, isLocalPendingId, nowIso } from "../utils";

const PUSH_DISPATCH_COLUMNS = `
  account_id, expense_id, status, attempt_count, next_retry_at, last_error, created_at, updated_at
`;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeDispatchError(message: string | null | undefined): string | null {
  const trimmed = message?.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 240);
}

export function isValidServerExpenseId(expenseId: string | null | undefined): boolean {
  const trimmed = expenseId?.trim();
  if (!trimmed || isLocalPendingId(trimmed)) return false;
  return UUID_REGEX.test(trimmed);
}

/**
 * Inserts a durable push dispatch row inside an active SQLite transaction.
 * Duplicate `(account_id, expense_id)` entries are ignored cleanly (`ON CONFLICT DO NOTHING`).
 * Rejects local `local_...` IDs and non-UUID IDs.
 */
export async function enqueuePendingPushDispatchWithDb(
  db: SQLiteDatabase,
  accountId: string,
  expenseId: string
): Promise<{ enqueued: boolean }> {
  const scopedId = assertAccountId(accountId);
  const trimmedExpenseId = expenseId?.trim() ?? "";

  if (!isValidServerExpenseId(trimmedExpenseId)) {
    throw new Error("Only valid server expense UUIDs can be queued for push notification dispatch.");
  }

  const now = nowIso();
  const res = await db.runAsync(
    `INSERT INTO pending_push_dispatches (
      account_id, expense_id, status, attempt_count, next_retry_at, last_error, created_at, updated_at
    ) VALUES (?, ?, 'pending', 0, NULL, NULL, ?, ?)
    ON CONFLICT (account_id, expense_id) DO NOTHING;`,
    [scopedId, trimmedExpenseId, now, now]
  );

  return { enqueued: (res.changes ?? 0) > 0 };
}

/**
 * Queues a server-committed expense for durable push notification dispatch in SQLite.
 */
export async function enqueuePendingPushDispatch(
  accountId: string,
  expenseId: string
): Promise<{ enqueued: boolean }> {
  const scopedId = assertAccountId(accountId);
  return runInTransaction((db) =>
    enqueuePendingPushDispatchWithDb(db, scopedId, expenseId)
  );
}

export async function getAllPushDispatchesForAccount(
  accountId: string
): Promise<PendingPushDispatchRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();
  return db.getAllAsync<PendingPushDispatchRow>(
    `SELECT ${PUSH_DISPATCH_COLUMNS}
     FROM pending_push_dispatches
     WHERE account_id = ?
     ORDER BY created_at ASC;`,
    [scopedId]
  );
}

export async function getDuePendingPushDispatchesForAccount(
  accountId: string,
  options?: { limit?: number; nowIsoOverride?: string; targetExpenseId?: string }
): Promise<PendingPushDispatchRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();
  const cutoffIso = options?.nowIsoOverride ?? nowIso();
  const limit =
    typeof options?.limit === "number" && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(100, Math.floor(options.limit)))
      : 25;

  if (options?.targetExpenseId?.trim()) {
    return db.getAllAsync<PendingPushDispatchRow>(
      `SELECT ${PUSH_DISPATCH_COLUMNS}
       FROM pending_push_dispatches
       WHERE account_id = ?
         AND expense_id = ?
         AND status = 'pending'
         AND (next_retry_at IS NULL OR next_retry_at <= ?)
       LIMIT 1;`,
      [scopedId, options.targetExpenseId.trim(), cutoffIso]
    );
  }

  return db.getAllAsync<PendingPushDispatchRow>(
    `SELECT ${PUSH_DISPATCH_COLUMNS}
     FROM pending_push_dispatches
     WHERE account_id = ?
       AND status = 'pending'
       AND (next_retry_at IS NULL OR next_retry_at <= ?)
     ORDER BY created_at ASC
     LIMIT ?;`,
    [scopedId, cutoffIso, limit]
  );
}

export async function claimPushDispatchForProcessing(
  accountId: string,
  expenseId: string
): Promise<PendingPushDispatchRow | null> {
  const scopedId = assertAccountId(accountId);
  const trimmedExpenseId = expenseId?.trim();
  if (!trimmedExpenseId) return null;

  return runInTransaction(async (db) => {
    const existing = await db.getFirstAsync<PendingPushDispatchRow>(
      `SELECT ${PUSH_DISPATCH_COLUMNS}
       FROM pending_push_dispatches
       WHERE account_id = ? AND expense_id = ?;`,
      [scopedId, trimmedExpenseId]
    );
    if (!existing || existing.status !== "pending") {
      return null;
    }

    const updatedAt = nowIso();
    const res = await db.runAsync(
      `UPDATE pending_push_dispatches
       SET status = 'processing',
           updated_at = ?
       WHERE account_id = ?
         AND expense_id = ?
         AND status = 'pending';`,
      [updatedAt, scopedId, trimmedExpenseId]
    );
    if ((res.changes ?? 0) === 0) {
      return null;
    }

    return {
      ...existing,
      status: "processing",
      updated_at: updatedAt
    };
  });
}

export async function markPushDispatchCompleted(
  accountId: string,
  expenseId: string
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const trimmedExpenseId = expenseId?.trim();
  if (!trimmedExpenseId) return;

  await runInTransaction(async (db) => {
    await db.runAsync(
      `UPDATE pending_push_dispatches
       SET status = 'completed',
           next_retry_at = NULL,
           last_error = NULL,
           updated_at = ?
       WHERE account_id = ?
         AND expense_id = ?
         AND status IN ('pending', 'processing');`,
      [nowIso(), scopedId, trimmedExpenseId]
    );
  });
}

export async function markPushDispatchRetryable(
  accountId: string,
  expenseId: string,
  attemptCount: number,
  nextRetryAtIso: string,
  lastError: string | null
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const trimmedExpenseId = expenseId?.trim();
  if (!trimmedExpenseId) return;

  await runInTransaction(async (db) => {
    await db.runAsync(
      `UPDATE pending_push_dispatches
       SET status = 'pending',
           attempt_count = ?,
           next_retry_at = ?,
           last_error = ?,
           updated_at = ?
       WHERE account_id = ?
         AND expense_id = ?
         AND status IN ('pending', 'processing');`,
      [attemptCount, nextRetryAtIso, normalizeDispatchError(lastError), nowIso(), scopedId, trimmedExpenseId]
    );
  });
}

export async function markPushDispatchFailedPermanent(
  accountId: string,
  expenseId: string,
  attemptCount: number,
  lastError: string | null
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const trimmedExpenseId = expenseId?.trim();
  if (!trimmedExpenseId) return;

  await runInTransaction(async (db) => {
    await db.runAsync(
      `UPDATE pending_push_dispatches
       SET status = 'failed',
           attempt_count = ?,
           next_retry_at = NULL,
           last_error = ?,
           updated_at = ?
       WHERE account_id = ?
         AND expense_id = ?
         AND status IN ('pending', 'processing');`,
      [attemptCount, normalizeDispatchError(lastError), nowIso(), scopedId, trimmedExpenseId]
    );
  });
}

export async function requeueProcessingPushDispatch(
  accountId: string,
  expenseId: string,
  optionalNote?: string
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const trimmedExpenseId = expenseId?.trim();
  if (!trimmedExpenseId) return;

  await runInTransaction(async (db) => {
    if (optionalNote !== undefined) {
      await db.runAsync(
        `UPDATE pending_push_dispatches
         SET status = 'pending',
             last_error = ?,
             updated_at = ?
         WHERE account_id = ?
           AND expense_id = ?
           AND status = 'processing';`,
        [normalizeDispatchError(optionalNote), nowIso(), scopedId, trimmedExpenseId]
      );
      return;
    }

    await db.runAsync(
      `UPDATE pending_push_dispatches
       SET status = 'pending',
           updated_at = ?
       WHERE account_id = ?
         AND expense_id = ?
         AND status = 'processing';`,
      [nowIso(), scopedId, trimmedExpenseId]
    );
  });
}
