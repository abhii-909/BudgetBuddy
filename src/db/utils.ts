import * as Crypto from "expo-crypto";
import { runInTransaction } from "./database";
import type { ExpenseSyncStatus } from "./types";

export function nowIso(): string {
  return new Date().toISOString();
}

export function generateLocalId(prefix: "local" | "local_split" = "local"): string {
  return `${prefix}_${Crypto.randomUUID()}`;
}

export function isLocalPendingId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith("local_");
}

export function isUnsyncedExpenseStatus(
  status: ExpenseSyncStatus | null | undefined
): boolean {
  return status === "pending" || status === "syncing" || status === "failed";
}

export function isDeletableOfflineExpenseStatus(
  status: ExpenseSyncStatus | null | undefined
): boolean {
  return status === "pending" || status === "failed";
}

export function assertAccountId(accountId: string): string {
  const trimmed = accountId?.trim();
  if (!trimmed) {
    throw new Error("A valid accountId is required for scoped local database access.");
  }
  return trimmed;
}

export function buildPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

export function toSqliteNumber(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Account-scoped logout write fence & in-flight expense creation tracker.
 * Prevents new local/online expense writes once logout starts, lets already
 * in-progress writes settle before checking unsynced counts, and blocks
 * `clearAccountData` if any unsynced expense remains.
 */
const blockedLogoutAccounts = new Map<string, number>();
const activeAccountWrites = new Map<string, Set<Promise<unknown>>>();

export function beginBlockedAccountLogout(accountId: string): void {
  const scopedId = assertAccountId(accountId);
  blockedLogoutAccounts.set(scopedId, (blockedLogoutAccounts.get(scopedId) ?? 0) + 1);
}

export function endBlockedAccountLogout(accountId: string): void {
  const scopedId = assertAccountId(accountId);
  const current = blockedLogoutAccounts.get(scopedId) ?? 0;
  if (current <= 1) {
    blockedLogoutAccounts.delete(scopedId);
  } else {
    blockedLogoutAccounts.set(scopedId, current - 1);
  }
}

export function isAccountWriteBlockedForLogout(accountId: string): boolean {
  const trimmed = accountId?.trim();
  if (!trimmed) return false;
  return (blockedLogoutAccounts.get(trimmed) ?? 0) > 0;
}

export function runWithAccountWriteGuard<T>(
  accountId: string,
  task: () => Promise<T>,
  blockedMessage = "Sign-out is currently in progress. Please wait before creating an expense."
): Promise<T> {
  const scopedId = assertAccountId(accountId);
  if (isAccountWriteBlockedForLogout(scopedId)) {
    return Promise.reject(new Error(blockedMessage));
  }

  let activeSet = activeAccountWrites.get(scopedId);
  if (!activeSet) {
    activeSet = new Set<Promise<unknown>>();
    activeAccountWrites.set(scopedId, activeSet);
  }

  let wrapped!: Promise<T>;
  wrapped = Promise.resolve()
    .then(() => {
      // Catch synchronous check only if entered cleanly before block
      return task();
    })
    .finally(() => {
      const currentSet = activeAccountWrites.get(scopedId);
      if (currentSet) {
        currentSet.delete(wrapped);
        if (currentSet.size === 0) {
          activeAccountWrites.delete(scopedId);
        }
      }
    });

  activeSet.add(wrapped);
  return wrapped;
}

export async function waitForActiveAccountWritesToSettle(
  accountId: string,
  timeoutMs = 3000
): Promise<{ settled: boolean; timedOut: boolean; hadActiveWrites: boolean }> {
  const scopedId = assertAccountId(accountId);
  const initialSet = activeAccountWrites.get(scopedId);
  if (!initialSet || initialSet.size === 0) {
    return { settled: true, timedOut: false, hadActiveWrites: false };
  }

  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? Math.floor(timeoutMs)
      : 3000;
  const deadline = Date.now() + effectiveTimeoutMs;

  while (true) {
    const activeSet = activeAccountWrites.get(scopedId);
    if (!activeSet || activeSet.size === 0) {
      return { settled: true, timedOut: false, hadActiveWrites: true };
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { settled: false, timedOut: true, hadActiveWrites: true };
    }

    let timerId: ReturnType<typeof setTimeout> | null = null;
    const settledBatch = await Promise.race([
      Promise.allSettled([...activeSet]).then(() => true),
      new Promise<boolean>((resolve) => {
        timerId = setTimeout(() => resolve(false), remainingMs);
      })
    ]).finally(() => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    });

    if (!settledBatch) {
      return { settled: false, timedOut: true, hadActiveWrites: true };
    }
  }
}

export type ClearAccountDataSafelyResult =
  | { cleared: true; unsyncedCount: 0 }
  | { cleared: false; reason: "unsynced_expenses"; unsyncedCount: number };

/**
 * Deletes all locally cached records belonging to a specific account.
 * Designed for logout/account-switch cleanup in a later phase.
 */
export async function clearAccountData(accountId: string): Promise<void> {
  const scopedId = assertAccountId(accountId);

  await runInTransaction(async (db) => {
    await db.runAsync("DELETE FROM cached_expense_splits WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM cached_expenses WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM cached_settlements WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM cached_group_members WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM cached_groups WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM cached_profiles WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM sync_metadata WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM pending_push_dispatches WHERE account_id = ?;", [scopedId]);
  });
}

/**
 * Atomically verifies zero unsynced expenses remain for `accountId` inside the
 * same serialized SQLite transaction before deleting account-scoped cache rows.
 */
export async function clearAccountDataSafely(
  accountId: string
): Promise<ClearAccountDataSafelyResult> {
  const scopedId = assertAccountId(accountId);

  return runInTransaction(async (db) => {
    const row = await db.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) as count
       FROM cached_expenses
       WHERE account_id = ? AND sync_status != 'synced';`,
      [scopedId]
    );
    const unsyncedCount = row?.count ?? 0;
    if (unsyncedCount > 0) {
      return {
        cleared: false,
        reason: "unsynced_expenses",
        unsyncedCount
      };
    }

    await db.runAsync("DELETE FROM cached_expense_splits WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM cached_expenses WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM cached_settlements WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM cached_group_members WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM cached_groups WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM cached_profiles WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM sync_metadata WHERE account_id = ?;", [scopedId]);
    await db.runAsync("DELETE FROM pending_push_dispatches WHERE account_id = ?;", [scopedId]);

    return { cleared: true, unsyncedCount: 0 };
  });
}
