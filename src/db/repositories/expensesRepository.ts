import { getDatabase, runInTransaction } from "../database";
import type {
  CachedExpenseRow,
  CachedExpenseSplitRow,
  ClaimPendingExpenseResult,
  CompleteOfflineExpenseSyncInput,
  CompleteOfflineExpenseSyncResult,
  CreatePendingExpenseInput,
  CreatePendingExpenseResult,
  DeletePendingExpenseResult,
  ExpenseSyncStatus,
  RequeueClaimedExpenseResult,
  ResetStaleSyncingResult,
  SyncQueueExpenseWithSplits,
  UnsyncedExpenseSummary,
  UpsertExpenseInput,
  UpsertExpenseSplitInput
} from "../types";
import {
  assertAccountId,
  generateLocalId,
  isLocalPendingId,
  nowIso,
  runWithAccountWriteGuard,
  toSqliteNumber
} from "../utils";
import {
  enqueuePendingPushDispatchWithDb,
  isValidServerExpenseId
} from "./pushDispatchRepository";

const EXPENSE_COLUMNS = `
  account_id, id, group_id, title, amount, paid_by, notes,
  created_at, synced_at, sync_status, local_id, server_id, created_offline_at, sync_error
`;

const SPLIT_COLUMNS = `
  account_id, id, expense_id, user_id, amount_owed, synced_at, sync_status, local_id
`;

export async function upsertExpense(
  accountId: string,
  expense: UpsertExpenseInput
): Promise<void> {
  await upsertExpenses(accountId, [expense]);
}

export async function upsertExpenses(
  accountId: string,
  expenses: UpsertExpenseInput[]
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  if (expenses.length === 0) return;

  const defaultSyncedAt = nowIso();

  await runInTransaction(async (db) => {
    for (const e of expenses) {
      await db.runAsync(
        `INSERT INTO cached_expenses (
          account_id, id, group_id, title, amount, paid_by, notes, created_at, synced_at,
          sync_status, local_id, server_id, created_offline_at, sync_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id, id) DO UPDATE SET
          group_id = excluded.group_id,
          title = excluded.title,
          amount = excluded.amount,
          paid_by = excluded.paid_by,
          notes = COALESCE(excluded.notes, cached_expenses.notes),
          created_at = excluded.created_at,
          synced_at = excluded.synced_at,
          sync_status = excluded.sync_status,
          server_id = COALESCE(excluded.server_id, cached_expenses.server_id)
        WHERE cached_expenses.sync_status = 'synced';`,
        [
          scopedId,
          e.id,
          e.group_id,
          e.title,
          toSqliteNumber(e.amount),
          e.paid_by,
          e.notes ?? null,
          e.created_at,
          e.synced_at ?? defaultSyncedAt,
          e.sync_status ?? "synced",
          e.local_id ?? null,
          e.server_id ?? null,
          e.created_offline_at ?? null,
          e.sync_error ?? null
        ]
      );
    }
  });
}

/**
 * Atomically persists a new offline pending expense and its splits inside one SQLite transaction.
 * Validates that the group and all participants exist in the account's local cache.
 */
export async function createPendingExpenseWithSplits(
  accountId: string,
  input: CreatePendingExpenseInput
): Promise<CreatePendingExpenseResult> {
  const scopedId = assertAccountId(accountId);
  const trimmedTitle = input.title.trim();

  if (!trimmedTitle) {
    throw new Error("Expense title cannot be empty.");
  }
  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    throw new Error("Amount must be a positive number.");
  }
  if (!input.group_id) {
    throw new Error("A cached group must be selected.");
  }
  if (!input.paid_by) {
    throw new Error("Payer account ID is required.");
  }
  if (!input.splits || input.splits.length === 0) {
    throw new Error("At least one participant split is required.");
  }

  const expenseId = generateLocalId("local");
  const timestamp = nowIso();
  const normalizedNotes = input.notes?.trim() || null;
  const normalizedAmount = parseFloat(toSqliteNumber(input.amount).toFixed(2));

  return runWithAccountWriteGuard(scopedId, async () =>
    runInTransaction(async (db) => {
    const cachedGroup = await db.getFirstAsync<{ id: string }>(
      "SELECT id FROM cached_groups WHERE account_id = ? AND id = ?;",
      [scopedId, input.group_id]
    );
    if (!cachedGroup) {
      throw new Error("This group is not cached offline. Connect to sync the group first.");
    }

    const cachedMembers = await db.getAllAsync<{ user_id: string }>(
      "SELECT user_id FROM cached_group_members WHERE account_id = ? AND group_id = ?;",
      [scopedId, input.group_id]
    );
    if (cachedMembers.length === 0) {
      throw new Error(
        "Group members are not cached offline yet. Connect to sync group members first."
      );
    }

    const memberIds = new Set(cachedMembers.map((m) => m.user_id));
    if (!memberIds.has(input.paid_by)) {
      throw new Error("Current account is not a cached member of this group.");
    }
    for (const s of input.splits) {
      if (!memberIds.has(s.user_id)) {
        throw new Error("One or more selected participants are not cached members of this group.");
      }
      if (!Number.isFinite(s.amount_owed) || s.amount_owed < 0) {
        throw new Error("Invalid split amount.");
      }
    }

    await db.runAsync(
      `INSERT INTO cached_expenses (
        account_id, id, group_id, title, amount, paid_by, notes, created_at, synced_at,
        sync_status, local_id, server_id, created_offline_at, sync_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [
        scopedId,
        expenseId,
        input.group_id,
        trimmedTitle,
        normalizedAmount,
        input.paid_by,
        normalizedNotes,
        timestamp,
        timestamp,
        "pending",
        expenseId,
        null,
        timestamp,
        null
      ]
    );

    const createdSplits: CachedExpenseSplitRow[] = [];
    for (const s of input.splits) {
      const splitId = generateLocalId("local_split");
      const owed = parseFloat(toSqliteNumber(s.amount_owed).toFixed(2));
      await db.runAsync(
        `INSERT INTO cached_expense_splits (
          account_id, id, expense_id, user_id, amount_owed, synced_at, sync_status, local_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          scopedId,
          splitId,
          expenseId,
          s.user_id,
          owed,
          timestamp,
          "pending",
          splitId
        ]
      );
      createdSplits.push({
        account_id: scopedId,
        id: splitId,
        expense_id: expenseId,
        user_id: s.user_id,
        amount_owed: owed,
        synced_at: timestamp,
        sync_status: "pending",
        local_id: splitId
      });
    }

    return {
      expense: {
        account_id: scopedId,
        id: expenseId,
        group_id: input.group_id,
        title: trimmedTitle,
        amount: normalizedAmount,
        paid_by: input.paid_by,
        notes: normalizedNotes,
        created_at: timestamp,
        synced_at: timestamp,
        sync_status: "pending",
        local_id: expenseId,
        server_id: null,
        created_offline_at: timestamp,
        sync_error: null
      },
      splits: createdSplits
    };
    })
  );
}

export async function getExpensesForGroup(
  accountId: string,
  groupId: string
): Promise<CachedExpenseRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedExpenseRow>(
    `SELECT ${EXPENSE_COLUMNS}
     FROM cached_expenses
     WHERE account_id = ? AND group_id = ?
     ORDER BY created_at DESC;`,
    [scopedId, groupId]
  );
}

export async function getPendingExpensesForAccount(
  accountId: string
): Promise<CachedExpenseRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedExpenseRow>(
    `SELECT ${EXPENSE_COLUMNS}
     FROM cached_expenses
     WHERE account_id = ? AND sync_status != 'synced'
     ORDER BY created_at DESC;`,
    [scopedId]
  );
}

export async function getPendingExpensesForGroup(
  accountId: string,
  groupId: string
): Promise<CachedExpenseRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedExpenseRow>(
    `SELECT ${EXPENSE_COLUMNS}
     FROM cached_expenses
     WHERE account_id = ? AND group_id = ? AND sync_status != 'synced'
     ORDER BY created_at DESC;`,
    [scopedId, groupId]
  );
}

export async function countPendingExpensesForAccount(
  accountId: string
): Promise<number> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  const row = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) as count
     FROM cached_expenses
     WHERE account_id = ? AND sync_status != 'synced';`,
    [scopedId]
  );
  return row?.count ?? 0;
}

/**
 * Returns broken-down counts of unsynced offline expenses (`pending`, `syncing`, `failed`)
 * for an account. Propagates SQLite read failures rather than returning zero.
 */
export async function getUnsyncedExpenseSummaryForAccount(
  accountId: string
): Promise<UnsyncedExpenseSummary> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  const rows = await db.getAllAsync<{ sync_status: ExpenseSyncStatus; count: number }>(
    `SELECT sync_status, COUNT(*) as count
     FROM cached_expenses
     WHERE account_id = ? AND sync_status != 'synced'
     GROUP BY sync_status;`,
    [scopedId]
  );

  let pending = 0;
  let syncing = 0;
  let failed = 0;

  for (const row of rows) {
    const count = Number(row.count ?? 0);
    if (row.sync_status === "pending") {
      pending += count;
    } else if (row.sync_status === "syncing") {
      syncing += count;
    } else if (row.sync_status === "failed") {
      failed += count;
    }
  }

  return {
    total: pending + syncing + failed,
    pending,
    syncing,
    failed
  };
}

export async function getExpenseById(
  accountId: string,
  expenseId: string
): Promise<CachedExpenseRow | null> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getFirstAsync<CachedExpenseRow>(
    `SELECT ${EXPENSE_COLUMNS}
     FROM cached_expenses
     WHERE account_id = ? AND id = ?;`,
    [scopedId, expenseId]
  );
}

/**
 * Looks up a cached expense by either its current `id` or its original offline `local_id`.
 * Prefers exact `id` match over `local_id` match when resolving post-sync transitions.
 */
export async function getExpenseByIdOrLocalId(
  accountId: string,
  expenseIdOrLocalId: string
): Promise<CachedExpenseRow | null> {
  const scopedId = assertAccountId(accountId);
  const trimmed = expenseIdOrLocalId?.trim();
  if (!trimmed) return null;

  const db = await getDatabase();
  return db.getFirstAsync<CachedExpenseRow>(
    `SELECT ${EXPENSE_COLUMNS}
     FROM cached_expenses
     WHERE account_id = ? AND (id = ? OR local_id = ?)
     ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
     LIMIT 1;`,
    [scopedId, trimmed, trimmed, trimmed]
  );
}

function normalizeSyncError(errorMessage: string): string {
  const cleaned = errorMessage.replace(/\s+/g, " ").trim();
  if (!cleaned) return "Failed to synchronize offline expense.";
  return cleaned.length > 500 ? `${cleaned.slice(0, 497)}...` : cleaned;
}

/**
 * Retrieves unsynced offline expenses eligible for synchronization in chronological order,
 * along with their local splits. Does not mutate row state.
 */
export async function getSyncQueueExpensesForAccount(
  accountId: string,
  options?: { includeFailed?: boolean }
): Promise<SyncQueueExpenseWithSplits[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();
  const statusCondition = options?.includeFailed
    ? "sync_status IN ('pending', 'failed')"
    : "sync_status = 'pending'";

  const expenses = await db.getAllAsync<CachedExpenseRow>(
    `SELECT ${EXPENSE_COLUMNS}
     FROM cached_expenses
     WHERE account_id = ? AND ${statusCondition} AND server_id IS NULL
     ORDER BY COALESCE(created_offline_at, created_at) ASC, created_at ASC;`,
    [scopedId]
  );

  if (expenses.length === 0) return [];

  const expenseIds = expenses.map((e) => e.id);
  const placeholders = expenseIds.map(() => "?").join(", ");
  const splits = await db.getAllAsync<CachedExpenseSplitRow>(
    `SELECT ${SPLIT_COLUMNS}
     FROM cached_expense_splits
     WHERE account_id = ? AND expense_id IN (${placeholders});`,
    [scopedId, ...expenseIds]
  );

  const splitsByExpense = new Map<string, CachedExpenseSplitRow[]>();
  for (const s of splits) {
    const existing = splitsByExpense.get(s.expense_id);
    if (existing) {
      existing.push(s);
    } else {
      splitsByExpense.set(s.expense_id, [s]);
    }
  }

  return expenses.map((expense) => ({
    expense,
    splits: splitsByExpense.get(expense.id) ?? []
  }));
}

/**
 * Atomically transitions an unsynced expense and its splits from `pending` (or `failed` on retry)
 * into `syncing` inside `runInTransaction`, preventing concurrent deletes or duplicate claims.
 */
export async function claimPendingExpenseForSync(
  accountId: string,
  expenseId: string,
  options?: { allowFailedRetry?: boolean }
): Promise<ClaimPendingExpenseResult> {
  const scopedId = assertAccountId(accountId);
  const trimmedId = expenseId?.trim();
  if (!trimmedId) {
    return { claimed: false, reason: "NOT_FOUND", expense: null };
  }

  return runInTransaction(async (db) => {
    const existing = await db.getFirstAsync<CachedExpenseRow>(
      `SELECT ${EXPENSE_COLUMNS}
       FROM cached_expenses
       WHERE account_id = ? AND id = ?;`,
      [scopedId, trimmedId]
    );

    if (!existing) {
      return { claimed: false, reason: "NOT_FOUND", expense: null };
    }
    if (existing.sync_status === "synced" || existing.server_id !== null) {
      return { claimed: false, reason: "ALREADY_SYNCED", expense: existing };
    }
    if (existing.sync_status === "syncing") {
      return { claimed: false, reason: "ALREADY_SYNCING", expense: existing };
    }
    if (existing.sync_status === "failed" && !options?.allowFailedRetry) {
      return { claimed: false, reason: "INVALID_STATUS", expense: existing };
    }
    if (existing.sync_status !== "pending" && existing.sync_status !== "failed") {
      return { claimed: false, reason: "INVALID_STATUS", expense: existing };
    }

    const updateResult = await db.runAsync(
      `UPDATE cached_expenses
       SET sync_status = 'syncing',
           sync_error = NULL
       WHERE account_id = ?
         AND id = ?
         AND sync_status = ?
         AND server_id IS NULL;`,
      [scopedId, trimmedId, existing.sync_status]
    );

    if ((updateResult.changes ?? 0) === 0) {
      const latest = await db.getFirstAsync<CachedExpenseRow>(
        `SELECT ${EXPENSE_COLUMNS}
         FROM cached_expenses
         WHERE account_id = ? AND id = ?;`,
        [scopedId, trimmedId]
      );
      return {
        claimed: false,
        reason: latest?.sync_status === "syncing" ? "ALREADY_SYNCING" : "INVALID_STATUS",
        expense: latest ?? null
      };
    }

    await db.runAsync(
      `UPDATE cached_expense_splits
       SET sync_status = 'syncing'
       WHERE account_id = ? AND expense_id = ? AND sync_status != 'synced';`,
      [scopedId, trimmedId]
    );

    const claimedExpense = await db.getFirstAsync<CachedExpenseRow>(
      `SELECT ${EXPENSE_COLUMNS}
       FROM cached_expenses
       WHERE account_id = ? AND id = ?;`,
      [scopedId, trimmedId]
    );
    const claimedSplits = await db.getAllAsync<CachedExpenseSplitRow>(
      `SELECT ${SPLIT_COLUMNS}
       FROM cached_expense_splits
       WHERE account_id = ? AND expense_id = ?;`,
      [scopedId, trimmedId]
    );

    if (!claimedExpense) {
      return { claimed: false, reason: "NOT_FOUND", expense: null };
    }

    return {
      claimed: true,
      expense: claimedExpense,
      splits: claimedSplits
    };
  });
}

/**
 * Records a failed sync attempt for an unsynced local expense without altering its local ID.
 */
export async function markOfflineExpenseSyncFailed(
  accountId: string,
  expenseId: string,
  errorMessage: string
): Promise<CachedExpenseRow | null> {
  const scopedId = assertAccountId(accountId);
  const trimmedId = expenseId?.trim();
  if (!trimmedId) return null;

  const safeError = normalizeSyncError(errorMessage);

  return runInTransaction(async (db) => {
    await db.runAsync(
      `UPDATE cached_expenses
       SET sync_status = 'failed',
           sync_error = ?
       WHERE account_id = ?
         AND id = ?
         AND server_id IS NULL
         AND sync_status IN ('syncing', 'pending', 'failed');`,
      [safeError, scopedId, trimmedId]
    );

    await db.runAsync(
      `UPDATE cached_expense_splits
       SET sync_status = 'failed'
       WHERE account_id = ? AND expense_id = ? AND sync_status != 'synced';`,
      [scopedId, trimmedId]
    );

    return db.getFirstAsync<CachedExpenseRow>(
      `SELECT ${EXPENSE_COLUMNS}
       FROM cached_expenses
       WHERE account_id = ? AND id = ?;`,
      [scopedId, trimmedId]
    );
  });
}

/**
 * Atomically replaces a locally created (`local_...`) offline expense and its splits with
 * canonical server records inside one transaction, respecting FK constraints without ON UPDATE CASCADE.
 */
export async function completeOfflineExpenseSync(
  accountId: string,
  input: CompleteOfflineExpenseSyncInput
): Promise<CompleteOfflineExpenseSyncResult> {
  const scopedId = assertAccountId(accountId);
  const localExpenseId = input.localExpenseId?.trim();
  const serverExpenseId = input.serverExpense?.id?.trim();

  if (!localExpenseId) {
    throw new Error("A local expense ID is required to complete synchronization.");
  }
  if (!serverExpenseId) {
    throw new Error("A server expense ID is required to complete synchronization.");
  }
  if (!input.serverSplits || input.serverSplits.length === 0) {
    throw new Error("Server splits are required to complete synchronization.");
  }

  const syncedAt = input.syncedAt ?? nowIso();

  return runInTransaction(async (db) => {
    // 1. Validate local expense (or detect idempotent prior completion by local_id)
    const localRow = await db.getFirstAsync<CachedExpenseRow>(
      `SELECT ${EXPENSE_COLUMNS}
       FROM cached_expenses
       WHERE account_id = ? AND id = ?;`,
      [scopedId, localExpenseId]
    );

    if (!localRow) {
      const alreadySyncedRow = await db.getFirstAsync<CachedExpenseRow>(
        `SELECT ${EXPENSE_COLUMNS}
         FROM cached_expenses
         WHERE account_id = ? AND (id = ? OR local_id = ?) AND sync_status = 'synced'
         ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
         LIMIT 1;`,
        [scopedId, serverExpenseId, localExpenseId, serverExpenseId]
      );
      if (alreadySyncedRow) {
        if (isValidServerExpenseId(alreadySyncedRow.id)) {
          await enqueuePendingPushDispatchWithDb(db, scopedId, alreadySyncedRow.id);
        }
        const syncedSplits = await db.getAllAsync<CachedExpenseSplitRow>(
          `SELECT ${SPLIT_COLUMNS}
           FROM cached_expense_splits
           WHERE account_id = ? AND expense_id = ?;`,
          [scopedId, alreadySyncedRow.id]
        );
        return {
          completed: true,
          alreadySynced: true,
          expense: alreadySyncedRow,
          splits: syncedSplits
        };
      }
      return { completed: false, alreadySynced: false, expense: null, splits: [] };
    }

    if (localRow.sync_status === "synced" && localRow.id === serverExpenseId) {
      if (isValidServerExpenseId(serverExpenseId)) {
        await enqueuePendingPushDispatchWithDb(db, scopedId, serverExpenseId);
      }
      const syncedSplits = await db.getAllAsync<CachedExpenseSplitRow>(
        `SELECT ${SPLIT_COLUMNS}
         FROM cached_expense_splits
         WHERE account_id = ? AND expense_id = ?;`,
        [scopedId, serverExpenseId]
      );
      return {
        completed: true,
        alreadySynced: true,
        expense: localRow,
        splits: syncedSplits
      };
    }

    if (localRow.sync_status !== "syncing") {
      return {
        completed: false,
        alreadySynced: false,
        expense: localRow,
        splits: []
      };
    }

    // 2. Capture existing local split local_id mapping by user_id before replacement
    const localSplits = await db.getAllAsync<{
      id: string;
      user_id: string;
      local_id: string | null;
    }>(
      `SELECT id, user_id, local_id
       FROM cached_expense_splits
       WHERE account_id = ? AND expense_id = ?;`,
      [scopedId, localRow.id]
    );
    const localSplitQueueByUser = new Map<string, string[]>();
    for (const ls of localSplits) {
      const preservedLocalSplitId = ls.local_id ?? ls.id;
      const q = localSplitQueueByUser.get(ls.user_id);
      if (q) {
        q.push(preservedLocalSplitId);
      } else {
        localSplitQueueByUser.set(ls.user_id, [preservedLocalSplitId]);
      }
    }

    // 3. Insert or safely upsert the canonical server expense row first
    const resolvedLocalId = localRow.local_id ?? localRow.id;
    const resolvedOfflineAt = localRow.created_offline_at ?? localRow.created_at;
    const normalizedAmount = parseFloat(toSqliteNumber(input.serverExpense.amount).toFixed(2));
    const normalizedNotes = input.serverExpense.notes?.trim() || null;

    await db.runAsync(
      `INSERT INTO cached_expenses (
        account_id, id, group_id, title, amount, paid_by, notes, created_at, synced_at,
        sync_status, local_id, server_id, created_offline_at, sync_error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?, ?, NULL)
      ON CONFLICT (account_id, id) DO UPDATE SET
        group_id = excluded.group_id,
        title = excluded.title,
        amount = excluded.amount,
        paid_by = excluded.paid_by,
        notes = COALESCE(excluded.notes, cached_expenses.notes),
        created_at = excluded.created_at,
        synced_at = excluded.synced_at,
        sync_status = 'synced',
        local_id = COALESCE(cached_expenses.local_id, excluded.local_id),
        server_id = excluded.server_id,
        created_offline_at = COALESCE(cached_expenses.created_offline_at, excluded.created_offline_at),
        sync_error = NULL;`,
      [
        scopedId,
        serverExpenseId,
        input.serverExpense.group_id,
        input.serverExpense.title.trim(),
        normalizedAmount,
        input.serverExpense.paid_by,
        normalizedNotes,
        input.serverExpense.created_at,
        syncedAt,
        resolvedLocalId,
        serverExpenseId,
        resolvedOfflineAt
      ]
    );

    // 4. Replace canonical server splits for serverExpenseId
    await db.runAsync(
      "DELETE FROM cached_expense_splits WHERE account_id = ? AND expense_id = ?;",
      [scopedId, serverExpenseId]
    );

    for (const s of input.serverSplits) {
      const preservedLocalSplitId = localSplitQueueByUser.get(s.user_id)?.shift() ?? null;
      const owed = parseFloat(toSqliteNumber(s.amount_owed).toFixed(2));
      await db.runAsync(
        `INSERT INTO cached_expense_splits (
          account_id, id, expense_id, user_id, amount_owed, synced_at, sync_status, local_id
        ) VALUES (?, ?, ?, ?, ?, ?, 'synced', ?);`,
        [
          scopedId,
          s.id,
          serverExpenseId,
          s.user_id,
          owed,
          syncedAt,
          preservedLocalSplitId
        ]
      );
    }

    // 5. Delete old local splits and old local expense last (defense-in-depth with FK cascade)
    if (localRow.id !== serverExpenseId) {
      await db.runAsync(
        "DELETE FROM cached_expense_splits WHERE account_id = ? AND expense_id = ?;",
        [scopedId, localRow.id]
      );
      await db.runAsync(
        "DELETE FROM cached_expenses WHERE account_id = ? AND id = ?;",
        [scopedId, localRow.id]
      );
    }

    const finalExpense = await db.getFirstAsync<CachedExpenseRow>(
      `SELECT ${EXPENSE_COLUMNS}
       FROM cached_expenses
       WHERE account_id = ? AND id = ?;`,
      [scopedId, serverExpenseId]
    );
    const finalSplits = await db.getAllAsync<CachedExpenseSplitRow>(
      `SELECT ${SPLIT_COLUMNS}
       FROM cached_expense_splits
       WHERE account_id = ? AND expense_id = ?;`,
      [scopedId, serverExpenseId]
    );

    if (isValidServerExpenseId(serverExpenseId)) {
      await enqueuePendingPushDispatchWithDb(db, scopedId, serverExpenseId);
    }

    return {
      completed: true,
      alreadySynced: false,
      expense: finalExpense ?? null,
      splits: finalSplits
    };
  });
}

/**
 * Resets stale `syncing` rows left by an interrupted app session back to `pending`.
 * Preserves local IDs, `created_offline_at`, and any recorded metadata.
 * Should only be called during controlled initialization before launching a sync worker.
 */
export async function resetStaleSyncingExpenses(
  accountId: string,
  activeExpenseIds: string[] = []
): Promise<ResetStaleSyncingResult> {
  const scopedId = assertAccountId(accountId);
  const excludedIds = Array.from(
    new Set(activeExpenseIds.map((id) => id.trim()).filter(Boolean))
  );

  return runInTransaction(async (db) => {
    const excludeClause =
      excludedIds.length > 0
        ? ` AND id NOT IN (${excludedIds.map(() => "?").join(", ")})`
        : "";
    const params = [scopedId, ...excludedIds];

    const staleRows = await db.getAllAsync<{ id: string }>(
      `SELECT id
       FROM cached_expenses
       WHERE account_id = ?
         AND sync_status = 'syncing'
         AND server_id IS NULL${excludeClause};`,
      params
    );

    if (staleRows.length === 0) {
      return { resetCount: 0, resetExpenseIds: [] };
    }

    const staleIds = staleRows.map((r) => r.id);
    const stalePlaceholders = staleIds.map(() => "?").join(", ");

    await db.runAsync(
      `UPDATE cached_expenses
       SET sync_status = 'pending'
       WHERE account_id = ?
         AND id IN (${stalePlaceholders})
         AND sync_status = 'syncing'
         AND server_id IS NULL;`,
      [scopedId, ...staleIds]
    );

    await db.runAsync(
      `UPDATE cached_expense_splits
       SET sync_status = 'pending'
       WHERE account_id = ?
         AND expense_id IN (${stalePlaceholders})
         AND sync_status = 'syncing';`,
      [scopedId, ...staleIds]
    );

    return {
      resetCount: staleIds.length,
      resetExpenseIds: staleIds
    };
  });
}

/**
 * Reverts a single claimed `syncing` expense and its splits back to `pending` after a
 * transient failure (network drop, timeout, auth expiry, or SQLite completion retry).
 * Never overwrites `synced`, `failed`, or rows with a `server_id`.
 */
export async function requeueClaimedExpenseToPending(
  accountId: string,
  expenseId: string,
  optionalNote?: string
): Promise<RequeueClaimedExpenseResult> {
  const scopedId = assertAccountId(accountId);
  const trimmedId = expenseId?.trim();
  if (!trimmedId) {
    return { requeued: false, reason: "NOT_FOUND", expense: null };
  }

  return runInTransaction(async (db) => {
    const existing = await db.getFirstAsync<CachedExpenseRow>(
      `SELECT ${EXPENSE_COLUMNS}
       FROM cached_expenses
       WHERE account_id = ? AND id = ?;`,
      [scopedId, trimmedId]
    );

    if (!existing) {
      return { requeued: false, reason: "NOT_FOUND", expense: null };
    }

    if (existing.sync_status === "synced" || existing.server_id !== null) {
      return { requeued: false, reason: "ALREADY_SYNCED", expense: existing };
    }

    if (existing.sync_status !== "syncing") {
      return { requeued: false, reason: "NOT_SYNCING", expense: existing };
    }

    const updateRes =
      optionalNote !== undefined
        ? await db.runAsync(
            `UPDATE cached_expenses
             SET sync_status = 'pending',
                 sync_error = ?
             WHERE account_id = ?
               AND id = ?
               AND sync_status = 'syncing'
               AND server_id IS NULL;`,
            [optionalNote.trim() ? normalizeSyncError(optionalNote) : null, scopedId, trimmedId]
          )
        : await db.runAsync(
            `UPDATE cached_expenses
             SET sync_status = 'pending'
             WHERE account_id = ?
               AND id = ?
               AND sync_status = 'syncing'
               AND server_id IS NULL;`,
            [scopedId, trimmedId]
          );

    if ((updateRes.changes ?? 0) === 0) {
      const latest = await db.getFirstAsync<CachedExpenseRow>(
        `SELECT ${EXPENSE_COLUMNS}
         FROM cached_expenses
         WHERE account_id = ? AND id = ?;`,
        [scopedId, trimmedId]
      );
      return {
        requeued: false,
        reason:
          latest && (latest.sync_status === "synced" || latest.server_id !== null)
            ? "ALREADY_SYNCED"
            : "NOT_SYNCING",
        expense: latest ?? null
      };
    }

    await db.runAsync(
      `UPDATE cached_expense_splits
       SET sync_status = 'pending'
       WHERE account_id = ?
         AND expense_id = ?
         AND sync_status = 'syncing';`,
      [scopedId, trimmedId]
    );

    const updated = await db.getFirstAsync<CachedExpenseRow>(
      `SELECT ${EXPENSE_COLUMNS}
       FROM cached_expenses
       WHERE account_id = ? AND id = ?;`,
      [scopedId, trimmedId]
    );

    return {
      requeued: true,
      reason: "REQUEUED",
      expense: updated ?? existing
    };
  });
}

/**
 * Atomically deletes a cached expense and its splits for the given account.
 * Used for cache cleanup after a verified remote deletion.
 */
export async function deleteExpenseById(
  accountId: string,
  expenseId: string
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const trimmedExpenseId = expenseId?.trim();
  if (!trimmedExpenseId) return;

  await runInTransaction(async (db) => {
    await db.runAsync(
      "DELETE FROM cached_expense_splits WHERE account_id = ? AND expense_id = ?;",
      [scopedId, trimmedExpenseId]
    );
    await db.runAsync(
      "DELETE FROM cached_expenses WHERE account_id = ? AND id = ?;",
      [scopedId, trimmedExpenseId]
    );
  });
}

/**
 * Atomically deletes an unsynchronized local pending or failed expense and its splits.
 * Verifies account ownership, creator (`paid_by`), `sync_status IN ('pending', 'failed')`,
 * absence of a `server_id`, and a `local_...` ID inside a single transaction.
 * Rejects `syncing` with `SYNC_IN_PROGRESS` and `synced` with `ALREADY_SYNCED`.
 */
export async function deletePendingExpenseWithSplits(
  accountId: string,
  expenseId: string
): Promise<DeletePendingExpenseResult> {
  const scopedId = assertAccountId(accountId);
  const trimmedExpenseId = expenseId?.trim();

  if (!trimmedExpenseId || !isLocalPendingId(trimmedExpenseId)) {
    return {
      deleted: false,
      code: "INVALID_ID",
      deletedSplitsCount: 0,
      error: "Only unsynchronized local pending expenses can be deleted locally."
    };
  }

  return runInTransaction(async (db) => {
    const existing = await db.getFirstAsync<{
      id: string;
      paid_by: string;
      sync_status: ExpenseSyncStatus;
      server_id: string | null;
    }>(
      `SELECT id, paid_by, sync_status, server_id
       FROM cached_expenses
       WHERE account_id = ? AND (id = ? OR local_id = ?)
       ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
       LIMIT 1;`,
      [scopedId, trimmedExpenseId, trimmedExpenseId, trimmedExpenseId]
    );

    if (!existing) {
      return {
        deleted: false,
        code: "NOT_FOUND",
        deletedSplitsCount: 0,
        error: "Pending expense was not found on this device."
      };
    }

    if (existing.paid_by !== scopedId) {
      return {
        deleted: false,
        code: "UNAUTHORIZED",
        deletedSplitsCount: 0,
        error: "You can only delete expenses that you created."
      };
    }

    if (existing.sync_status === "syncing") {
      return {
        deleted: false,
        code: "SYNC_IN_PROGRESS",
        deletedSplitsCount: 0,
        error: "This expense is currently syncing. Wait a moment and try again."
      };
    }

    if (
      (existing.sync_status !== "pending" && existing.sync_status !== "failed") ||
      existing.server_id !== null ||
      !isLocalPendingId(existing.id)
    ) {
      return {
        deleted: false,
        code: "ALREADY_SYNCED",
        deletedSplitsCount: 0,
        error: "This expense has already been synchronized and cannot be deleted locally."
      };
    }

    const splitsRes = await db.runAsync(
      `DELETE FROM cached_expense_splits
       WHERE account_id = ? AND expense_id = ?;`,
      [scopedId, existing.id]
    );

    const expenseRes = await db.runAsync(
      `DELETE FROM cached_expenses
       WHERE account_id = ?
         AND id = ?
         AND paid_by = ?
         AND sync_status IN ('pending', 'failed')
         AND server_id IS NULL;`,
      [scopedId, existing.id, scopedId]
    );

    if ((expenseRes.changes ?? 0) === 0) {
      return {
        deleted: false,
        code: "ALREADY_SYNCED",
        deletedSplitsCount: 0,
        error: "Pending expense could not be deleted because its sync state changed."
      };
    }

    return {
      deleted: true,
      code: "DELETED",
      deletedSplitsCount: splitsRes.changes ?? 0,
      error: null
    };
  });
}

export async function replaceExpenseSplits(
  accountId: string,
  expenseId: string,
  splits: UpsertExpenseSplitInput[]
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const defaultSyncedAt = nowIso();

  await runInTransaction(async (db) => {
    await db.runAsync(
      "DELETE FROM cached_expense_splits WHERE account_id = ? AND expense_id = ? AND sync_status = 'synced';",
      [scopedId, expenseId]
    );

    for (const s of splits) {
      await db.runAsync(
        `INSERT INTO cached_expense_splits (
          account_id, id, expense_id, user_id, amount_owed, synced_at, sync_status, local_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id, id) DO UPDATE SET
          expense_id = excluded.expense_id,
          user_id = excluded.user_id,
          amount_owed = excluded.amount_owed,
          synced_at = excluded.synced_at
        WHERE cached_expense_splits.sync_status = 'synced';`,
        [
          scopedId,
          s.id,
          expenseId,
          s.user_id,
          toSqliteNumber(s.amount_owed),
          s.synced_at ?? defaultSyncedAt,
          s.sync_status ?? "synced",
          s.local_id ?? null
        ]
      );
    }
  });
}

export async function getSplitsForExpense(
  accountId: string,
  expenseId: string
): Promise<CachedExpenseSplitRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedExpenseSplitRow>(
    `SELECT ${SPLIT_COLUMNS}
     FROM cached_expense_splits
     WHERE account_id = ? AND expense_id = ?;`,
    [scopedId, expenseId]
  );
}

export async function getSplitsForGroup(
  accountId: string,
  groupId: string
): Promise<CachedExpenseSplitRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedExpenseSplitRow>(
    `SELECT s.account_id, s.id, s.expense_id, s.user_id, s.amount_owed, s.synced_at, s.sync_status, s.local_id
     FROM cached_expense_splits s
     INNER JOIN cached_expenses e
       ON e.account_id = s.account_id AND e.id = s.expense_id
     WHERE s.account_id = ? AND e.group_id = ?;`,
    [scopedId, groupId]
  );
}

export async function getPendingSplitsForAccount(
  accountId: string
): Promise<CachedExpenseSplitRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedExpenseSplitRow>(
    `SELECT ${SPLIT_COLUMNS}
     FROM cached_expense_splits
     WHERE account_id = ? AND sync_status != 'synced';`,
    [scopedId]
  );
}

export async function getPendingSplitsForGroup(
  accountId: string,
  groupId: string
): Promise<CachedExpenseSplitRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedExpenseSplitRow>(
    `SELECT s.account_id, s.id, s.expense_id, s.user_id, s.amount_owed, s.synced_at, s.sync_status, s.local_id
     FROM cached_expense_splits s
     INNER JOIN cached_expenses e
       ON e.account_id = s.account_id AND e.id = s.expense_id
     WHERE s.account_id = ? AND e.group_id = ? AND s.sync_status != 'synced';`,
    [scopedId, groupId]
  );
}

export async function getAllExpensesForAccount(
  accountId: string
): Promise<CachedExpenseRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedExpenseRow>(
    `SELECT ${EXPENSE_COLUMNS}
     FROM cached_expenses
     WHERE account_id = ?
     ORDER BY created_at DESC;`,
    [scopedId]
  );
}

export async function getAllSplitsForAccount(
  accountId: string
): Promise<CachedExpenseSplitRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedExpenseSplitRow>(
    `SELECT ${SPLIT_COLUMNS}
     FROM cached_expense_splits
     WHERE account_id = ?;`,
    [scopedId]
  );
}

export async function upsertSplitsBatch(
  accountId: string,
  splits: UpsertExpenseSplitInput[]
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  if (splits.length === 0) return;

  const defaultSyncedAt = nowIso();

  await runInTransaction(async (db) => {
    for (const s of splits) {
      await db.runAsync(
        `INSERT INTO cached_expense_splits (
          account_id, id, expense_id, user_id, amount_owed, synced_at, sync_status, local_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id, id) DO UPDATE SET
          expense_id = excluded.expense_id,
          user_id = excluded.user_id,
          amount_owed = excluded.amount_owed,
          synced_at = excluded.synced_at
        WHERE cached_expense_splits.sync_status = 'synced';`,
        [
          scopedId,
          s.id,
          s.expense_id,
          s.user_id,
          toSqliteNumber(s.amount_owed),
          s.synced_at ?? defaultSyncedAt,
          s.sync_status ?? "synced",
          s.local_id ?? null
        ]
      );
    }
  });
}
