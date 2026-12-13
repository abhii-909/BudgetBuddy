import {
  assertAccountId,
  buildPlaceholders,
  getAllExpensesForAccount,
  getAllGroupMembersForAccount,
  getGroupById,
  getGroupMembers as getCachedGroupMembers,
  getGroupsForAccount,
  getPendingExpensesForAccount,
  getProfileById,
  getProfilesByIds,
  getSyncMetadata,
  nowIso,
  replaceGroupMembers,
  runInTransaction,
  setSyncMetadata,
  toSqliteNumber,
  upsertGroup,
  upsertProfile,
  upsertProfiles,
  type UpsertExpenseInput,
  type UpsertProfileInput
} from "../db";
import { isNetworkError, supabase } from "../lib/supabase";
import { createNotification, createGroupNotifications } from "./notificationService";

export type CacheSource = "remote" | "cache";

export type ReadCacheOptions = {
  allowRemote?: boolean;
  accountId?: string;
};

export type Group = {
  id: string;
  name: string;
  created_by: string;
  created_at: string;
};

export type GroupDetails = Group & {
  creator: {
    full_name: string;
    email: string;
  } | null;
};

export type MemberProfile = {
  user_id: string;
  joined_at: string;
  profiles: {
    full_name: string;
    email: string;
    avatar_url: string | null;
  } | null;
};

export type SearchedUser = {
  id: string;
  full_name: string;
  email: string;
  avatar_url: string | null;
};

export type CreateGroupResponse = {
  data: Group | null;
  error: string | null;
};

export type GetGroupsResponse = {
  data: (Group & { 
    group_members: { user_id: string }[];
    expenses: { amount: number }[];
  })[] | null;
  error: string | null;
  source?: CacheSource;
  lastSyncedAt?: string | null;
  isNetworkError?: boolean;
};

/**
 * Creates a new group and automatically joins the creator as the first member.
 */
export const createGroup = async (name: string, creatorId: string): Promise<CreateGroupResponse> => {
  try {
    if (!name.trim()) {
      throw new Error("Group name cannot be empty.");
    }

    // 1. Insert into groups
    const { data: groupData, error: groupError } = await supabase
      .from("groups")
      .insert({
        name: name.trim(),
        created_by: creatorId
      })
      .select()
      .single();

    if (groupError) {
      throw groupError;
    }

    if (!groupData) {
      throw new Error("Group was created but no data was returned.");
    }

    // 2. Insert creator into group_members
    const { error: memberError } = await supabase
      .from("group_members")
      .insert({
        group_id: groupData.id,
        user_id: creatorId
      });

    if (memberError) {
      // Rollback the created group to avoid orphaned groups
      await supabase.from("groups").delete().eq("id", groupData.id);
      throw memberError;
    }

    return { data: groupData, error: null };
  } catch (error: any) {
    console.error("Error in createGroup service:", error);
    return {
      data: null,
      error: error.message || "Failed to create group."
    };
  }
};

async function readCachedUserGroups(
  userId: string,
  networkFallback: boolean
): Promise<GetGroupsResponse> {
  try {
    const [cachedGroups, allMembers, allExpenses, groupsMeta, dashMeta] = await Promise.all([
      getGroupsForAccount(userId),
      getAllGroupMembersForAccount(userId),
      getAllExpensesForAccount(userId),
      getSyncMetadata(userId, "groups"),
      getSyncMetadata(userId, "dashboard")
    ]);

    const lastSyncedAt = groupsMeta?.last_synced_at || dashMeta?.last_synced_at || null;

    if (cachedGroups.length === 0 && !lastSyncedAt) {
      return {
        data: null,
        error: "No saved groups available offline.",
        source: "cache",
        lastSyncedAt: null,
        isNetworkError: true
      };
    }

    const membersByGroup: Record<string, { user_id: string }[]> = {};
    for (const m of allMembers) {
      if (!membersByGroup[m.group_id]) membersByGroup[m.group_id] = [];
      membersByGroup[m.group_id].push({ user_id: m.user_id });
    }

    const expensesByGroup: Record<string, { amount: number }[]> = {};
    for (const e of allExpenses) {
      if (!expensesByGroup[e.group_id]) expensesByGroup[e.group_id] = [];
      expensesByGroup[e.group_id].push({ amount: e.amount });
    }

    const hydrated = cachedGroups.map((g) => ({
      id: g.id,
      name: g.name,
      created_by: g.created_by,
      created_at: g.created_at,
      group_members: membersByGroup[g.id] || [],
      expenses: expensesByGroup[g.id] || []
    }));

    return {
      data: hydrated,
      error: null,
      source: "cache",
      lastSyncedAt,
      isNetworkError: networkFallback
    };
  } catch (cacheErr: any) {
    console.error("Error reading cached groups:", cacheErr);
    return {
      data: null,
      error: cacheErr?.message || "Failed to read cached groups.",
      source: "cache",
      lastSyncedAt: null,
      isNetworkError: networkFallback
    };
  }
}

export type GroupCacheMode = "full" | "groups_only" | "none";

/**
 * Fetches all groups that the user is a member of.
 */
export const getUserGroups = async (
  userId: string,
  options?: { allowRemote?: boolean; cacheMode?: GroupCacheMode }
): Promise<GetGroupsResponse> => {
  const allowRemote = options?.allowRemote !== false;
  const cacheMode: GroupCacheMode = options?.cacheMode ?? "full";

  if (!allowRemote) {
    return readCachedUserGroups(userId, false);
  }

  try {
    // 1. Get group IDs the user belongs to
    const { data: memberGroups, error: memberError } = await supabase
      .from("group_members")
      .select("group_id")
      .eq("user_id", userId);

    if (memberError) throw memberError;
    const groupIds = memberGroups?.map((m) => m.group_id) || [];

    if (groupIds.length === 0) {
      const syncedAt = nowIso();
      if (cacheMode !== "none") {
        const scopedId = assertAccountId(userId);
        await runInTransaction(async (db) => {
          await db.runAsync(
            `DELETE FROM cached_groups
             WHERE account_id = ?
               AND id NOT IN (
                 SELECT DISTINCT group_id FROM cached_expenses
                 WHERE account_id = ? AND sync_status != 'synced'
               );`,
            [scopedId, scopedId]
          );
          await db.runAsync(
            `INSERT INTO sync_metadata (account_id, entity_key, last_synced_at)
             VALUES (?, 'groups', ?)
             ON CONFLICT (account_id, entity_key) DO UPDATE SET
               last_synced_at = excluded.last_synced_at;`,
            [scopedId, syncedAt]
          );
        }).catch(() => {});
      }
      return {
        data: [],
        error: null,
        source: "remote",
        lastSyncedAt: syncedAt,
        isNetworkError: false
      };
    }

    // 2. Fetch groups details and all member associations for counting
    const { data, error } = await supabase
      .from("groups")
      .select(`
        id,
        name,
        created_by,
        created_at,
        group_members(user_id),
        expenses(id, title, amount, paid_by, notes, created_at)
      `)
      .in("id", groupIds)
      .order("created_at", { ascending: false });

    if (error) {
      throw error;
    }

    const rawGroups = (data || []) as any[];
    const syncedAt = nowIso();

    if (cacheMode !== "none") {
      try {
        const scopedId = assertAccountId(userId);
        const expensesToCache: UpsertExpenseInput[] = [];
        if (cacheMode === "full") {
          for (const g of rawGroups) {
            for (const exp of g.expenses || []) {
              if (exp?.id && exp?.title && exp?.paid_by && exp?.created_at) {
                expensesToCache.push({
                  id: exp.id,
                  group_id: g.id,
                  title: exp.title,
                  amount: parseFloat(exp.amount as any),
                  paid_by: exp.paid_by,
                  notes: exp.notes ?? null,
                  created_at: exp.created_at,
                  synced_at: syncedAt
                });
              }
            }
          }
        }

        await runInTransaction(async (db) => {
          // 1. Prune stale groups (preserving any group holding local pending expenses) and upsert groups
          const activeIds = rawGroups.map((g) => g.id);
          const placeholders = buildPlaceholders(activeIds.length);
          await db.runAsync(
            `DELETE FROM cached_groups
             WHERE account_id = ?
               AND id NOT IN (${placeholders})
               AND id NOT IN (
                 SELECT DISTINCT group_id FROM cached_expenses
                 WHERE account_id = ? AND sync_status != 'synced'
               );`,
            [scopedId, ...activeIds, scopedId]
          );

          for (const g of rawGroups) {
            await db.runAsync(
              `INSERT INTO cached_groups (
                account_id, id, name, created_by, created_at, synced_at
              ) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT (account_id, id) DO UPDATE SET
                name = excluded.name,
                created_by = excluded.created_by,
                created_at = excluded.created_at,
                synced_at = excluded.synced_at;`,
              [scopedId, g.id, g.name, g.created_by, g.created_at, syncedAt]
            );
          }

          // 2. Replace memberships for active groups inside the same transaction
          for (const g of rawGroups) {
            await db.runAsync(
              "DELETE FROM cached_group_members WHERE account_id = ? AND group_id = ?;",
              [scopedId, g.id]
            );
            const members = (g.group_members || []) as { user_id: string }[];
            for (const m of members) {
              await db.runAsync(
                `INSERT INTO cached_group_members (
                  account_id, group_id, user_id, joined_at, synced_at
                ) VALUES (?, ?, ?, ?, ?);`,
                [scopedId, g.id, m.user_id, null, syncedAt]
              );
            }
          }

          // 3. Upsert expenses only in full cache mode (never overwrite pending rows)
          for (const e of expensesToCache) {
            await db.runAsync(
              `INSERT INTO cached_expenses (
                account_id, id, group_id, title, amount, paid_by, notes, created_at, synced_at,
                sync_status, local_id, server_id, created_offline_at, sync_error
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', NULL, NULL, NULL, NULL)
              ON CONFLICT (account_id, id) DO UPDATE SET
                group_id = excluded.group_id,
                title = excluded.title,
                amount = excluded.amount,
                paid_by = excluded.paid_by,
                notes = COALESCE(excluded.notes, cached_expenses.notes),
                created_at = excluded.created_at,
                synced_at = excluded.synced_at,
                sync_status = 'synced'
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
                e.synced_at ?? syncedAt
              ]
            );
          }

          // 4. Update groups sync timestamp
          await db.runAsync(
            `INSERT INTO sync_metadata (account_id, entity_key, last_synced_at)
             VALUES (?, 'groups', ?)
             ON CONFLICT (account_id, entity_key) DO UPDATE SET
               last_synced_at = excluded.last_synced_at;`,
            [scopedId, syncedAt]
          );
        });
      } catch (cacheErr) {
        console.warn("[groupService] Failed to cache groups in SQLite:", cacheErr);
      }
    }

    let mergedGroups = rawGroups;
    try {
      const pendingExpenses = await getPendingExpensesForAccount(userId);
      if (pendingExpenses.length > 0) {
        const pendingByGroup: Record<string, typeof pendingExpenses> = {};
        for (const exp of pendingExpenses) {
          if (!pendingByGroup[exp.group_id]) pendingByGroup[exp.group_id] = [];
          pendingByGroup[exp.group_id].push(exp);
        }

        mergedGroups = rawGroups.map((g) => {
          const groupPending = pendingByGroup[g.id];
          if (!groupPending || groupPending.length === 0) {
            return g;
          }
          const existingExpenses = Array.isArray(g.expenses) ? g.expenses : [];
          const existingIds = new Set(existingExpenses.map((e: any) => e?.id).filter(Boolean));
          const additions = groupPending
            .filter((p) => !existingIds.has(p.id))
            .map((p) => ({
              id: p.id,
              title: p.title,
              amount: p.amount,
              paid_by: p.paid_by,
              notes: p.notes,
              created_at: p.created_at,
              sync_status: p.sync_status
            }));
          return {
            ...g,
            expenses: [...existingExpenses, ...additions]
          };
        });
      }
    } catch (pendingErr) {
      console.warn("[groupService] Failed to merge pending expenses:", pendingErr);
    }

    return {
      data: mergedGroups as any,
      error: null,
      source: "remote",
      lastSyncedAt: syncedAt,
      isNetworkError: false
    };
  } catch (error: any) {
    if (isNetworkError(error)) {
      return readCachedUserGroups(userId, true);
    }
    console.error("Error in getUserGroups service:", error);
    return {
      data: null,
      error: error.message || "Failed to retrieve groups.",
      isNetworkError: false
    };
  }
};

/**
 * Fetches a single group's details including the creator's profile data.
 */
export const getGroupDetails = async (
  groupId: string,
  options?: ReadCacheOptions
): Promise<{
  data: GroupDetails | null;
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
      const [groupRow, meta] = await Promise.all([
        getGroupById(accountId, groupId),
        getSyncMetadata(accountId, `group:${groupId}:details`)
      ]);
      const lastSyncedAt = meta?.last_synced_at || groupRow?.synced_at || null;
      if (!groupRow) {
        return {
          data: null,
          error: "Group details are not saved offline yet.",
          source: "cache" as const,
          lastSyncedAt,
          isNetworkError: true
        };
      }
      const creatorProfile = await getProfileById(accountId, groupRow.created_by);
      return {
        data: {
          id: groupRow.id,
          name: groupRow.name,
          created_by: groupRow.created_by,
          created_at: groupRow.created_at,
          creator: creatorProfile
            ? { full_name: creatorProfile.full_name, email: creatorProfile.email }
            : null
        },
        error: null,
        source: "cache" as const,
        lastSyncedAt,
        isNetworkError: networkFallback
      };
    } catch (cacheErr: any) {
      return {
        data: null,
        error: cacheErr?.message || "Failed to read cached group details.",
        source: "cache" as const,
        isNetworkError: networkFallback
      };
    }
  };

  if (!allowRemote) {
    return readCached(false);
  }

  try {
    const { data, error } = await supabase
      .from("groups")
      .select(`
        id,
        name,
        created_by,
        created_at,
        creator:created_by (
          full_name,
          email
        )
      `)
      .eq("id", groupId)
      .single();

    if (error) throw error;

    const groupData = data as unknown as GroupDetails;
    const syncedAt = nowIso();

    if (accountId && groupData) {
      try {
        await upsertGroup(accountId, {
          id: groupData.id,
          name: groupData.name,
          created_by: groupData.created_by,
          created_at: groupData.created_at,
          synced_at: syncedAt
        });
        if (groupData.creator) {
          await upsertProfile(accountId, {
            id: groupData.created_by,
            full_name: groupData.creator.full_name,
            email: groupData.creator.email,
            synced_at: syncedAt
          });
        }
        await setSyncMetadata(accountId, `group:${groupId}:details`, syncedAt);
      } catch (cacheErr) {
        console.warn("[groupService] Failed to cache group details:", cacheErr);
      }
    }

    return {
      data: groupData,
      error: null,
      source: "remote",
      lastSyncedAt: syncedAt,
      isNetworkError: false
    };
  } catch (error: any) {
    if (isNetworkError(error)) {
      return readCached(true);
    }
    console.error("Error in getGroupDetails:", error);
    return {
      data: null,
      error: error.message || "Failed to load group details.",
      isNetworkError: false
    };
  }
};

/**
 * Fetches all members of a group with their profiles.
 */
export const getGroupMembers = async (
  groupId: string,
  options?: ReadCacheOptions
): Promise<{
  data: MemberProfile[] | null;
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
      const [memberRows, meta] = await Promise.all([
        getCachedGroupMembers(accountId, groupId),
        getSyncMetadata(accountId, `group:${groupId}:members`)
      ]);
      const lastSyncedAt = meta?.last_synced_at || memberRows[0]?.synced_at || null;
      if (memberRows.length === 0 && !meta) {
        return {
          data: null,
          error: "Group members are not saved offline yet.",
          source: "cache" as const,
          lastSyncedAt: null,
          isNetworkError: true
        };
      }
      const profiles = await getProfilesByIds(
        accountId,
        memberRows.map((m) => m.user_id)
      );
      const profileMap = new Map(profiles.map((p) => [p.id, p]));
      const hydrated: MemberProfile[] = memberRows.map((m) => {
        const p = profileMap.get(m.user_id);
        return {
          user_id: m.user_id,
          joined_at: m.joined_at || "",
          profiles: p
            ? {
                full_name: p.full_name,
                email: p.email,
                avatar_url: p.avatar_url
              }
            : null
        };
      });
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
        error: cacheErr?.message || "Failed to read cached group members.",
        source: "cache" as const,
        isNetworkError: networkFallback
      };
    }
  };

  if (!allowRemote) {
    return readCached(false);
  }

  try {
    const { data, error } = await supabase
      .from("group_members")
      .select(`
        user_id,
        joined_at,
        profiles:user_id (
          full_name,
          email,
          avatar_url
        )
      `)
      .eq("group_id", groupId);

    if (error) throw error;

    const members = (data || []) as unknown as MemberProfile[];
    const syncedAt = nowIso();

    if (accountId) {
      try {
        const profilesToCache: UpsertProfileInput[] = [];
        for (const m of members) {
          if (m.profiles) {
            profilesToCache.push({
              id: m.user_id,
              full_name: m.profiles.full_name,
              email: m.profiles.email,
              avatar_url: m.profiles.avatar_url,
              synced_at: syncedAt
            });
          }
        }
        if (profilesToCache.length > 0) {
          await upsertProfiles(accountId, profilesToCache);
        }

        const cachedGroup = await getGroupById(accountId, groupId);
        if (cachedGroup) {
          await replaceGroupMembers(
            accountId,
            groupId,
            members.map((m) => ({
              group_id: groupId,
              user_id: m.user_id,
              joined_at: m.joined_at || null,
              synced_at: syncedAt
            }))
          );
        }
        await setSyncMetadata(accountId, `group:${groupId}:members`, syncedAt);
      } catch (cacheErr) {
        console.warn("[groupService] Failed to cache group members:", cacheErr);
      }
    }

    return {
      data: members,
      error: null,
      source: "remote",
      lastSyncedAt: syncedAt,
      isNetworkError: false
    };
  } catch (error: any) {
    if (isNetworkError(error)) {
      return readCached(true);
    }
    console.error("Error in getGroupMembers:", error);
    return {
      data: null,
      error: error.message || "Failed to load group members.",
      isNetworkError: false
    };
  }
};

/**
 * Searches profiles by exact email match or case-insensitive partial full name match.
 */
export const searchUsers = async (query: string): Promise<{ data: SearchedUser[] | null; error: string | null }> => {
  try {
    if (!query.trim()) return { data: [], error: null };

    const trimmedQuery = query.trim();
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedQuery);

    let supabaseQuery = supabase.from("profiles").select("id, full_name, email, avatar_url");

    if (isEmail) {
      supabaseQuery = supabaseQuery.eq("email", trimmedQuery.toLowerCase());
    } else {
      supabaseQuery = supabaseQuery.ilike("full_name", `%${trimmedQuery}%`);
    }

    const { data, error } = await supabaseQuery.limit(5);

    if (error) throw error;
    return { data: data as SearchedUser[], error: null };
  } catch (error: any) {
    console.error("Error in searchUsers:", error);
    return { data: null, error: error.message || "Failed to search users." };
  }
};

/**
 * Adds an existing user to group_members. Handles unique constraint violations.
 */
export const addGroupMember = async (groupId: string, userId: string): Promise<{ error: string | null }> => {
  try {
    const { error } = await supabase
      .from("group_members")
      .insert({
        group_id: groupId,
        user_id: userId
      });

    if (error) {
      // Postgres UNIQUE constraint violation code is 23505
      if (error.code === "23505") {
        throw new Error("This user is already a member of this group.");
      }
      throw error;
    }

    // Dispatch background notifications
    (async () => {
      try {
        const [groupRes, joinedUserRes] = await Promise.all([
          supabase.from("groups").select("name").eq("id", groupId).single(),
          supabase.from("profiles").select("full_name").eq("id", userId).single()
        ]);
        const groupName = groupRes.data?.name || "Group";
        const joinedUserName = joinedUserRes.data?.full_name || "Someone";

        await createNotification({
          userId: userId,
          type: "member_joined",
          title: "Added to Group",
          message: `You have been added to the group "${groupName}".`,
          relatedGroupId: groupId
        });

        await createGroupNotifications(
          groupId,
          userId,
          "member_joined",
          "Member Joined Group",
          `${joinedUserName} joined the group "${groupName}".`
        );
      } catch (err) {
        console.error("Failed to send member joined notifications:", err);
      }
    })();

    return { error: null };
  } catch (error: any) {
    console.error("Error in addGroupMember:", error);
    return { error: error.message || "Failed to add member." };
  }
};

/**
 * Deletes a group from the database.
 * Cascading foreign keys handle clean up of group_members and expenses.
 */
export const deleteGroup = async (groupId: string): Promise<{ error: string | null }> => {
  try {
    const { error } = await supabase
      .from("groups")
      .delete()
      .eq("id", groupId);

    if (error) throw error;
    return { error: null };
  } catch (error: any) {
    console.error("Error in deleteGroup service:", error);
    return { error: error.message || "Failed to delete group." };
  }
};

