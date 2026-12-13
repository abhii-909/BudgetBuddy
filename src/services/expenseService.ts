import {
  getExpenseByIdOrLocalId,
  getExpensesForGroup,
  getGroupById,
  getPendingExpensesForGroup,
  getProfileById,
  getProfilesByIds,
  getSyncMetadata,
  isAccountWriteBlockedForLogout,
  isLocalPendingId,
  nowIso,
  runWithAccountWriteGuard,
  setSyncMetadata,
  upsertExpenses,
  upsertProfiles,
  type ExpenseSyncStatus,
  type UpsertProfileInput
} from "../db";
import { isNetworkError, supabase } from "../lib/supabase";
import type { CacheSource, ReadCacheOptions } from "./groupService";

export type Expense = {
  id: string;
  title: string;
  amount: number;
  paid_by: string;
  group_id: string;
  notes: string | null;
  created_at: string;
  sync_status?: ExpenseSyncStatus;
  sync_error?: string | null;
};

export type ExpenseWithPayer = Expense & {
  profiles: {
    full_name: string;
    email: string;
    avatar_url: string | null;
  } | null;
};

/**
 * Adds a new expense to the group.
 */
export const addExpense = async (
  title: string,
  amount: number,
  paidBy: string,
  groupId: string,
  notes?: string
): Promise<{ data: Expense | null; error: string | null }> => {
  try {
    if (!title.trim()) {
      throw new Error("Expense title cannot be empty.");
    }
    if (isNaN(amount) || amount <= 0) {
      throw new Error("Amount must be a positive number.");
    }
    if (!groupId) {
      throw new Error("A group must be selected.");
    }
    if (paidBy?.trim() && isAccountWriteBlockedForLogout(paidBy)) {
      throw new Error("Sign-out is currently in progress. Please wait before creating an expense.");
    }

    const executeAdd = async () => {
      const { data, error } = await supabase
        .from("expenses")
        .insert({
          title: title.trim(),
          amount,
          paid_by: paidBy,
          group_id: groupId,
          notes: notes?.trim() || null
        })
        .select()
        .single();

      if (error) throw error;
      return { data: data as Expense, error: null };
    };

    return paidBy?.trim()
      ? await runWithAccountWriteGuard(paidBy, executeAdd)
      : await executeAdd();
  } catch (error: any) {
    console.error("Error in addExpense service:", error);
    return { data: null, error: error.message || "Failed to add expense." };
  }
};

/**
 * Fetches all expenses inside a group.
 */
export const getGroupExpenses = async (
  groupId: string,
  limit?: number,
  offset?: number,
  options?: ReadCacheOptions
): Promise<{
  data: ExpenseWithPayer[] | null;
  error: string | null;
  hasMore?: boolean;
  source?: CacheSource;
  lastSyncedAt?: string | null;
  isNetworkError?: boolean;
}> => {
  const allowRemote = options?.allowRemote !== false;
  const accountId = options?.accountId;

  const readCached = async (networkFallback: boolean) => {
    if (!accountId) {
      return {
        data: null,
        error: "No internet connection and no local account context.",
        source: "cache" as const,
        isNetworkError: true
      };
    }
    try {
      const [rows, meta] = await Promise.all([
        getExpensesForGroup(accountId, groupId),
        getSyncMetadata(accountId, `group:${groupId}:expenses`)
      ]);
      const lastSyncedAt = meta?.last_synced_at || rows[0]?.synced_at || null;
      if (rows.length === 0 && !meta) {
        return {
          data: null,
          error: "Group expenses are not saved offline yet.",
          source: "cache" as const,
          lastSyncedAt: null,
          isNetworkError: true
        };
      }

      const payerIds = Array.from(new Set(rows.map((r) => r.paid_by)));
      const profiles = await getProfilesByIds(accountId, payerIds);
      const profileMap = new Map(profiles.map((p) => [p.id, p]));

      const allHydrated: ExpenseWithPayer[] = rows.map((r) => {
        const payer = profileMap.get(r.paid_by);
        return {
          id: r.id,
          title: r.title,
          amount: r.amount,
          paid_by: r.paid_by,
          group_id: r.group_id,
          notes: r.notes,
          created_at: r.created_at,
          sync_status: r.sync_status,
          sync_error: r.sync_error,
          profiles: payer
            ? {
                full_name: payer.full_name,
                email: payer.email,
                avatar_url: payer.avatar_url
              }
            : null
        };
      });

      let hasMore = false;
      let resultData = allHydrated;
      if (limit !== undefined && offset !== undefined) {
        resultData = allHydrated.slice(offset, offset + limit);
        hasMore = allHydrated.length > offset + limit;
      }

      return {
        data: resultData,
        error: null,
        hasMore,
        source: "cache" as const,
        lastSyncedAt,
        isNetworkError: networkFallback
      };
    } catch (cacheErr: any) {
      return {
        data: null,
        error: cacheErr?.message || "Failed to read cached expenses.",
        source: "cache" as const,
        isNetworkError: networkFallback
      };
    }
  };

  if (!allowRemote) {
    return readCached(false);
  }

  try {
    let query = supabase
      .from("expenses")
      .select(`
        id,
        title,
        amount,
        paid_by,
        group_id,
        notes,
        created_at,
        profiles:paid_by (
          full_name,
          email,
          avatar_url
        )
      `)
      .eq("group_id", groupId)
      .order("created_at", { ascending: false });

    if (limit !== undefined && offset !== undefined) {
      query = query.range(offset, offset + limit);
    }

    const { data, error } = await query;

    if (error) throw error;

    let hasMore = false;
    let resultData = data as unknown as ExpenseWithPayer[];
    if (limit !== undefined && resultData.length > limit) {
      hasMore = true;
      resultData = resultData.slice(0, limit);
    }

    const syncedAt = nowIso();

    let mergedData: ExpenseWithPayer[] = resultData.map((exp) => ({
      ...exp,
      sync_status: "synced" as const
    }));

    if (accountId) {
      try {
        const profilesToCache: UpsertProfileInput[] = [];
        const seenProfiles = new Set<string>();
        for (const exp of resultData) {
          if (exp.profiles && !seenProfiles.has(exp.paid_by)) {
            seenProfiles.add(exp.paid_by);
            profilesToCache.push({
              id: exp.paid_by,
              full_name: exp.profiles.full_name,
              email: exp.profiles.email,
              avatar_url: exp.profiles.avatar_url,
              synced_at: syncedAt
            });
          }
        }
        if (profilesToCache.length > 0) {
          await upsertProfiles(accountId, profilesToCache);
        }

        const cachedGroup = await getGroupById(accountId, groupId);
        if (cachedGroup && resultData.length > 0) {
          await upsertExpenses(
            accountId,
            resultData.map((exp) => ({
              id: exp.id,
              group_id: exp.group_id,
              title: exp.title,
              amount: parseFloat(exp.amount as any),
              paid_by: exp.paid_by,
              notes: exp.notes ?? null,
              created_at: exp.created_at,
              synced_at: syncedAt
            }))
          );
        }

        await setSyncMetadata(accountId, `group:${groupId}:expenses`, syncedAt);

        // Merge unsynced local pending expenses on the first page so they appear once
        if (!offset) {
          const pendingRows = await getPendingExpensesForGroup(accountId, groupId);
          if (pendingRows.length > 0) {
            const payerProfiles = await getProfilesByIds(
              accountId,
              Array.from(new Set(pendingRows.map((p) => p.paid_by)))
            );
            const payerMap = new Map(payerProfiles.map((p) => [p.id, p]));
            const seenIds = new Set(mergedData.map((e) => e.id));
            const pendingHydrated: ExpenseWithPayer[] = pendingRows
              .filter((r) => !seenIds.has(r.id) && !(r.server_id && seenIds.has(r.server_id)))
              .map((r) => {
                const payer = payerMap.get(r.paid_by);
                return {
                  id: r.id,
                  title: r.title,
                  amount: r.amount,
                  paid_by: r.paid_by,
                  group_id: r.group_id,
                  notes: r.notes,
                  created_at: r.created_at,
                  sync_status: r.sync_status,
                  sync_error: r.sync_error,
                  profiles: payer
                    ? {
                        full_name: payer.full_name,
                        email: payer.email,
                        avatar_url: payer.avatar_url
                      }
                    : null
                };
              });
            mergedData = [...pendingHydrated, ...mergedData].sort(
              (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
            );
          }
        }
      } catch (cacheErr) {
        console.warn("[expenseService] Failed to cache/merge group expenses:", cacheErr);
      }
    }

    return {
      data: mergedData,
      error: null,
      hasMore,
      source: "remote",
      lastSyncedAt: syncedAt,
      isNetworkError: false
    };
  } catch (error: any) {
    if (isNetworkError(error)) {
      return readCached(true);
    }
    console.error("Error in getGroupExpenses:", error);
    return {
      data: null,
      error: error.message || "Failed to retrieve group expenses.",
      isNetworkError: false
    };
  }
};

/**
 * Fetches details of a single expense.
 */
export const getExpenseDetails = async (
  expenseId: string,
  options?: ReadCacheOptions
): Promise<{
  data: ExpenseWithPayer | null;
  error: string | null;
  source?: CacheSource;
  lastSyncedAt?: string | null;
  isNetworkError?: boolean;
}> => {
  const allowRemote = options?.allowRemote !== false;
  const accountId = options?.accountId;

  const readCached = async (networkFallback: boolean) => {
    if (!accountId) {
      return {
        data: null,
        error: "No internet connection and no local account context.",
        source: "cache" as const,
        isNetworkError: true
      };
    }
    try {
      const row = await getExpenseByIdOrLocalId(accountId, expenseId);
      if (!row) {
        return {
          data: null,
          error: "Expense details are not saved offline yet.",
          source: "cache" as const,
          lastSyncedAt: null,
          isNetworkError: true
        };
      }
      const payer = await getProfileById(accountId, row.paid_by);
      return {
        data: {
          id: row.id,
          title: row.title,
          amount: row.amount,
          paid_by: row.paid_by,
          group_id: row.group_id,
          notes: row.notes,
          created_at: row.created_at,
          sync_status: row.sync_status,
          sync_error: row.sync_error,
          profiles: payer
            ? {
                full_name: payer.full_name,
                email: payer.email,
                avatar_url: payer.avatar_url
              }
            : null
        },
        error: null,
        source: "cache" as const,
        lastSyncedAt: row.synced_at,
        isNetworkError: networkFallback
      };
    } catch (cacheErr: any) {
      return {
        data: null,
        error: cacheErr?.message || "Failed to read cached expense.",
        source: "cache" as const,
        isNetworkError: networkFallback
      };
    }
  };

  if (!allowRemote || isLocalPendingId(expenseId)) {
    return readCached(false);
  }

  try {
    const { data, error } = await supabase
      .from("expenses")
      .select(`
        id,
        title,
        amount,
        paid_by,
        group_id,
        notes,
        created_at,
        profiles:paid_by (
          full_name,
          email,
          avatar_url
        )
      `)
      .eq("id", expenseId)
      .single();

    if (error) throw error;

    const expenseData = data as unknown as ExpenseWithPayer;
    const syncedAt = nowIso();

    if (accountId && expenseData) {
      try {
        if (expenseData.profiles) {
          await upsertProfiles(accountId, [
            {
              id: expenseData.paid_by,
              full_name: expenseData.profiles.full_name,
              email: expenseData.profiles.email,
              avatar_url: expenseData.profiles.avatar_url,
              synced_at: syncedAt
            }
          ]);
        }
        const cachedGroup = await getGroupById(accountId, expenseData.group_id);
        if (cachedGroup) {
          await upsertExpenses(accountId, [
            {
              id: expenseData.id,
              group_id: expenseData.group_id,
              title: expenseData.title,
              amount: parseFloat(expenseData.amount as any),
              paid_by: expenseData.paid_by,
              notes: expenseData.notes ?? null,
              created_at: expenseData.created_at,
              synced_at: syncedAt
            }
          ]);
        }
      } catch (cacheErr) {
        console.warn("[expenseService] Failed to cache expense details:", cacheErr);
      }
    }

    return {
      data: {
        ...expenseData,
        sync_status: "synced"
      },
      error: null,
      source: "remote",
      lastSyncedAt: syncedAt,
      isNetworkError: false
    };
  } catch (error: any) {
    if (isNetworkError(error)) {
      return readCached(true);
    }
    console.error("Error in getExpenseDetails:", error);
    return {
      data: null,
      error: error.message || "Failed to load expense details.",
      isNetworkError: false
    };
  }
};
