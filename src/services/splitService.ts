import {
  createPendingExpenseWithSplits,
  deleteExpenseById,
  deletePendingExpenseWithSplits,
  getAllSettlementsForAccount,
  getExpenseById,
  getExpenseByIdOrLocalId,
  getExpensesForGroup,
  getGroupById,
  getPendingExpensesForGroup,
  getPendingSplitsForGroup,
  getProfilesByIds,
  getSettlementsForGroup,
  getSplitsForExpense,
  getSplitsForGroup,
  getSyncMetadata,
  isAccountWriteBlockedForLogout,
  isLocalPendingId,
  nowIso,
  runWithAccountWriteGuard,
  setSyncMetadata,
  upsertExpenses,
  upsertProfiles,
  upsertSettlements,
  upsertSplitsBatch,
  type DeletePendingExpenseCode,
  type UpsertProfileInput
} from "../db";
import { isNetworkError, supabase } from "../lib/supabase";
import type { CacheSource, ReadCacheOptions } from "./groupService";
import { createNotification, createGroupNotifications } from "./notificationService";
import { enqueueAndAttemptExpensePushDispatch } from "./pushDispatchService";

export type ExpenseSplit = {
  id: string;
  expense_id: string;
  user_id: string;
  amount_owed: number;
};

export type Settlement = {
  id: string;
  group_id: string;
  payer_id: string;
  receiver_id: string;
  amount: number;
  settled_at: string;
  status: string;
  confirmed_at: string | null;
  confirmed_by: string | null;
  notes: string | null;
};

export type SettlementWithProfiles = Settlement & {
  payer: {
    full_name: string;
    email: string;
    avatar_url: string | null;
  } | null;
  receiver: {
    full_name: string;
    email: string;
    avatar_url: string | null;
  } | null;
};

export type GroupMemberBalance = {
  userId: string;
  fullName: string;
  email: string;
  avatar_url: string | null;
  netBalance: number; // Positive means they are owed money, negative means they owe money
};

export type WhoOwesWhomSummary = {
  fromUserId: string;
  fromName: string;
  toUserId: string;
  toName: string;
  amount: number;
};

/**
 * Computes equal split shares with penny-rounding adjustment on the first participant.
 * Shared across online and offline expense creation so balances match identically.
 */
export const computeEqualSplits = (
  amount: number,
  participantIds: string[]
): { user_id: string; amount_owed: number }[] => {
  const normalizedAmount = parseFloat(amount.toFixed(2));
  const splitAmount = parseFloat((normalizedAmount / participantIds.length).toFixed(2));
  const totalSplitsAmount = parseFloat((splitAmount * participantIds.length).toFixed(2));
  const difference = parseFloat((normalizedAmount - totalSplitsAmount).toFixed(2));

  return participantIds.map((userId, idx) => {
    const share = idx === 0 ? parseFloat((splitAmount + difference).toFixed(2)) : splitAmount;
    return {
      user_id: userId,
      amount_owed: share
    };
  });
};

/**
 * Creates a pending local expense and its splits atomically in SQLite for offline mode.
 */
export const createLocalPendingExpenseWithSplits = async (
  accountId: string,
  title: string,
  amount: number,
  paidBy: string,
  groupId: string,
  participantIds: string[],
  notes?: string
): Promise<{ data: { expenseId: string; isPending: true } | null; error: string | null }> => {
  try {
    if (!accountId) {
      throw new Error("A valid authenticated account is required.");
    }
    if (isAccountWriteBlockedForLogout(accountId)) {
      throw new Error("Sign-out is currently in progress. Please wait before creating an expense.");
    }
    if (!title.trim()) {
      throw new Error("Expense title cannot be empty.");
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Amount must be a positive number.");
    }
    const normalizedAmount = parseFloat(amount.toFixed(2));
    if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
      throw new Error("Amount must be a positive number.");
    }
    if (!groupId) {
      throw new Error("A group must be selected.");
    }
    if (participantIds.length === 0) {
      throw new Error("At least one participant must be selected.");
    }

    const uniqueParticipants = Array.from(new Set(participantIds));
    const splits = computeEqualSplits(normalizedAmount, uniqueParticipants);

    const result = await createPendingExpenseWithSplits(accountId, {
      group_id: groupId,
      title: title.trim(),
      amount: normalizedAmount,
      paid_by: paidBy,
      notes: notes?.trim() || null,
      splits
    });

    return {
      data: { expenseId: result.expense.id, isPending: true },
      error: null
    };
  } catch (error: any) {
    console.error("Error in createLocalPendingExpenseWithSplits:", error);
    return {
      data: null,
      error: error?.message || "Failed to save offline expense locally."
    };
  }
};

export type AddExpenseErrorKind =
  | "validation"
  | "network"
  | "timeout"
  | "splits_insert"
  | "unknown";

export type AddExpenseResult = {
  data: { expenseId: string } | null;
  error: string | null;
  isNetworkError?: boolean;
  isAmbiguous?: boolean;
  errorKind?: AddExpenseErrorKind;
};

function isTimeoutOrAbortError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object" && (error as { name?: unknown }).name === "AbortError") {
    return true;
  }
  const message =
    typeof error === "string"
      ? error
      : typeof error === "object" && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : "";
  const normalized = message.toLowerCase();
  return (
    normalized.includes("aborted") ||
    normalized.includes("abort") ||
    normalized.includes("timed out") ||
    normalized.includes("timeout")
  );
}

/**
 * Creates an expense and its corresponding splits.
 */
export const addExpenseWithSplits = async (
  title: string,
  amount: number,
  paidBy: string,
  groupId: string,
  participantIds: string[],
  notes?: string
): Promise<AddExpenseResult> => {
  let stage: "validation" | "expense_insert" | "splits_insert" = "validation";

  try {
    if (!title.trim()) {
      throw new Error("Expense title cannot be empty.");
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Amount must be a positive number.");
    }
    const normalizedAmount = parseFloat(amount.toFixed(2));
    if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
      throw new Error("Amount must be a positive number.");
    }
    if (!groupId) {
      throw new Error("A group must be selected.");
    }
    if (participantIds.length === 0) {
      throw new Error("At least one participant must be selected.");
    }

    const uniqueParticipants = Array.from(new Set(participantIds));

    if (paidBy?.trim() && isAccountWriteBlockedForLogout(paidBy)) {
      return {
        data: null,
        error: "Sign-out is currently in progress. Please wait before creating an expense.",
        isNetworkError: false,
        isAmbiguous: false,
        errorKind: "validation"
      };
    }

    const executeOnlineInsert = async (): Promise<AddExpenseResult> => {
      // 1. Insert the parent expense
      stage = "expense_insert";
      const { data: expenseData, error: expenseError } = await supabase
        .from("expenses")
        .insert({
          title: title.trim(),
          amount: normalizedAmount,
          paid_by: paidBy,
          group_id: groupId,
          notes: notes?.trim() || null
        })
        .select("id")
        .single();

      if (expenseError) throw expenseError;
      if (!expenseData) throw new Error("No expense data returned.");

      const expenseId = expenseData.id;

      // 2. Prepare splits (equally divided via shared helper)
      const splitsPayload = computeEqualSplits(normalizedAmount, uniqueParticipants).map((split) => ({
        expense_id: expenseId,
        user_id: split.user_id,
        amount_owed: split.amount_owed
      }));

      // 3. Batch insert the splits
      stage = "splits_insert";
      const { error: splitsError } = await supabase
        .from("expense_splits")
        .insert(splitsPayload);

      if (splitsError) {
        // Best-effort rollback of the parent expense; outcome remains ambiguous to the caller
        try {
          await supabase.from("expenses").delete().eq("id", expenseId);
        } catch {
          // Ignore rollback failure; splits_insert remains marked ambiguous
        }
        throw splitsError;
      }

      // Dispatch durable remote push notification (non-blocking)
      void enqueueAndAttemptExpensePushDispatch(paidBy, expenseId, "online_create").catch(() => {});

      // Dispatch background notifications
      (async () => {
        try {
          const [groupRes, payerRes] = await Promise.all([
            supabase.from("groups").select("name").eq("id", groupId).single(),
            supabase.from("profiles").select("full_name").eq("id", paidBy).single()
          ]);
          const groupName = groupRes.data?.name || "Group";
          const payerName = payerRes.data?.full_name || "Someone";
          
          await createGroupNotifications(
            groupId,
            paidBy,
            "expense_added",
            "New Expense Added",
            `${payerName} added "${title}" (₹${amount}) in ${groupName}.`,
            { relatedExpenseId: expenseId }
          );
        } catch (err) {
          console.error("Failed to send expense added notifications:", err);
        }
      })();

      return { data: { expenseId }, error: null };
    };

    return paidBy?.trim()
      ? await runWithAccountWriteGuard(paidBy, executeOnlineInsert)
      : await executeOnlineInsert();
  } catch (error: any) {
    console.error("Error in addExpenseWithSplits service:", error);
    const networkFailure = isNetworkError(error);
    const timeoutFailure = isTimeoutOrAbortError(error);

    if (stage === "validation") {
      return {
        data: null,
        error: error?.message || "Failed to add split expense.",
        isNetworkError: false,
        isAmbiguous: false,
        errorKind: "validation"
      };
    }

    if (stage === "splits_insert") {
      return {
        data: null,
        error: error?.message || "Failed to save expense splits.",
        isNetworkError: networkFailure,
        isAmbiguous: true,
        errorKind: "splits_insert"
      };
    }

    if (networkFailure || timeoutFailure) {
      return {
        data: null,
        error: error?.message || "Network request failed.",
        isNetworkError: true,
        isAmbiguous: true,
        errorKind: timeoutFailure ? "timeout" : "network"
      };
    }

    return {
      data: null,
      error: error?.message || "Failed to add split expense.",
      isNetworkError: false,
      isAmbiguous: false,
      errorKind: "unknown"
    };
  }
};

/**
 * Fetches all splits for a group's expenses.
 */
export const getGroupSplits = async (
  groupId: string,
  options?: ReadCacheOptions
): Promise<{
  data: ExpenseSplit[] | null;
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
      const [rows, meta] = await Promise.all([
        getSplitsForGroup(accountId, groupId),
        getSyncMetadata(accountId, `group:${groupId}:splits`)
      ]);
      const lastSyncedAt = meta?.last_synced_at || rows[0]?.synced_at || null;
      return {
        data: rows.map((r) => ({
          id: r.id,
          expense_id: r.expense_id,
          user_id: r.user_id,
          amount_owed: r.amount_owed
        })),
        error: null,
        source: "cache" as const,
        lastSyncedAt,
        isNetworkError: networkFallback
      };
    } catch (cacheErr: any) {
      return {
        data: null,
        error: cacheErr?.message || "Failed to load cached splits.",
        source: "cache" as const,
        isNetworkError: networkFallback
      };
    }
  };

  if (!allowRemote) {
    return readCached(false);
  }

  try {
    // 1. Fetch expenses in the group to get their IDs
    const { data: expenses, error: expError } = await supabase
      .from("expenses")
      .select("id")
      .eq("group_id", groupId);

    if (expError) throw expError;
    const expenseIds = expenses?.map((e) => e.id) || [];

    let splitsList: ExpenseSplit[] = [];
    if (expenseIds.length > 0) {
      // 2. Fetch splits matching these expense IDs
      const { data: splits, error: splitsError } = await supabase
        .from("expense_splits")
        .select("id, expense_id, user_id, amount_owed")
        .in("expense_id", expenseIds);

      if (splitsError) throw splitsError;
      splitsList = (splits || []) as ExpenseSplit[];
    }

    const syncedAt = nowIso();
    let mergedSplits = splitsList;

    if (accountId) {
      try {
        if (splitsList.length > 0) {
          const cachedExpenses = await getExpensesForGroup(accountId, groupId);
          const cachedExpenseIds = new Set(cachedExpenses.map((e) => e.id));
          const safeSplits = splitsList.filter((s) => cachedExpenseIds.has(s.expense_id));
          if (safeSplits.length > 0) {
            await upsertSplitsBatch(
              accountId,
              safeSplits.map((s) => ({
                id: s.id,
                expense_id: s.expense_id,
                user_id: s.user_id,
                amount_owed: parseFloat(s.amount_owed as any),
                synced_at: syncedAt
              }))
            );
          }
        }
        await setSyncMetadata(accountId, `group:${groupId}:splits`, syncedAt);

        const pendingSplits = await getPendingSplitsForGroup(accountId, groupId);
        if (pendingSplits.length > 0) {
          const seenIds = new Set(splitsList.map((s) => s.id));
          mergedSplits = [
            ...splitsList,
            ...pendingSplits
              .filter((s) => !seenIds.has(s.id))
              .map((s) => ({
                id: s.id,
                expense_id: s.expense_id,
                user_id: s.user_id,
                amount_owed: s.amount_owed
              }))
          ];
        }
      } catch (cacheErr) {
        console.warn("[splitService] Failed to cache/merge group splits:", cacheErr);
      }
    }

    return {
      data: mergedSplits,
      error: null,
      source: "remote",
      lastSyncedAt: syncedAt,
      isNetworkError: false
    };
  } catch (error: any) {
    if (isNetworkError(error)) {
      return readCached(true);
    }
    console.error("Error in getGroupSplits:", error);
    return {
      data: null,
      error: error.message || "Failed to load splits.",
      isNetworkError: false
    };
  }
};

/**
 * Fetches all settlements recorded for a group, including profiles for payer and receiver.
 */
export const getGroupSettlements = async (
  groupId: string,
  limit?: number,
  offset?: number,
  options?: ReadCacheOptions
): Promise<{
  data: SettlementWithProfiles[] | null;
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
        getSettlementsForGroup(accountId, groupId),
        getSyncMetadata(accountId, `group:${groupId}:settlements`)
      ]);
      const lastSyncedAt = meta?.last_synced_at || rows[0]?.synced_at || null;
      const partyIds = Array.from(
        new Set(rows.flatMap((r) => [r.payer_id, r.receiver_id]))
      );
      const profiles = await getProfilesByIds(accountId, partyIds);
      const profileMap = new Map(profiles.map((p) => [p.id, p]));

      const allHydrated: SettlementWithProfiles[] = rows.map((r) => {
        const payer = profileMap.get(r.payer_id);
        const receiver = profileMap.get(r.receiver_id);
        return {
          id: r.id,
          group_id: r.group_id,
          payer_id: r.payer_id,
          receiver_id: r.receiver_id,
          amount: r.amount,
          settled_at: r.settled_at,
          status: r.status,
          confirmed_at: r.confirmed_at,
          confirmed_by: r.confirmed_by,
          notes: r.notes,
          payer: payer
            ? {
                full_name: payer.full_name,
                email: payer.email,
                avatar_url: payer.avatar_url
              }
            : null,
          receiver: receiver
            ? {
                full_name: receiver.full_name,
                email: receiver.email,
                avatar_url: receiver.avatar_url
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
        error: cacheErr?.message || "Failed to load cached settlements.",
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
      .from("settlements")
      .select(`
        id,
        group_id,
        payer_id,
        receiver_id,
        amount,
        settled_at,
        status,
        notes,
        confirmed_at,
        confirmed_by,
        payer:payer_id (
          full_name,
          email,
          avatar_url
        ),
        receiver:receiver_id (
          full_name,
          email,
          avatar_url
        )
      `)
      .eq("group_id", groupId)
      .order("settled_at", { ascending: false });

    if (limit !== undefined && offset !== undefined) {
      query = query.range(offset, offset + limit);
    }

    const { data, error } = await query;

    if (error) throw error;

    let hasMore = false;
    let resultData = data as unknown as SettlementWithProfiles[];
    if (limit !== undefined && resultData.length > limit) {
      hasMore = true;
      resultData = resultData.slice(0, limit);
    }

    const syncedAt = nowIso();

    if (accountId) {
      try {
        const profileMap = new Map<string, UpsertProfileInput>();
        for (const s of resultData) {
          if (s.payer) {
            profileMap.set(s.payer_id, {
              id: s.payer_id,
              full_name: s.payer.full_name,
              email: s.payer.email,
              avatar_url: s.payer.avatar_url,
              synced_at: syncedAt
            });
          }
          if (s.receiver) {
            profileMap.set(s.receiver_id, {
              id: s.receiver_id,
              full_name: s.receiver.full_name,
              email: s.receiver.email,
              avatar_url: s.receiver.avatar_url,
              synced_at: syncedAt
            });
          }
        }
        if (profileMap.size > 0) {
          await upsertProfiles(accountId, Array.from(profileMap.values()));
        }

        const cachedGroup = await getGroupById(accountId, groupId);
        if (cachedGroup && resultData.length > 0) {
          await upsertSettlements(
            accountId,
            resultData.map((s) => ({
              id: s.id,
              group_id: s.group_id,
              payer_id: s.payer_id,
              receiver_id: s.receiver_id,
              amount: parseFloat(s.amount as any),
              settled_at: s.settled_at,
              status: s.status,
              confirmed_at: s.confirmed_at ?? null,
              confirmed_by: s.confirmed_by ?? null,
              notes: s.notes ?? null,
              synced_at: syncedAt
            }))
          );
        }
        await setSyncMetadata(accountId, `group:${groupId}:settlements`, syncedAt);
      } catch (cacheErr) {
        console.warn("[splitService] Failed to cache group settlements:", cacheErr);
      }
    }

    return {
      data: resultData,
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
    console.error("Error in getGroupSettlements:", error);
    return {
      data: null,
      error: error.message || "Failed to load settlements.",
      isNetworkError: false
    };
  }
};

/**
 * Creates a pending settlement request between two group members.
 */
export const createSettlementRequest = async (
  groupId: string,
  payerId: string,
  receiverId: string,
  amount: number,
  notes?: string
): Promise<{ error: string | null }> => {
  try {
    if (!groupId) {
      throw new Error("Group ID is required.");
    }
    if (!payerId || !receiverId) {
      throw new Error("Payer and receiver are required.");
    }
    if (payerId === receiverId) {
      throw new Error("Payer and receiver cannot be the same person.");
    }
    if (isNaN(amount) || amount <= 0) {
      throw new Error("Settlement amount must be greater than 0.");
    }

    const { error } = await supabase
      .from("settlements")
      .insert({
        group_id: groupId,
        payer_id: payerId,
        receiver_id: receiverId,
        amount,
        status: "pending",
        notes: notes?.trim() || null,
        settled_at: new Date().toISOString()
      });

    if (error) throw error;

    // Dispatch background notifications
    (async () => {
      try {
        const [groupRes, payerRes] = await Promise.all([
          supabase.from("groups").select("name").eq("id", groupId).single(),
          supabase.from("profiles").select("full_name").eq("id", payerId).single()
        ]);
        const groupName = groupRes.data?.name || "Group";
        const payerName = payerRes.data?.full_name || "Someone";

        // Fetch the newly created settlement ID to link it
        const { data: setRes } = await supabase
          .from("settlements")
          .select("id")
          .eq("group_id", groupId)
          .eq("payer_id", payerId)
          .eq("receiver_id", receiverId)
          .eq("amount", amount)
          .order("settled_at", { ascending: false })
          .limit(1)
          .single();

        await createNotification({
          userId: receiverId,
          type: "settlement_recorded",
          title: "Settlement Recorded",
          message: `${payerName} recorded a payment of ₹${amount} in ${groupName}. Awaiting your confirmation.`,
          relatedGroupId: groupId,
          relatedSettlementId: setRes?.id
        });
      } catch (err) {
        console.error("Failed to send settlement recorded notification:", err);
      }
    })();

    return { error: null };
  } catch (error: any) {
    console.error("Error in createSettlementRequest service:", error);
    return { error: error.message || "Failed to submit settlement request." };
  }
};

/**
 * Confirms a pending settlement. Only receiver should call this.
 */
export const confirmSettlement = async (
  settlementId: string,
  userId: string
): Promise<{ error: string | null }> => {
  try {
    const { data: settlement, error: fetchError } = await supabase
      .from("settlements")
      .select("status")
      .eq("id", settlementId)
      .single();

    if (fetchError) throw fetchError;
    if (!settlement) {
      throw new Error("Settlement not found.");
    }
    if (settlement.status !== "pending") {
      throw new Error("This settlement has already been processed.");
    }

    const { error } = await supabase
      .from("settlements")
      .update({
        status: "confirmed",
        confirmed_at: new Date().toISOString(),
        confirmed_by: userId
      })
      .eq("id", settlementId);

    if (error) throw error;

    // Dispatch background notifications
    (async () => {
      try {
        const { data: setRes } = await supabase
          .from("settlements")
          .select("group_id, payer_id, receiver_id, amount, groups(name), receiver:receiver_id(full_name)")
          .eq("id", settlementId)
          .single();
        if (setRes) {
          const groupName = (setRes as any).groups?.name || "Group";
          const receiverName = (setRes as any).receiver?.full_name || "Someone";
          await createNotification({
            userId: setRes.payer_id,
            type: "settlement_recorded",
            title: "Settlement Confirmed",
            message: `${receiverName} confirmed your payment of ₹${setRes.amount} in ${groupName}.`,
            relatedGroupId: setRes.group_id,
            relatedSettlementId: settlementId
          });
        }
      } catch (err) {
        console.error("Failed to send settlement confirmed notification:", err);
      }
    })();

    return { error: null };
  } catch (error: any) {
    console.error("Error in confirmSettlement service:", error);
    return { error: error.message || "Failed to confirm settlement." };
  }
};

/**
 * Rejects a pending settlement. Only receiver should call this.
 */
export const rejectSettlement = async (
  settlementId: string
): Promise<{ error: string | null }> => {
  try {
    const { data: settlement, error: fetchError } = await supabase
      .from("settlements")
      .select("status")
      .eq("id", settlementId)
      .single();

    if (fetchError) throw fetchError;
    if (!settlement) {
      throw new Error("Settlement not found.");
    }
    if (settlement.status !== "pending") {
      throw new Error("This settlement has already been processed.");
    }

    const { error } = await supabase
      .from("settlements")
      .update({
        status: "rejected"
      })
      .eq("id", settlementId);

    if (error) throw error;

    // Dispatch background notifications
    (async () => {
      try {
        const { data: setRes } = await supabase
          .from("settlements")
          .select("group_id, payer_id, receiver_id, amount, groups(name), receiver:receiver_id(full_name)")
          .eq("id", settlementId)
          .single();
        if (setRes) {
          const groupName = (setRes as any).groups?.name || "Group";
          const receiverName = (setRes as any).receiver?.full_name || "Someone";
          await createNotification({
            userId: setRes.payer_id,
            type: "settlement_recorded",
            title: "Settlement Rejected",
            message: `${receiverName} rejected your payment of ₹${setRes.amount} in ${groupName}.`,
            relatedGroupId: setRes.group_id,
            relatedSettlementId: settlementId
          });
        }
      } catch (err) {
        console.error("Failed to send settlement rejected notification:", err);
      }
    })();

    return { error: null };
  } catch (error: any) {
    console.error("Error in rejectSettlement service:", error);
    return { error: error.message || "Failed to reject settlement." };
  }
};

/**
 * Calculates net balances and who owes whom for a group.
 */
export const calculateGroupBalances = (
  members: { user_id: string; profiles: { full_name: string; email: string; avatar_url: string | null } | null }[],
  expenses: { id: string; amount: number; paid_by: string }[],
  splits: ExpenseSplit[],
  settlements: Settlement[]
): { balances: GroupMemberBalance[]; summaries: WhoOwesWhomSummary[] } => {
  // 1. Initialize balances map for all group members
  const balanceMap: { [userId: string]: { fullName: string; email: string; avatarUrl: string | null; paid: number; owes: number; settledPaid: number; settledRecv: number } } = {};

  members.forEach((m) => {
    balanceMap[m.user_id] = {
      fullName: m.profiles?.full_name || "Unknown User",
      email: m.profiles?.email || "",
      avatarUrl: m.profiles?.avatar_url || null,
      paid: 0,
      owes: 0,
      settledPaid: 0,
      settledRecv: 0
    };
  });

  // 2. Aggregate paid amounts from expenses
  expenses.forEach((e) => {
    if (balanceMap[e.paid_by]) {
      balanceMap[e.paid_by].paid += parseFloat(e.amount as any);
    }
  });

  // 3. Aggregate owed amounts from splits
  splits.forEach((s) => {
    if (balanceMap[s.user_id]) {
      balanceMap[s.user_id].owes += parseFloat(s.amount_owed as any);
    }
  });

  // 4. Aggregate settlements
  settlements.forEach((set) => {
    if (set.status === "confirmed") {
      if (balanceMap[set.payer_id]) {
        balanceMap[set.payer_id].settledPaid += parseFloat(set.amount as any);
      }
      if (balanceMap[set.receiver_id]) {
        balanceMap[set.receiver_id].settledRecv += parseFloat(set.amount as any);
      }
    }
  });

  // 5. Calculate final net balances
  const balances: GroupMemberBalance[] = Object.keys(balanceMap).map((userId) => {
    const u = balanceMap[userId];
    // Net balance = (Paid directly) - (What you owe) + (What you settled/paid back) - (What others settled/paid you)
    const netBalance = u.paid - u.owes + u.settledPaid - u.settledRecv;
    return {
      userId,
      fullName: u.fullName,
      email: u.email,
      avatar_url: u.avatarUrl,
      netBalance: parseFloat(netBalance.toFixed(2))
    };
  });

  // 6. Calculate Who Owes Whom summaries (Splitwise settlement algorithm)
  const summaries: WhoOwesWhomSummary[] = [];

  // Separate members into debtors (net balance < 0) and creditors (net balance > 0)
  const debtors = balances
    .filter((b) => b.netBalance < -0.01)
    .map((b) => ({ ...b, balance: Math.abs(b.netBalance) }))
    .sort((a, b) => b.balance - a.balance); // largest debts first

  const creditors = balances
    .filter((b) => b.netBalance > 0.01)
    .map((b) => ({ ...b, balance: b.netBalance }))
    .sort((a, b) => b.balance - a.balance); // largest credits first

  let dIdx = 0;
  let cIdx = 0;

  while (dIdx < debtors.length && cIdx < creditors.length) {
    const debtor = debtors[dIdx];
    const creditor = creditors[cIdx];

    const amountToSettle = Math.min(debtor.balance, creditor.balance);

    if (amountToSettle > 0.01) {
      summaries.push({
        fromUserId: debtor.userId,
        fromName: debtor.fullName,
        toUserId: creditor.userId,
        toName: creditor.fullName,
        amount: parseFloat(amountToSettle.toFixed(2))
      });
    }

    debtor.balance -= amountToSettle;
    creditor.balance -= amountToSettle;

    if (debtor.balance < 0.01) dIdx++;
    if (creditor.balance < 0.01) cIdx++;
  }

  return { balances, summaries };
};

/**
 * Updates an expense and its splits.
 */
export const updateExpenseWithSplits = async (
  expenseId: string,
  title: string,
  amount: number,
  groupId: string,
  participantIds: string[],
  notes?: string
): Promise<{ error: string | null }> => {
  try {
    if (!expenseId) {
      throw new Error("Expense ID is required.");
    }
    if (isLocalPendingId(expenseId)) {
      throw new Error("Pending offline expenses cannot be edited until they are synchronized.");
    }
    if (!title.trim()) {
      throw new Error("Expense title cannot be empty.");
    }
    if (isNaN(amount) || amount <= 0) {
      throw new Error("Amount must be a positive number.");
    }
    if (participantIds.length === 0) {
      throw new Error("At least one participant must be selected.");
    }

    // 1. Check if group has confirmed settlements
    const { hasConfirmed, error: sError } = await hasConfirmedSettlements(groupId);
    if (sError) throw new Error(sError);
    if (hasConfirmed) {
      throw new Error("This expense cannot be edited because settlements have already been recorded and confirmed in this group.");
    }

    // 2. Update the parent expense
    const { error: expenseError } = await supabase
      .from("expenses")
      .update({
        title: title.trim(),
        amount,
        notes: notes?.trim() || null
      })
      .eq("id", expenseId);

    if (expenseError) throw expenseError;

    // 3. Delete existing splits
    const { error: deleteError } = await supabase
      .from("expense_splits")
      .delete()
      .eq("expense_id", expenseId);

    if (deleteError) throw deleteError;

    // 4. Prepare new splits (equally divided via shared helper)
    const splitsPayload = computeEqualSplits(amount, participantIds).map((split) => ({
      expense_id: expenseId,
      user_id: split.user_id,
      amount_owed: split.amount_owed
    }));

    // 5. Batch insert splits
    const { error: splitsError } = await supabase
      .from("expense_splits")
      .insert(splitsPayload);

    if (splitsError) throw splitsError;

    return { error: null };
  } catch (error: any) {
    console.error("Error in updateExpenseWithSplits service:", error);
    return { error: error.message || "Failed to update expense." };
  }
};

/**
 * Deletes an unsynchronized local pending expense and its splits from SQLite only.
 * Never contacts Supabase or sends a local ID to any remote endpoint.
 */
export const deleteLocalPendingExpense = async (
  accountId: string,
  expenseId: string
): Promise<{ error: string | null; code?: DeletePendingExpenseCode }> => {
  try {
    const trimmedAccountId = accountId?.trim();
    const trimmedExpenseId = expenseId?.trim();

    if (!trimmedAccountId) {
      return {
        error: "A valid authenticated account is required.",
        code: "UNAUTHORIZED"
      };
    }
    if (!trimmedExpenseId || !isLocalPendingId(trimmedExpenseId)) {
      return {
        error: "Only unsynchronized local pending expenses can be deleted locally.",
        code: "INVALID_ID"
      };
    }

    const result = await deletePendingExpenseWithSplits(
      trimmedAccountId,
      trimmedExpenseId
    );
    if (!result.deleted) {
      return {
        error: result.error || "Failed to delete pending expense.",
        code: result.code
      };
    }

    return { error: null, code: result.code };
  } catch (error: any) {
    console.error("Error in deleteLocalPendingExpense service:", error);
    return {
      error: error?.message || "Failed to delete pending expense."
    };
  }
};

/**
 * Deletes a synchronized expense and its associated splits from Supabase,
 * then removes the corresponding cached record and splits from SQLite.
 */
export const deleteExpense = async (
  expenseId: string,
  _groupId?: string,
  options?: { accountId?: string }
): Promise<{ error: string | null }> => {
  try {
    if (!expenseId) {
      throw new Error("Expense ID is required.");
    }
    if (isLocalPendingId(expenseId)) {
      throw new Error("Pending offline expenses must be deleted locally.");
    }

    // 1. Clear notification references so foreign key constraints don't block deletion
    const { error: notifError } = await supabase
      .from("notifications")
      .update({ related_expense_id: null })
      .eq("related_expense_id", expenseId);

    if (notifError) {
      console.warn("Could not clear notification expense references:", notifError.message);
    }

    // 2. Delete splits first (defense-in-depth for missing cascade constraints)
    const { error: splitsError } = await supabase
      .from("expense_splits")
      .delete()
      .eq("expense_id", expenseId);

    if (splitsError) throw splitsError;

    // 3. Delete parent expense and verify a row was actually removed
    const { data: deletedRows, error } = await supabase
      .from("expenses")
      .delete()
      .eq("id", expenseId)
      .select("id");

    if (error) throw error;
    if (!deletedRows || deletedRows.length === 0) {
      throw new Error("Expense could not be deleted. You may not have permission.");
    }

    // 4. Clean up local SQLite cache only after verified remote deletion
    try {
      let cacheAccountId = options?.accountId?.trim();
      if (!cacheAccountId) {
        const sessionRes = await supabase.auth.getSession().catch(() => null);
        cacheAccountId = sessionRes?.data?.session?.user?.id;
      }
      if (cacheAccountId) {
        await deleteExpenseById(cacheAccountId, expenseId);
      }
    } catch (cacheErr) {
      console.warn("[splitService] Failed to remove deleted expense from SQLite cache:", cacheErr);
    }

    return { error: null };
  } catch (error: any) {
    console.error("Error in deleteExpense service:", error);
    return { error: error.message || "Failed to delete expense." };
  }
};

/**
 * Checks if a group has any confirmed settlements.
 */
export const hasConfirmedSettlements = async (
  groupId: string
): Promise<{ hasConfirmed: boolean; error: string | null }> => {
  try {
    const { data, error } = await supabase
      .from("settlements")
      .select("id")
      .eq("group_id", groupId)
      .eq("status", "confirmed")
      .limit(1);

    if (error) throw error;
    return { hasConfirmed: data && data.length > 0, error: null };
  } catch (error: any) {
    console.error("Error in hasConfirmedSettlements:", error);
    return { hasConfirmed: false, error: error.message || "Failed to check group settlements." };
  }
};

export type SplitWithProfileRow = {
  id: string;
  amount_owed: number;
  user_id: string;
  profiles: {
    full_name: string;
    email: string;
    avatar_url: string | null;
  } | null;
};

/**
 * Fetches splits with participant profiles for a single expense, with SQLite cache fallback.
 */
export const getExpenseSplitsWithProfiles = async (
  expenseId: string,
  options?: ReadCacheOptions
): Promise<{
  data: SplitWithProfileRow[] | null;
  error: string | null;
  source?: CacheSource;
  isNetworkError?: boolean;
}> => {
  const allowRemote = options?.allowRemote !== false;
  const accountId = options?.accountId;

  const readCached = async (networkFallback: boolean) => {
    if (!accountId) {
      return {
        data: null,
        error: "No internet connection.",
        source: "cache" as const,
        isNetworkError: true
      };
    }
    try {
      const resolvedExpense = await getExpenseByIdOrLocalId(accountId, expenseId);
      const targetExpenseId = resolvedExpense?.id ?? expenseId;
      const rows = await getSplitsForExpense(accountId, targetExpenseId);
      const profiles = await getProfilesByIds(
        accountId,
        rows.map((r) => r.user_id)
      );
      const profileMap = new Map(profiles.map((p) => [p.id, p]));
      return {
        data: rows.map((r) => {
          const p = profileMap.get(r.user_id);
          return {
            id: r.id,
            amount_owed: r.amount_owed,
            user_id: r.user_id,
            profiles: p
              ? {
                  full_name: p.full_name,
                  email: p.email,
                  avatar_url: p.avatar_url
                }
              : null
          };
        }),
        error: null,
        source: "cache" as const,
        isNetworkError: networkFallback
      };
    } catch (cacheErr: any) {
      return {
        data: null,
        error: cacheErr?.message || "Failed to read cached expense splits.",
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
      .from("expense_splits")
      .select(`
        id,
        amount_owed,
        user_id,
        profiles:user_id (
          full_name,
          email,
          avatar_url
        )
      `)
      .eq("expense_id", expenseId);

    if (error) throw error;

    const rows = (data || []) as unknown as SplitWithProfileRow[];
    const syncedAt = nowIso();

    if (accountId && rows.length > 0) {
      try {
        const profilesToCache: UpsertProfileInput[] = [];
        for (const r of rows) {
          if (r.profiles) {
            profilesToCache.push({
              id: r.user_id,
              full_name: r.profiles.full_name,
              email: r.profiles.email,
              avatar_url: r.profiles.avatar_url,
              synced_at: syncedAt
            });
          }
        }
        if (profilesToCache.length > 0) {
          await upsertProfiles(accountId, profilesToCache);
        }

        const cachedExp = await getExpenseById(accountId, expenseId);
        if (cachedExp) {
          await upsertSplitsBatch(
            accountId,
            rows.map((r) => ({
              id: r.id,
              expense_id: expenseId,
              user_id: r.user_id,
              amount_owed: parseFloat(r.amount_owed as any),
              synced_at: syncedAt
            }))
          );
        }
      } catch (cacheErr) {
        console.warn("[splitService] Failed to cache expense splits:", cacheErr);
      }
    }

    return { data: rows, error: null, source: "remote", isNetworkError: false };
  } catch (error: any) {
    if (isNetworkError(error)) {
      return readCached(true);
    }
    return {
      data: null,
      error: error?.message || "Failed to load expense splits.",
      isNetworkError: false
    };
  }
};

/**
 * Fetches full group expense & settlement records needed for balance calculation,
 * caching them in SQLite for offline balance recalculation.
 */
export const getGroupCalculationData = async (
  groupId: string,
  options?: ReadCacheOptions
): Promise<{
  expenses: { id: string; amount: number; paid_by: string }[];
  settlements: Settlement[];
  error: string | null;
  source?: CacheSource;
  isNetworkError?: boolean;
}> => {
  const allowRemote = options?.allowRemote !== false;
  const accountId = options?.accountId;

  const readCached = async (networkFallback: boolean) => {
    if (!accountId) {
      return {
        expenses: [],
        settlements: [],
        error: "No local account context.",
        source: "cache" as const,
        isNetworkError: true
      };
    }
    try {
      const [expRows, setRows] = await Promise.all([
        getExpensesForGroup(accountId, groupId),
        getSettlementsForGroup(accountId, groupId)
      ]);
      return {
        expenses: expRows.map((e) => ({
          id: e.id,
          amount: e.amount,
          paid_by: e.paid_by
        })),
        settlements: setRows.map((s) => ({
          id: s.id,
          group_id: s.group_id,
          payer_id: s.payer_id,
          receiver_id: s.receiver_id,
          amount: s.amount,
          settled_at: s.settled_at,
          status: s.status,
          confirmed_at: s.confirmed_at,
          confirmed_by: s.confirmed_by,
          notes: s.notes
        })),
        error: null,
        source: "cache" as const,
        isNetworkError: networkFallback
      };
    } catch (cacheErr: any) {
      return {
        expenses: [],
        settlements: [],
        error: cacheErr?.message || "Failed to load cached calculation data.",
        source: "cache" as const,
        isNetworkError: networkFallback
      };
    }
  };

  if (!allowRemote) {
    return readCached(false);
  }

  try {
    const [expRes, setRes] = await Promise.all([
      supabase
        .from("expenses")
        .select("id, group_id, title, amount, paid_by, notes, created_at")
        .eq("group_id", groupId),
      supabase
        .from("settlements")
        .select("id, group_id, payer_id, receiver_id, amount, settled_at, status, confirmed_at, confirmed_by, notes")
        .eq("group_id", groupId)
    ]);

    if (expRes.error) throw expRes.error;
    if (setRes.error) throw setRes.error;

    const expList = (expRes.data || []) as any[];
    const setList = (setRes.data || []) as Settlement[];
    const syncedAt = nowIso();

    let mergedExpenses = expList.map((e) => ({
      id: e.id,
      amount: parseFloat(e.amount as any),
      paid_by: e.paid_by
    }));

    if (accountId) {
      try {
        const cachedGroup = await getGroupById(accountId, groupId);
        if (cachedGroup) {
          if (expList.length > 0) {
            await upsertExpenses(
              accountId,
              expList.map((e) => ({
                id: e.id,
                group_id: e.group_id,
                title: e.title,
                amount: parseFloat(e.amount as any),
                paid_by: e.paid_by,
                notes: e.notes ?? null,
                created_at: e.created_at,
                synced_at: syncedAt
              }))
            );
          }
          if (setList.length > 0) {
            await upsertSettlements(
              accountId,
              setList.map((s) => ({
                id: s.id,
                group_id: s.group_id,
                payer_id: s.payer_id,
                receiver_id: s.receiver_id,
                amount: parseFloat(s.amount as any),
                settled_at: s.settled_at,
                status: s.status,
                confirmed_at: s.confirmed_at ?? null,
                confirmed_by: s.confirmed_by ?? null,
                notes: s.notes ?? null,
                synced_at: syncedAt
              }))
            );
          }
        }

        const pendingExpenses = await getPendingExpensesForGroup(accountId, groupId);
        if (pendingExpenses.length > 0) {
          const seenIds = new Set(mergedExpenses.map((e) => e.id));
          mergedExpenses = [
            ...pendingExpenses
              .filter((e) => !seenIds.has(e.id))
              .map((e) => ({
                id: e.id,
                amount: e.amount,
                paid_by: e.paid_by
              })),
            ...mergedExpenses
          ];
        }
      } catch (cacheErr) {
        console.warn("[splitService] Failed to cache/merge group calculation data:", cacheErr);
      }
    }

    return {
      expenses: mergedExpenses,
      settlements: setList,
      error: null,
      source: "remote",
      isNetworkError: false
    };
  } catch (error: any) {
    if (isNetworkError(error)) {
      return readCached(true);
    }
    return {
      expenses: [],
      settlements: [],
      error: error?.message || "Failed to load group calculation data.",
      isNetworkError: false
    };
  }
};

/**
 * Counts confirmed settlements involving the user, falling back to SQLite when offline.
 */
export const getConfirmedSettlementsCountForUser = async (
  userId: string,
  options?: { allowRemote?: boolean }
): Promise<{ count: number; error: string | null; source?: CacheSource }> => {
  const allowRemote = options?.allowRemote !== false;

  const readCachedCount = async () => {
    try {
      const rows = await getAllSettlementsForAccount(userId);
      const count = rows.filter(
        (s) => s.status === "confirmed" && (s.payer_id === userId || s.receiver_id === userId)
      ).length;
      return { count, error: null, source: "cache" as const };
    } catch (err: any) {
      return { count: 0, error: err?.message || "Failed to count cached settlements.", source: "cache" as const };
    }
  };

  if (!allowRemote) {
    return readCachedCount();
  }

  try {
    const { count, error } = await supabase
      .from("settlements")
      .select("id", { count: "exact", head: true })
      .eq("status", "confirmed")
      .or(`payer_id.eq.${userId},receiver_id.eq.${userId}`);

    if (error) throw error;
    return { count: count || 0, error: null, source: "remote" };
  } catch (error: any) {
    if (isNetworkError(error)) {
      return readCachedCount();
    }
    return { count: 0, error: error?.message || "Failed to count confirmed settlements." };
  }
};
