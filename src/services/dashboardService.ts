import {
  getAllExpensesForAccount,
  getAllGroupMembersForAccount,
  getAllProfilesForAccount,
  getAllSettlementsForAccount,
  getAllSplitsForAccount,
  getGroupsForAccount,
  getPendingExpensesForAccount,
  getPendingSplitsForAccount,
  getSyncMetadata,
  isLocalPendingId,
  nowIso,
  saveDashboardSnapshot,
  setSyncMetadata,
  upsertExpenses,
  upsertProfiles,
  type ExpenseSyncStatus,
  type UpsertExpenseInput,
  type UpsertGroupMemberInput,
  type UpsertProfileInput,
  type UpsertSettlementInput
} from "../db";
import { isNetworkError, supabase } from "../lib/supabase";
import { getUserGroups, type CacheSource } from "./groupService";
import { calculateGroupBalances, type ExpenseSplit } from "./splitService";

// ─── Public Types ─────────────────────────────────────────────────────────────

export type GroupSummary = {
  groupId: string;
  groupName: string;
  memberCount: number;
  totalExpenses: number;
  userNetBalance: number;
  lastActivityAt: string;
  pendingExpensesCount?: number;
};

export type ActivityType =
  | "expense"
  | "settlement_pending"
  | "settlement_confirmed"
  | "settlement_rejected"
  | "group_created";

export type ActivityItem = {
  id: string;
  type: ActivityType;
  title: string;
  subtitle: string;
  amount: number | null;
  timestamp: string;
  groupId: string;
  groupName: string;
  sync_status?: ExpenseSyncStatus;
};

export type PendingAction = {
  settlementId: string;
  groupId: string;
  groupName: string;
  payerName: string;
  amount: number;
};

export type DashboardExpense = {
  id: string;
  title: string;
  amount: number;
  paid_by: string;
  group_id: string;
  created_at: string;
  payerName: string;
  groupName: string;
  sync_status?: ExpenseSyncStatus;
  sync_error?: string | null;
};

export type DashboardData = {
  totalOwed: number;
  totalOwedToMe: number;
  netBalance: number;
  groupSummaries: GroupSummary[];
  recentActivity: ActivityItem[];
  pendingActions: PendingAction[];
  allExpenses: DashboardExpense[];
};

// ─── Internal Bulk Types ──────────────────────────────────────────────────────

type BulkMember = {
  user_id: string;
  group_id: string;
  profiles: { full_name: string; email: string; avatar_url: string | null } | null;
};

type BulkExpense = {
  id: string;
  title: string;
  amount: number;
  paid_by: string;
  group_id: string;
  created_at: string;
  profiles: { full_name: string; email: string; avatar_url: string | null } | null;
};

type BulkSettlement = {
  id: string;
  group_id: string;
  payer_id: string;
  receiver_id: string;
  amount: number;
  status: string;
  settled_at: string;
  notes: string | null;
  payer: { full_name: string; email: string; avatar_url: string | null } | null;
  receiver: { full_name: string; email: string; avatar_url: string | null } | null;
};

// ─── Empty Result ─────────────────────────────────────────────────────────────

const emptyDashboard: DashboardData = {
  totalOwed: 0,
  totalOwedToMe: 0,
  netBalance: 0,
  groupSummaries: [],
  recentActivity: [],
  pendingActions: [],
  allExpenses: [],
};

// ─── Main Service ─────────────────────────────────────────────────────────────

/**
 * Fetches all dashboard data for a user in 5 queries across 2 parallel rounds.
 *
 * Round 1 (parallel, triggered by groupIds):
 *   Q1  getUserGroups        — group list + member counts + expense amounts
 *   Q2  group_members.in()   — all members + profiles for all groups
 *   Q3  expenses.in()        — all expenses + payer profiles, newest first
 *   Q4  settlements.in()     — all settlements + payer/receiver profiles
 *
 * Round 2 (sequential — requires expenseIds from Q3):
 *   Q5  expense_splits.in()  — all splits for the balance engine
 *
 * Zero N+1 pattern. Query count is constant regardless of group count.
 */
export type DashboardResult = {
  data: DashboardData | null;
  error: string | null;
  source?: CacheSource;
  lastSyncedAt?: string | null;
  isNetworkError?: boolean;
};

async function buildDashboardFromCache(
  userId: string,
  networkFallback: boolean
): Promise<DashboardResult> {
  try {
    const [
      cachedGroups,
      allMembers,
      allExpenses,
      allSplits,
      allSettlements,
      allProfiles,
      dashMeta,
      groupsMeta
    ] = await Promise.all([
      getGroupsForAccount(userId),
      getAllGroupMembersForAccount(userId),
      getAllExpensesForAccount(userId),
      getAllSplitsForAccount(userId),
      getAllSettlementsForAccount(userId),
      getAllProfilesForAccount(userId),
      getSyncMetadata(userId, "dashboard"),
      getSyncMetadata(userId, "groups")
    ]);

    const lastSyncedAt = dashMeta?.last_synced_at || groupsMeta?.last_synced_at || null;

    if (cachedGroups.length === 0 && !lastSyncedAt) {
      return {
        data: null,
        error: "No saved dashboard information is available offline yet.",
        source: "cache",
        lastSyncedAt: null,
        isNetworkError: true
      };
    }

    if (cachedGroups.length === 0) {
      return {
        data: emptyDashboard,
        error: null,
        source: "cache",
        lastSyncedAt,
        isNetworkError: networkFallback
      };
    }

    const profileMap = new Map(allProfiles.map((p) => [p.id, p]));
    const groupNameMap: Record<string, string> = {};
    const groupCreatedAtMap: Record<string, string> = {};
    const membersByGroup: Record<string, { user_id: string }[]> = {};
    const expensesByGroup: Record<string, typeof allExpenses> = {};
    const userExpensesByGroup: Record<string, { id: string; amount: number; paid_by: string }[]> = {};
    const userSplitsByGroup: Record<string, ExpenseSplit[]> = {};
    const userSettlementsByGroup: Record<string, any[]> = {};
    const latestExpenseAtMap: Record<string, string> = {};
    const latestSettlementAtMap: Record<string, string> = {};
    const pendingCountByGroup: Record<string, number> = {};

    const expenseGroupMap: Record<string, string> = {};
    for (const e of allExpenses) {
      expenseGroupMap[e.id] = e.group_id;
    }

    for (const g of cachedGroups) {
      groupNameMap[g.id] = g.name;
      groupCreatedAtMap[g.id] = g.created_at;
      membersByGroup[g.id] = [];
      expensesByGroup[g.id] = [];
      userExpensesByGroup[g.id] = [];
      userSplitsByGroup[g.id] = [];
      userSettlementsByGroup[g.id] = [];
      pendingCountByGroup[g.id] = 0;
    }

    for (const m of allMembers) {
      if (membersByGroup[m.group_id]) {
        membersByGroup[m.group_id].push({ user_id: m.user_id });
      }
    }

    for (const e of allExpenses) {
      if (expensesByGroup[e.group_id]) {
        expensesByGroup[e.group_id].push(e);
        if (e.sync_status && e.sync_status !== "synced") {
          pendingCountByGroup[e.group_id] = (pendingCountByGroup[e.group_id] || 0) + 1;
        }
        if (!latestExpenseAtMap[e.group_id] || e.created_at > latestExpenseAtMap[e.group_id]) {
          latestExpenseAtMap[e.group_id] = e.created_at;
        }
      }
      if (e.paid_by === userId && userExpensesByGroup[e.group_id]) {
        userExpensesByGroup[e.group_id].push({
          id: e.id,
          amount: e.amount,
          paid_by: e.paid_by
        });
      }
    }

    for (const s of allSplits) {
      const gid = expenseGroupMap[s.expense_id];
      if (s.user_id === userId && gid && userSplitsByGroup[gid]) {
        userSplitsByGroup[gid].push({
          id: s.id,
          expense_id: s.expense_id,
          user_id: s.user_id,
          amount_owed: s.amount_owed
        });
      }
    }

    for (const st of allSettlements) {
      if (
        !latestSettlementAtMap[st.group_id] ||
        st.settled_at > latestSettlementAtMap[st.group_id]
      ) {
        latestSettlementAtMap[st.group_id] = st.settled_at;
      }
      if (
        st.status === "confirmed" &&
        (st.payer_id === userId || st.receiver_id === userId) &&
        userSettlementsByGroup[st.group_id]
      ) {
        userSettlementsByGroup[st.group_id].push(st);
      }
    }

    let totalOwed = 0;
    let totalOwedToMe = 0;

    const groupSummaries: GroupSummary[] = cachedGroups.map((g) => {
      const groupMembers = membersByGroup[g.id].map((m) => ({
        user_id: m.user_id,
        profiles: null
      }));

      const { balances } = calculateGroupBalances(
        groupMembers,
        userExpensesByGroup[g.id],
        userSplitsByGroup[g.id],
        userSettlementsByGroup[g.id]
      );

      const userBalance = balances.find((b) => b.userId === userId);
      const userNetBalance = parseFloat((userBalance?.netBalance ?? 0).toFixed(2));

      if (userNetBalance < -0.01) totalOwed += Math.abs(userNetBalance);
      else if (userNetBalance > 0.01) totalOwedToMe += userNetBalance;

      const totalExpenses = expensesByGroup[g.id].reduce(
        (sum, e) => sum + e.amount,
        0
      );

      const candidates = [
        latestExpenseAtMap[g.id],
        latestSettlementAtMap[g.id],
        groupCreatedAtMap[g.id]
      ].filter(Boolean) as string[];
      const lastActivityAt = candidates.sort().reverse()[0];

      return {
        groupId: g.id,
        groupName: g.name,
        memberCount: groupMembers.length,
        totalExpenses: parseFloat(totalExpenses.toFixed(2)),
        userNetBalance,
        lastActivityAt,
        pendingExpensesCount: pendingCountByGroup[g.id] || 0
      };
    });

    groupSummaries.sort(
      (a, b) => new Date(b.lastActivityAt).getTime() - new Date(a.lastActivityAt).getTime()
    );

    const activityItems: ActivityItem[] = [];

    for (const g of cachedGroups) {
      activityItems.push({
        id: `group-${g.id}`,
        type: "group_created",
        title: `"${g.name}" created`,
        subtitle: g.name,
        amount: null,
        timestamp: g.created_at,
        groupId: g.id,
        groupName: g.name
      });
    }

    for (const e of allExpenses.slice(0, 20)) {
      const payerName =
        e.paid_by === userId
          ? "You"
          : profileMap.get(e.paid_by)?.full_name || "Someone";
      activityItems.push({
        id: `expense-${e.id}`,
        type: "expense",
        title: e.title,
        subtitle: `Paid by ${payerName} · ${groupNameMap[e.group_id] || ""}`,
        amount: e.amount,
        timestamp: e.created_at,
        groupId: e.group_id,
        groupName: groupNameMap[e.group_id] || "",
        sync_status: e.sync_status
      });
    }

    for (const s of allSettlements.slice(0, 20)) {
      const type: ActivityType =
        s.status === "confirmed"
          ? "settlement_confirmed"
          : s.status === "rejected"
          ? "settlement_rejected"
          : "settlement_pending";
      const payerName =
        s.payer_id === userId
          ? "You"
          : profileMap.get(s.payer_id)?.full_name || "Someone";
      const receiverName =
        s.receiver_id === userId
          ? "You"
          : profileMap.get(s.receiver_id)?.full_name || "Someone";

      activityItems.push({
        id: `settlement-${s.id}`,
        type,
        title: `${payerName} → ${receiverName}`,
        subtitle: `Payment ${s.status} · ${groupNameMap[s.group_id] || ""}`,
        amount: s.amount,
        timestamp: s.settled_at,
        groupId: s.group_id,
        groupName: groupNameMap[s.group_id] || ""
      });
    }

    const recentActivity = activityItems
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 20);

    const pendingActions: PendingAction[] = allSettlements
      .filter((s) => s.status === "pending" && s.receiver_id === userId)
      .map((s) => ({
        settlementId: s.id,
        groupId: s.group_id,
        groupName: groupNameMap[s.group_id] || "",
        payerName: profileMap.get(s.payer_id)?.full_name || "Someone",
        amount: s.amount
      }));

      const allExpensesForStats: DashboardExpense[] = allExpenses
        .filter((e) => e.paid_by === userId)
        .map((e) => ({
          id: e.id,
          title: e.title,
          amount: e.amount,
          paid_by: e.paid_by,
          group_id: e.group_id,
          created_at: e.created_at,
          payerName: "",
          groupName: groupNameMap[e.group_id] || "",
          sync_status: e.sync_status,
          sync_error: e.sync_error ?? null
        }));

    return {
      data: {
        totalOwed: parseFloat(totalOwed.toFixed(2)),
        totalOwedToMe: parseFloat(totalOwedToMe.toFixed(2)),
        netBalance: parseFloat((totalOwedToMe - totalOwed).toFixed(2)),
        groupSummaries,
        recentActivity,
        pendingActions,
        allExpenses: allExpensesForStats
      },
      error: null,
      source: "cache",
      lastSyncedAt,
      isNetworkError: networkFallback
    };
  } catch (cacheErr: any) {
    console.error("Error building cached dashboard:", cacheErr);
    return {
      data: null,
      error: cacheErr?.message || "Failed to read cached dashboard data.",
      source: "cache",
      lastSyncedAt: null,
      isNetworkError: networkFallback
    };
  }
}

export const getDashboardData = async (
  userId: string,
  options?: { allowRemote?: boolean }
): Promise<DashboardResult> => {
  const allowRemote = options?.allowRemote !== false;

  if (!allowRemote) {
    return buildDashboardFromCache(userId, false);
  }

  try {
    // ── Round 1a: groups (skip SQLite write; saveDashboardSnapshot persists the full snapshot atomically) ──
    const groupsStart = Date.now();
    const groupsRes = await getUserGroups(userId, { allowRemote: true, cacheMode: "none" });
    if (__DEV__) {
      console.log(`[BudgetBuddy] Group Fetch Time took: ${Date.now() - groupsStart}ms`);
    }
    if (groupsRes.source === "cache") {
      return buildDashboardFromCache(userId, true);
    }
    if (groupsRes.error) throw new Error(groupsRes.error);

    const groupsData = groupsRes.data || [];
    if (groupsData.length === 0) {
      const syncedAt = await saveDashboardSnapshot(userId, {
        groups: [],
        membersByGroup: {},
        profiles: [],
        expenses: [],
        splits: [],
        settlements: []
      }).catch(() => nowIso());
      return {
        data: emptyDashboard,
        error: null,
        source: "remote",
        lastSyncedAt: syncedAt,
        isNetworkError: false
      };
    }

    const groupIds = groupsData.map((g) => g.id);

    const groupNameMap: Record<string, string> = {};
    const groupCreatedAtMap: Record<string, string> = {};
    groupsData.forEach((g) => {
      groupNameMap[g.id] = g.name;
      groupCreatedAtMap[g.id] = g.created_at;
    });

    // ── Round 1b: parallel bulk fetches ───────────────────────────────────
    const parallelStart = Date.now();
    const [
      membersRes,
      userExpensesRes,
      userSplitsRes,
      userSettlementsRes,
      recentExpensesRes,
      recentSettlementsRes,
      latestExpsRes,
      latestSetsRes,
      pendingSettlementsRes
    ] = await Promise.all([
      // 1. Members (without profiles join to save weight)
      supabase
        .from("group_members")
        .select("user_id, group_id, joined_at")
        .in("group_id", groupIds),
      // 2. User paid expenses (for balance calculation + cache)
      supabase
        .from("expenses")
        .select("id, title, amount, paid_by, group_id, notes, created_at")
        .eq("paid_by", userId)
        .in("group_id", groupIds),
      // 3. User splits (for balance calculation + parent expense cache)
      supabase
        .from("expense_splits")
        .select("id, expense_id, user_id, amount_owed, expenses!inner(id, title, amount, paid_by, group_id, notes, created_at)")
        .eq("user_id", userId)
        .in("expenses.group_id", groupIds),
      // 4. User confirmed settlements (for balance calculation + cache)
      supabase
        .from("settlements")
        .select("id, group_id, payer_id, receiver_id, amount, settled_at, status, confirmed_at, confirmed_by, notes")
        .eq("status", "confirmed")
        .in("group_id", groupIds)
        .or(`payer_id.eq.${userId},receiver_id.eq.${userId}`),
      // 5. Recent expenses (limit 20)
      supabase
        .from("expenses")
        .select("id, title, amount, paid_by, group_id, notes, created_at, profiles:paid_by ( full_name, email, avatar_url )")
        .in("group_id", groupIds)
        .order("created_at", { ascending: false })
        .limit(20),
      // 6. Recent settlements (limit 20)
      supabase
        .from("settlements")
        .select("id, group_id, payer_id, receiver_id, amount, status, settled_at, confirmed_at, confirmed_by, notes, payer:payer_id ( full_name, email, avatar_url ), receiver:receiver_id ( full_name, email, avatar_url )")
        .in("group_id", groupIds)
        .order("settled_at", { ascending: false })
        .limit(20),
      // 7. Latest expense timestamps (limit 50)
      supabase
        .from("expenses")
        .select("group_id, created_at")
        .in("group_id", groupIds)
        .order("created_at", { ascending: false })
        .limit(50),
      // 8. Latest settlement timestamps (limit 50)
      supabase
        .from("settlements")
        .select("group_id, settled_at")
        .in("group_id", groupIds)
        .order("settled_at", { ascending: false })
        .limit(50),
      // 9. Pending settlements (user is receiver)
      supabase
        .from("settlements")
        .select("id, group_id, payer_id, receiver_id, amount, status, settled_at, confirmed_at, confirmed_by, notes, payer:payer_id ( full_name, email, avatar_url )")
        .eq("status", "pending")
        .eq("receiver_id", userId)
        .in("group_id", groupIds),
    ]);
    if (__DEV__) {
      console.log(`[BudgetBuddy] Parallel Fetch took: ${Date.now() - parallelStart}ms`);
    }

    const failedQuery = [
      membersRes,
      userExpensesRes,
      userSplitsRes,
      userSettlementsRes,
      recentExpensesRes,
      recentSettlementsRes,
      latestExpsRes,
      latestSetsRes,
      pendingSettlementsRes
    ].find((res) => res.error);

    if (failedQuery?.error) {
      throw failedQuery.error;
    }

    const allMembers = (membersRes.data || []) as any[];
    const userExpenses = (userExpensesRes.data || []) as any[];
    const userSplits = (userSplitsRes.data || []).map((s: any) => ({
      id: s.id,
      expense_id: s.expense_id,
      user_id: s.user_id,
      amount_owed: s.amount_owed
    }));
    const userSettlements = (userSettlementsRes.data || []) as any[];
    const recentExpenses = (recentExpensesRes.data || []) as any[];
    const recentSettlements = (recentSettlementsRes.data || []) as any[];
    const latestExps = (latestExpsRes.data || []) as any[];
    const latestSets = (latestSetsRes.data || []) as any[];
    const pendingSettlements = (pendingSettlementsRes.data || []) as any[];

    // ── Partition by group ─────────────────────────────────────────────────
    const membersByGroup: Record<string, any[]> = {};
    const userExpensesByGroup: Record<string, any[]> = {};
    const userSplitsByGroup: Record<string, ExpenseSplit[]> = {};
    const userSettlementsByGroup: Record<string, any[]> = {};
    const latestExpenseAtMap: Record<string, string> = {};
    const latestSettlementAtMap: Record<string, string> = {};

    groupIds.forEach((gid) => {
      membersByGroup[gid] = [];
      userExpensesByGroup[gid] = [];
      userSplitsByGroup[gid] = [];
      userSettlementsByGroup[gid] = [];
    });

    allMembers.forEach((m) => { if (membersByGroup[m.group_id]) membersByGroup[m.group_id].push(m); });
    userExpenses.forEach((e) => { if (userExpensesByGroup[e.group_id]) userExpensesByGroup[e.group_id].push(e); });
    
    userSplitsRes.data?.forEach((s: any, idx) => {
      const gid = s.expenses?.group_id;
      if (gid && userSplitsByGroup[gid]) {
        userSplitsByGroup[gid].push(userSplits[idx]);
      }
    });

    userSettlements.forEach((s) => { if (userSettlementsByGroup[s.group_id]) userSettlementsByGroup[s.group_id].push(s); });

    latestExps.forEach((e) => {
      if (!latestExpenseAtMap[e.group_id]) latestExpenseAtMap[e.group_id] = e.created_at;
    });
    latestSets.forEach((s) => {
      if (!latestSettlementAtMap[s.group_id]) latestSettlementAtMap[s.group_id] = s.settled_at;
    });

    // Merge local pending offline expenses & splits (if any) without duplicating remote rows
    const pendingCountByGroup: Record<string, number> = {};
    const mergedRecentExpenses = [...recentExpenses];
    const mergedUserExpenses = [...userExpenses];
    try {
      const [pendingExpenses, pendingSplits, cachedProfiles] = await Promise.all([
        getPendingExpensesForAccount(userId),
        getPendingSplitsForAccount(userId),
        getAllProfilesForAccount(userId)
      ]);
      const cachedProfileMap = new Map(cachedProfiles.map((p) => [p.id, p]));
      const pendingExpenseGroupMap: Record<string, string> = {};
      const existingUserExpIds = new Set(userExpenses.map((e) => e.id));
      const existingRecentExpIds = new Set(recentExpenses.map((e) => e.id));
      const existingUserSplitIds = new Set(userSplits.map((s) => s.id));

      for (const pe of pendingExpenses) {
        pendingExpenseGroupMap[pe.id] = pe.group_id;
        if (!groupNameMap[pe.group_id]) {
          continue;
        }
        pendingCountByGroup[pe.group_id] = (pendingCountByGroup[pe.group_id] || 0) + 1;
        if (!latestExpenseAtMap[pe.group_id] || pe.created_at > latestExpenseAtMap[pe.group_id]) {
          latestExpenseAtMap[pe.group_id] = pe.created_at;
        }
        if (pe.paid_by === userId && !existingUserExpIds.has(pe.id) && userExpensesByGroup[pe.group_id]) {
          existingUserExpIds.add(pe.id);
          const payerExp = {
            id: pe.id,
            amount: pe.amount,
            paid_by: pe.paid_by,
            group_id: pe.group_id
          };
          userExpensesByGroup[pe.group_id].push(payerExp);
          mergedUserExpenses.push(payerExp);
        }
        if (!existingRecentExpIds.has(pe.id)) {
          existingRecentExpIds.add(pe.id);
          const profile = cachedProfileMap.get(pe.paid_by);
          mergedRecentExpenses.push({
            id: pe.id,
            title: pe.title,
            amount: pe.amount,
            paid_by: pe.paid_by,
            group_id: pe.group_id,
            created_at: pe.created_at,
            sync_status: pe.sync_status,
            profiles: profile
              ? { full_name: profile.full_name, email: profile.email, avatar_url: profile.avatar_url }
              : null
          });
        }
      }

      for (const ps of pendingSplits) {
        const gid = pendingExpenseGroupMap[ps.expense_id];
        if (ps.user_id === userId && gid && userSplitsByGroup[gid] && !existingUserSplitIds.has(ps.id)) {
          existingUserSplitIds.add(ps.id);
          userSplitsByGroup[gid].push({
            id: ps.id,
            expense_id: ps.expense_id,
            user_id: ps.user_id,
            amount_owed: ps.amount_owed
          });
        }
      }
    } catch (pendingErr) {
      console.warn("[dashboardService] Failed to merge pending offline expenses:", pendingErr);
    }

    // ── Calculate per-group balances ───────────────────────────────────────
    const balanceCalcStart = Date.now();
    let totalOwed = 0;
    let totalOwedToMe = 0;

    const groupSummaries: GroupSummary[] = groupIds.map((gid) => {
      const groupMembers = membersByGroup[gid].map((m) => ({ user_id: m.user_id, profiles: null }));
      const groupExpenses = userExpensesByGroup[gid];
      const groupSplits = userSplitsByGroup[gid];
      const groupSettlements = userSettlementsByGroup[gid];

      const { balances } = calculateGroupBalances(
        groupMembers,
        groupExpenses,
        groupSplits,
        groupSettlements
      );

      const userBalance = balances.find((b) => b.userId === userId);
      const userNetBalance = parseFloat((userBalance?.netBalance ?? 0).toFixed(2));

      if (userNetBalance < -0.01) totalOwed += Math.abs(userNetBalance);
      else if (userNetBalance > 0.01) totalOwedToMe += userNetBalance;

      // Group totals are pre-calculated in getUserGroups (expenses(amount))
      const targetGroup = groupsData.find((g) => g.id === gid);
      const totalExpenses = (targetGroup?.expenses || []).reduce(
        (sum, e) => sum + parseFloat(e.amount as any),
        0
      );

      // Last activity = max(latest expense, latest settlement, group created_at)
      const candidates = [
        latestExpenseAtMap[gid],
        latestSettlementAtMap[gid],
        groupCreatedAtMap[gid],
      ].filter(Boolean) as string[];
      const lastActivityAt = candidates.sort().reverse()[0];

      return {
        groupId: gid,
        groupName: groupNameMap[gid],
        memberCount: groupMembers.length,
        totalExpenses: parseFloat(totalExpenses.toFixed(2)),
        userNetBalance,
        lastActivityAt,
        pendingExpensesCount: pendingCountByGroup[gid] || 0,
      };
    });

    groupSummaries.sort(
      (a, b) => new Date(b.lastActivityAt).getTime() - new Date(a.lastActivityAt).getTime()
    );
    if (__DEV__) {
      console.log(`[BudgetBuddy] Balance Calculation took: ${Date.now() - balanceCalcStart}ms`);
    }

    // ── Build activity feed ────────────────────────────────────────────────
    const activityItems: ActivityItem[] = [];

    groupsData.forEach((g) => {
      activityItems.push({
        id: `group-${g.id}`,
        type: "group_created",
        title: `"${g.name}" created`,
        subtitle: g.name,
        amount: null,
        timestamp: g.created_at,
        groupId: g.id,
        groupName: g.name,
      });
    });

    mergedRecentExpenses.forEach((e) => {
      const payerName = e.paid_by === userId ? "You" : (e.profiles?.full_name || "Someone");
      activityItems.push({
        id: `expense-${e.id}`,
        type: "expense",
        title: e.title,
        subtitle: `Paid by ${payerName} · ${groupNameMap[e.group_id] || ""}`,
        amount: parseFloat(e.amount as any),
        timestamp: e.created_at,
        groupId: e.group_id,
        groupName: groupNameMap[e.group_id] || "",
        sync_status: e.sync_status,
      });
    });

    recentSettlements.forEach((s) => {
      const type: ActivityType =
        s.status === "confirmed" ? "settlement_confirmed"
        : s.status === "rejected" ? "settlement_rejected"
        : "settlement_pending";

      const payerName = s.payer_id === userId ? "You" : (s.payer?.full_name || "Someone");
      const receiverName = s.receiver_id === userId ? "You" : (s.receiver?.full_name || "Someone");

      activityItems.push({
        id: `settlement-${s.id}`,
        type,
        title: `${payerName} → ${receiverName}`,
        subtitle: `Payment ${s.status} · ${groupNameMap[s.group_id] || ""}`,
        amount: parseFloat(s.amount as any),
        timestamp: s.settled_at,
        groupId: s.group_id,
        groupName: groupNameMap[s.group_id] || "",
      });
    });

    const recentActivity = activityItems
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 20);

    // ── Pending actions ────────────────────────────────────────────────────
    const pendingActions: PendingAction[] = pendingSettlements.map((s) => ({
      settlementId: s.id,
      groupId: s.group_id,
      groupName: groupNameMap[s.group_id] || "",
      payerName: s.payer?.full_name || "Someone",
      amount: parseFloat(s.amount as any),
    }));

    // ── Flat user-paid expenses for Profile screen stats ───────────────────
    const allExpensesForStats: DashboardExpense[] = mergedUserExpenses.map((e) => ({
      id: e.id,
      title: "",
      amount: 0,
      paid_by: e.paid_by,
      group_id: e.group_id,
      created_at: "",
      payerName: "",
      groupName: "",
    }));

    // ── Persist atomic SQLite snapshot ─────────────────────────────────────
    const syncedAt = nowIso();
    try {
      const profileMap = new Map<string, UpsertProfileInput>();
      const expenseMap = new Map<string, UpsertExpenseInput>();
      const settlementMap = new Map<string, UpsertSettlementInput>();
      const membersSnapshot: Record<string, UpsertGroupMemberInput[]> = {};

      for (const gid of groupIds) {
        membersSnapshot[gid] = (membersByGroup[gid] || []).map((m: any) => ({
          group_id: gid,
          user_id: m.user_id,
          joined_at: m.joined_at ?? null,
          synced_at: syncedAt
        }));
      }

      for (const g of groupsData) {
        // Also seed remote expenses from getUserGroups if present
        for (const e of (g as any).expenses || []) {
          if (e?.id && !isLocalPendingId(e.id) && e?.title && e?.paid_by && e?.created_at) {
            expenseMap.set(e.id, {
              id: e.id,
              group_id: g.id,
              title: e.title,
              amount: parseFloat(e.amount as any),
              paid_by: e.paid_by,
              notes: e.notes ?? null,
              created_at: e.created_at,
              synced_at: syncedAt
            });
          }
        }
      }

      for (const e of userExpenses) {
        expenseMap.set(e.id, {
          id: e.id,
          group_id: e.group_id,
          title: e.title,
          amount: parseFloat(e.amount as any),
          paid_by: e.paid_by,
          notes: e.notes ?? null,
          created_at: e.created_at,
          synced_at: syncedAt
        });
      }

      for (const s of userSplitsRes.data || []) {
        const exp = (s as any).expenses;
        if (exp?.id && !expenseMap.has(exp.id)) {
          expenseMap.set(exp.id, {
            id: exp.id,
            group_id: exp.group_id,
            title: exp.title,
            amount: parseFloat(exp.amount as any),
            paid_by: exp.paid_by,
            notes: exp.notes ?? null,
            created_at: exp.created_at,
            synced_at: syncedAt
          });
        }
      }

      for (const e of recentExpenses) {
        expenseMap.set(e.id, {
          id: e.id,
          group_id: e.group_id,
          title: e.title,
          amount: parseFloat(e.amount as any),
          paid_by: e.paid_by,
          notes: e.notes ?? null,
          created_at: e.created_at,
          synced_at: syncedAt
        });
        if (e.profiles) {
          profileMap.set(e.paid_by, {
            id: e.paid_by,
            full_name: e.profiles.full_name,
            email: e.profiles.email,
            avatar_url: e.profiles.avatar_url,
            synced_at: syncedAt
          });
        }
      }

      const collectSettlement = (st: any) => {
        settlementMap.set(st.id, {
          id: st.id,
          group_id: st.group_id,
          payer_id: st.payer_id,
          receiver_id: st.receiver_id,
          amount: parseFloat(st.amount as any),
          settled_at: st.settled_at,
          status: st.status,
          confirmed_at: st.confirmed_at ?? null,
          confirmed_by: st.confirmed_by ?? null,
          notes: st.notes ?? null,
          synced_at: syncedAt
        });
        if (st.payer) {
          profileMap.set(st.payer_id, {
            id: st.payer_id,
            full_name: st.payer.full_name,
            email: st.payer.email,
            avatar_url: st.payer.avatar_url,
            synced_at: syncedAt
          });
        }
        if (st.receiver) {
          profileMap.set(st.receiver_id, {
            id: st.receiver_id,
            full_name: st.receiver.full_name,
            email: st.receiver.email,
            avatar_url: st.receiver.avatar_url,
            synced_at: syncedAt
          });
        }
      };

      userSettlements.forEach(collectSettlement);
      recentSettlements.forEach(collectSettlement);
      pendingSettlements.forEach(collectSettlement);

      await saveDashboardSnapshot(userId, {
        groups: groupsData.map((g) => ({
          id: g.id,
          name: g.name,
          created_by: g.created_by,
          created_at: g.created_at,
          synced_at: syncedAt
        })),
        membersByGroup: membersSnapshot,
        profiles: Array.from(profileMap.values()),
        expenses: Array.from(expenseMap.values()),
        splits: userSplits
          .filter((s: any) => expenseMap.has(s.expense_id))
          .map((s: any) => ({
            id: s.id,
            expense_id: s.expense_id,
            user_id: s.user_id,
            amount_owed: parseFloat(s.amount_owed as any),
            synced_at: syncedAt
          })),
        settlements: Array.from(settlementMap.values()),
        syncedAt
      });
    } catch (cacheErr) {
      console.warn("[dashboardService] Failed to persist dashboard snapshot:", cacheErr);
    }

    return {
      data: {
        totalOwed: parseFloat(totalOwed.toFixed(2)),
        totalOwedToMe: parseFloat(totalOwedToMe.toFixed(2)),
        netBalance: parseFloat((totalOwedToMe - totalOwed).toFixed(2)),
        groupSummaries,
        recentActivity,
        pendingActions,
        allExpenses: allExpensesForStats,
      },
      error: null,
      source: "remote",
      lastSyncedAt: syncedAt,
      isNetworkError: false,
    };
  } catch (err: any) {
    const offline = isNetworkError(err);
    if (offline) {
      return buildDashboardFromCache(userId, true);
    }
    console.error("Error in getDashboardData:", err);
    return {
      data: null,
      error: err?.message || "Failed to load dashboard data.",
      isNetworkError: false,
    };
  }
};

export const getExpenseHistory = async (
  userId: string,
  options?: { allowRemote?: boolean }
): Promise<{
  data: DashboardExpense[] | null;
  error: string | null;
  source?: CacheSource;
  lastSyncedAt?: string | null;
  isNetworkError?: boolean;
}> => {
  const allowRemote = options?.allowRemote !== false;

  const readCachedHistory = async (networkFallback: boolean) => {
    try {
      const [cachedGroups, cachedExpenses, cachedProfiles, historyMeta, dashMeta] = await Promise.all([
        getGroupsForAccount(userId),
        getAllExpensesForAccount(userId),
        getAllProfilesForAccount(userId),
        getSyncMetadata(userId, "history"),
        getSyncMetadata(userId, "dashboard")
      ]);
      const lastSyncedAt = historyMeta?.last_synced_at || dashMeta?.last_synced_at || null;
      if (cachedExpenses.length === 0 && !lastSyncedAt) {
        return {
          data: null,
          error: "No saved expense history available offline yet.",
          source: "cache" as const,
          lastSyncedAt: null,
          isNetworkError: true
        };
      }
      const groupNameMap = new Map(cachedGroups.map((g) => [g.id, g.name]));
      const profileMap = new Map(cachedProfiles.map((p) => [p.id, p]));
        const hydrated: DashboardExpense[] = cachedExpenses.map((e) => ({
          id: e.id,
          title: e.title,
          amount: e.amount,
          paid_by: e.paid_by,
          group_id: e.group_id,
          created_at: e.created_at,
          payerName: e.paid_by === userId ? "You" : profileMap.get(e.paid_by)?.full_name || "Unknown",
          groupName: groupNameMap.get(e.group_id) || "",
          sync_status: e.sync_status,
          sync_error: e.sync_error ?? null
        }));
      return {
        data: hydrated,
        error: null,
        source: "cache" as const,
        lastSyncedAt,
        isNetworkError: networkFallback
      };
    } catch (cacheErr: any) {
      return {
        data: null,
        error: cacheErr?.message || "Failed to load cached history.",
        source: "cache" as const,
        lastSyncedAt: null,
        isNetworkError: networkFallback
      };
    }
  };

  if (!allowRemote) {
    return readCachedHistory(false);
  }

  try {
    const groupsRes = await getUserGroups(userId, { allowRemote: true, cacheMode: "groups_only" });
    if (groupsRes.source === "cache") {
      return readCachedHistory(true);
    }
    if (groupsRes.error) throw new Error(groupsRes.error);

    const groupsData = groupsRes.data || [];
    if (groupsData.length === 0) {
      const syncedAt = nowIso();
      await setSyncMetadata(userId, "history", syncedAt).catch(() => {});
      return {
        data: [],
        error: null,
        source: "remote",
        lastSyncedAt: syncedAt,
        isNetworkError: false
      };
    }
    const groupIds = groupsData.map((g) => g.id);
    const groupNameMap: Record<string, string> = {};
    groupsData.forEach((g) => {
      groupNameMap[g.id] = g.name;
    });

    const { data: expensesData, error: expensesError } = await supabase
      .from("expenses")
      .select("id, title, amount, paid_by, group_id, notes, created_at, profiles:paid_by ( full_name, email, avatar_url )")
      .in("group_id", groupIds)
      .order("created_at", { ascending: false });

    if (expensesError) throw expensesError;

    const rawExpenses = (expensesData || []) as any[];
    const syncedAt = nowIso();

    try {
      const profileMap = new Map<string, UpsertProfileInput>();
      const expensesToCache: UpsertExpenseInput[] = [];
      for (const e of rawExpenses) {
        expensesToCache.push({
          id: e.id,
          group_id: e.group_id,
          title: e.title,
          amount: parseFloat(e.amount as any),
          paid_by: e.paid_by,
          notes: e.notes ?? null,
          created_at: e.created_at,
          synced_at: syncedAt
        });
        if (e.profiles) {
          profileMap.set(e.paid_by, {
            id: e.paid_by,
            full_name: e.profiles.full_name,
            email: e.profiles.email,
            avatar_url: e.profiles.avatar_url,
            synced_at: syncedAt
          });
        }
      }
      if (profileMap.size > 0) {
        await upsertProfiles(userId, Array.from(profileMap.values()));
      }
      if (expensesToCache.length > 0) {
        await upsertExpenses(userId, expensesToCache);
      }
      await setSyncMetadata(userId, "history", syncedAt);
    } catch (cacheErr) {
      console.warn("[dashboardService] Failed to cache expense history:", cacheErr);
    }

      const allExpensesForHistory: DashboardExpense[] = rawExpenses.map((e: any) => ({
        id: e.id,
        title: e.title,
        amount: parseFloat(e.amount as any),
        paid_by: e.paid_by,
        group_id: e.group_id,
        created_at: e.created_at,
        payerName: e.paid_by === userId ? "You" : (e.profiles?.full_name || "Unknown"),
        groupName: groupNameMap[e.group_id] || "",
        sync_status: "synced",
        sync_error: null
      }));

      try {
        const [pendingExpenses, cachedProfiles] = await Promise.all([
          getPendingExpensesForAccount(userId),
          getAllProfilesForAccount(userId)
        ]);
        if (pendingExpenses.length > 0) {
          const cachedProfileMap = new Map(cachedProfiles.map((p) => [p.id, p]));
          const seenIds = new Set(allExpensesForHistory.map((e) => e.id));
          for (const pe of pendingExpenses) {
            if (seenIds.has(pe.id)) continue;
            seenIds.add(pe.id);
            allExpensesForHistory.push({
              id: pe.id,
              title: pe.title,
              amount: pe.amount,
              paid_by: pe.paid_by,
              group_id: pe.group_id,
              created_at: pe.created_at,
              payerName: pe.paid_by === userId ? "You" : (cachedProfileMap.get(pe.paid_by)?.full_name || "Unknown"),
              groupName: groupNameMap[pe.group_id] || "",
              sync_status: pe.sync_status,
              sync_error: pe.sync_error ?? null
            });
          }
        allExpensesForHistory.sort(
          (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        );
      }
    } catch (pendingErr) {
      console.warn("[dashboardService] Failed to merge pending history items:", pendingErr);
    }

    return {
      data: allExpensesForHistory,
      error: null,
      source: "remote",
      lastSyncedAt: syncedAt,
      isNetworkError: false
    };
  } catch (err: any) {
    if (isNetworkError(err)) {
      return readCachedHistory(true);
    }
    console.error("Error in getExpenseHistory:", err);
    return {
      data: null,
      error: err.message || "Failed to load history.",
      isNetworkError: false
    };
  }
};
