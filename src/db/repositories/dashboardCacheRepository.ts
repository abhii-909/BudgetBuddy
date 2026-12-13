import { runInTransaction } from "../database";
import type {
  UpsertExpenseInput,
  UpsertExpenseSplitInput,
  UpsertGroupInput,
  UpsertGroupMemberInput,
  UpsertProfileInput,
  UpsertSettlementInput
} from "../types";
import { assertAccountId, buildPlaceholders, nowIso, toSqliteNumber } from "../utils";

export type DashboardCacheSnapshotInput = {
  groups: UpsertGroupInput[];
  membersByGroup: Record<string, UpsertGroupMemberInput[]>;
  profiles: UpsertProfileInput[];
  expenses: UpsertExpenseInput[];
  splits: UpsertExpenseSplitInput[];
  settlements: UpsertSettlementInput[];
  syncedAt?: string;
};

/**
 * Persists a complete online dashboard fetch into SQLite inside one atomic transaction.
 * Order of writes respects foreign-key constraints:
 * profiles -> groups (with stale group pruning) -> group_members -> expenses -> splits -> settlements -> sync_metadata.
 */
export async function saveDashboardSnapshot(
  accountId: string,
  snapshot: DashboardCacheSnapshotInput
): Promise<string> {
  const scopedId = assertAccountId(accountId);
  const syncedAt = snapshot.syncedAt ?? nowIso();

  await runInTransaction(async (db) => {
    // 1. Upsert observed profiles
    for (const p of snapshot.profiles) {
      await db.runAsync(
        `INSERT INTO cached_profiles (
          account_id, id, full_name, email, avatar_url, created_at, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id, id) DO UPDATE SET
          full_name = excluded.full_name,
          email = excluded.email,
          avatar_url = excluded.avatar_url,
          created_at = COALESCE(excluded.created_at, cached_profiles.created_at),
          synced_at = excluded.synced_at;`,
        [
          scopedId,
          p.id,
          p.full_name,
          p.email,
          p.avatar_url ?? null,
          p.created_at ?? null,
          p.synced_at ?? syncedAt
        ]
      );
    }

    // 2. Sync active groups (prune only on verified online fetch,
    //    preserving any group that still holds local pending expenses)
    if (snapshot.groups.length === 0) {
      await db.runAsync(
        `DELETE FROM cached_groups
         WHERE account_id = ?
           AND id NOT IN (
             SELECT DISTINCT group_id FROM cached_expenses
             WHERE account_id = ? AND sync_status != 'synced'
           );`,
        [scopedId, scopedId]
      );
    } else {
      const groupIds = snapshot.groups.map((g) => g.id);
      const placeholders = buildPlaceholders(groupIds.length);
      await db.runAsync(
        `DELETE FROM cached_groups
         WHERE account_id = ?
           AND id NOT IN (${placeholders})
           AND id NOT IN (
             SELECT DISTINCT group_id FROM cached_expenses
             WHERE account_id = ? AND sync_status != 'synced'
           );`,
        [scopedId, ...groupIds, scopedId]
      );

      for (const g of snapshot.groups) {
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
            g.synced_at ?? syncedAt
          ]
        );
      }
    }

    // 3. Replace group memberships for synced groups
    for (const [groupId, members] of Object.entries(snapshot.membersByGroup)) {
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
            m.synced_at ?? syncedAt
          ]
        );
      }
    }

    // 4. Upsert expenses before splits to satisfy foreign keys (never overwrite pending rows)
    for (const e of snapshot.expenses) {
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

    // 5. Upsert expense splits (never overwrite pending splits)
    for (const s of snapshot.splits) {
      await db.runAsync(
        `INSERT INTO cached_expense_splits (
          account_id, id, expense_id, user_id, amount_owed, synced_at, sync_status, local_id
        ) VALUES (?, ?, ?, ?, ?, ?, 'synced', NULL)
        ON CONFLICT (account_id, id) DO UPDATE SET
          expense_id = excluded.expense_id,
          user_id = excluded.user_id,
          amount_owed = excluded.amount_owed,
          synced_at = excluded.synced_at,
          sync_status = 'synced'
        WHERE cached_expense_splits.sync_status = 'synced';`,
        [
          scopedId,
          s.id,
          s.expense_id,
          s.user_id,
          toSqliteNumber(s.amount_owed),
          s.synced_at ?? syncedAt
        ]
      );
    }

    // 6. Upsert settlements
    for (const st of snapshot.settlements) {
      await db.runAsync(
        `INSERT INTO cached_settlements (
          account_id, id, group_id, payer_id, receiver_id, amount,
          settled_at, status, confirmed_at, confirmed_by, notes, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (account_id, id) DO UPDATE SET
          group_id = excluded.group_id,
          payer_id = excluded.payer_id,
          receiver_id = excluded.receiver_id,
          amount = excluded.amount,
          settled_at = excluded.settled_at,
          status = excluded.status,
          confirmed_at = COALESCE(excluded.confirmed_at, cached_settlements.confirmed_at),
          confirmed_by = COALESCE(excluded.confirmed_by, cached_settlements.confirmed_by),
          notes = COALESCE(excluded.notes, cached_settlements.notes),
          synced_at = excluded.synced_at;`,
        [
          scopedId,
          st.id,
          st.group_id,
          st.payer_id,
          st.receiver_id,
          toSqliteNumber(st.amount),
          st.settled_at,
          st.status,
          st.confirmed_at ?? null,
          st.confirmed_by ?? null,
          st.notes ?? null,
          st.synced_at ?? syncedAt
        ]
      );
    }

    // 7. Record sync metadata timestamps
    for (const key of ["dashboard", "groups"]) {
      await db.runAsync(
        `INSERT INTO sync_metadata (account_id, entity_key, last_synced_at)
         VALUES (?, ?, ?)
         ON CONFLICT (account_id, entity_key) DO UPDATE SET
           last_synced_at = excluded.last_synced_at;`,
        [scopedId, key, syncedAt]
      );
    }
  });

  return syncedAt;
}
