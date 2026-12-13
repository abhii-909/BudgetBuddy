import { getDatabase } from "../database";
import type { SyncMetadataRow } from "../types";
import { assertAccountId, nowIso } from "../utils";

export async function setSyncMetadata(
  accountId: string,
  entityKey: string,
  lastSyncedAt = nowIso()
): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  await db.runAsync(
    `INSERT INTO sync_metadata (account_id, entity_key, last_synced_at)
     VALUES (?, ?, ?)
     ON CONFLICT (account_id, entity_key) DO UPDATE SET
       last_synced_at = excluded.last_synced_at;`,
    [scopedId, entityKey, lastSyncedAt]
  );
}

export async function getSyncMetadata(
  accountId: string,
  entityKey: string
): Promise<SyncMetadataRow | null> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  return db.getFirstAsync<SyncMetadataRow>(
    `SELECT account_id, entity_key, last_synced_at
     FROM sync_metadata
     WHERE account_id = ? AND entity_key = ?;`,
    [scopedId, entityKey]
  );
}

export async function clearSyncMetadataForAccount(accountId: string): Promise<void> {
  const scopedId = assertAccountId(accountId);
  const db = await getDatabase();

  await db.runAsync("DELETE FROM sync_metadata WHERE account_id = ?;", [scopedId]);
}
