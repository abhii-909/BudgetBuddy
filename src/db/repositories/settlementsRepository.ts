import { getDatabase, runInTransaction } from "../database";
import type { CachedSettlementRow, UpsertSettlementInput } from "../types";
import { assertAccountId, nowIso, toSqliteNumber } from "../utils";

export async function upsertSettlement(
  accountId: string,
  settlement: UpsertSettlementInput
): Promise<void> {
  await upsertSettlements(accountId, [settlement]);
}

export async function upsertSettlements(
  accountId: string,
  settlements: UpsertSettlementInput[]
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  if (settlements.length === 0) return;

  const defaultSyncedAt = nowIso();

  await runInTransaction(async (db) => {
    for (const s of settlements) {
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
          confirmed_at = excluded.confirmed_at,
          confirmed_by = excluded.confirmed_by,
          notes = excluded.notes,
          synced_at = excluded.synced_at;`,
        [
          scopedId,
          s.id,
          s.group_id,
          s.payer_id,
          s.receiver_id,
          toSqliteNumber(s.amount),
          s.settled_at,
          s.status,
          s.confirmed_at ?? null,
          s.confirmed_by ?? null,
          s.notes ?? null,
          s.synced_at ?? defaultSyncedAt
        ]
      );
    }
  });
}

export async function getSettlementsForGroup(
  accountId: string,
  groupId: string
): Promise<CachedSettlementRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedSettlementRow>(
    `SELECT account_id, id, group_id, payer_id, receiver_id, amount,
            settled_at, status, confirmed_at, confirmed_by, notes, synced_at
     FROM cached_settlements
     WHERE account_id = ? AND group_id = ?
     ORDER BY settled_at DESC;`,
    [scopedId, groupId]
  );
}

export async function getSettlementById(
  accountId: string,
  settlementId: string
): Promise<CachedSettlementRow | null> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getFirstAsync<CachedSettlementRow>(
    `SELECT account_id, id, group_id, payer_id, receiver_id, amount,
            settled_at, status, confirmed_at, confirmed_by, notes, synced_at
     FROM cached_settlements
     WHERE account_id = ? AND id = ?;`,
    [scopedId, settlementId]
  );
}

export async function getAllSettlementsForAccount(
  accountId: string
): Promise<CachedSettlementRow[]> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getAllAsync<CachedSettlementRow>(
    `SELECT account_id, id, group_id, payer_id, receiver_id, amount,
            settled_at, status, confirmed_at, confirmed_by, notes, synced_at
     FROM cached_settlements
     WHERE account_id = ?
     ORDER BY settled_at DESC;`,
    [scopedId]
  );
}
