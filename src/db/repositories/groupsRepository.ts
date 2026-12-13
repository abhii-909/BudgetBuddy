import { getDatabase, runInTransaction } from "../database";
import type {
  CachedGroupMemberRow,
  CachedGroupRow,
  UpsertGroupInput,
  UpsertGroupMemberInput
} from "../types";
import { assertAccountId, buildPlaceholders, nowIso } from "../utils";

export async function upsertGroup(
  accountId: string,
  group: UpsertGroupInput
): Promise<void> {
  await upsertGroups(accountId, [group]);
}

export async function upsertGroups(
  accountId: string,
  groups: UpsertGroupInput[]
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  if (groups.length === 0) return;

  const defaultSyncedAt = nowIso();

  await runInTransaction(async (db) => {
    for (const g of groups) {
      await db.runAsync(
        `INSERT INTO cached_groups (
          account_id, id, name, created_by, created_at, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id, id) DO UPDATE SET
          name = excluded.name,
          created_by = excluded.created_by,
          created_at = excluded.created_at,
          synced_at = excluded.synced_at;`,
        [
          scopedId,
          g.id,
          g.name,
          g.created_by,
          g.created_at,
          g.synced_at ?? defaultSyncedAt
        ]
      );
    }
  });
}

export async function getGroupsForAccount(
  accountId: string
): Promise<CachedGroupRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedGroupRow>(
    `SELECT account_id, id, name, created_by, created_at, synced_at
     FROM cached_groups
     WHERE account_id = ?
     ORDER BY created_at DESC;`,
    [scopedId]
  );
}

export async function getGroupById(
  accountId: string,
  groupId: string
): Promise<CachedGroupRow | null> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getFirstAsync<CachedGroupRow>(
    `SELECT account_id, id, name, created_by, created_at, synced_at
     FROM cached_groups
     WHERE account_id = ? AND id = ?;`,
    [scopedId, groupId]
  );
}

export async function deleteGroupById(
  accountId: string,
  groupId: string
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  await db.runAsync(
    "DELETE FROM cached_groups WHERE account_id = ? AND id = ?;",
    [scopedId, groupId]
  );
}

export async function replaceGroupMembers(
  accountId: string,
  groupId: string,
  members: UpsertGroupMemberInput[]
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const defaultSyncedAt = nowIso();

  await runInTransaction(async (db) => {
    await db.runAsync(
      "DELETE FROM cached_group_members WHERE account_id = ? AND group_id = ?;",
      [scopedId, groupId]
    );

    for (const m of members) {
      await db.runAsync(
        `INSERT INTO cached_group_members (
          account_id, group_id, user_id, joined_at, synced_at
        ) VALUES (?, ?, ?, ?, ?);`,
        [
          scopedId,
          groupId,
          m.user_id,
          m.joined_at ?? null,
          m.synced_at ?? defaultSyncedAt
        ]
      );
    }
  });
}

export async function getGroupMembers(
  accountId: string,
  groupId: string
): Promise<CachedGroupMemberRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedGroupMemberRow>(
    `SELECT account_id, group_id, user_id, joined_at, synced_at
     FROM cached_group_members
     WHERE account_id = ? AND group_id = ?;`,
    [scopedId, groupId]
  );
}

export async function getAllGroupMembersForAccount(
  accountId: string
): Promise<CachedGroupMemberRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedGroupMemberRow>(
    `SELECT account_id, group_id, user_id, joined_at, synced_at
     FROM cached_group_members
     WHERE account_id = ?;`,
    [scopedId]
  );
}

export async function syncGroupsSnapshot(
  accountId: string,
  groups: UpsertGroupInput[]
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const defaultSyncedAt = nowIso();

  await runInTransaction(async (db) => {
    if (groups.length === 0) {
      await db.runAsync(
        `DELETE FROM cached_groups
         WHERE account_id = ?
           AND id NOT IN (
             SELECT DISTINCT group_id FROM cached_expenses
             WHERE account_id = ? AND sync_status != 'synced'
           );`,
        [scopedId, scopedId]
      );
      return;
    }

    const activeIds = groups.map((g) => g.id);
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

    for (const g of groups) {
      await db.runAsync(
        `INSERT INTO cached_groups (
          account_id, id, name, created_by, created_at, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id, id) DO UPDATE SET
          name = excluded.name,
          created_by = excluded.created_by,
          created_at = excluded.created_at,
          synced_at = excluded.synced_at;`,
        [
          scopedId,
          g.id,
          g.name,
          g.created_by,
          g.created_at,
          g.synced_at ?? defaultSyncedAt
        ]
      );
    }
  });
}
